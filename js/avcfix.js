/**
 * H.264 level fix.
 *
 * Videos compressed by the Android app come out labelled H.264 level 6.0 (the phone's encoder
 * picks it when it isn't told otherwise), whatever their size: an 852x480 clip should be level 3.1.
 * iPhones refuse a level above 5.2 outright — "Error 4 not supported" in every browser, and no
 * thumbnail — even though the picture itself is well within what they decode.
 *
 * The level is only a label: one byte in the avcC box and one in the SPS it carries, both inside
 * `moov`. Rewriting those two bytes to the right level for the frame size makes the file playable
 * without re-encoding. The size doesn't change, so no offsets move, and only `moov` (tens of KB) is
 * read: the new file is the old one's slices around a patched copy of `moov`.
 * (Checked on the Android app's output: its SPS lives only in avcC, never in the samples.)
 */

/**
 * [level_idc, MaxMBPS, MaxFS, MaxDpbMbs, max bit/s for High profile (MaxBR x 1.25)] from the H.264
 * spec, Tables A-1 and A-2: the levels we relabel to.
 */
const LEVELS = [
  [31, 108000, 3600, 18000, 17.5e6],
  [40, 245760, 8192, 32768, 25e6],
  [51, 983040, 36864, 184320, 300e6],
  [52, 2073600, 36864, 184320, 300e6],
];
/**
 * A video row's `levelOk` once it has been checked and, if needed, stored relabelled. 1.6.3 wrote
 * `true` without checking that the new file was really stored, so those rows are checked again.
 */
export const LEVEL_OK = 2;
/** The highest level iPhones accept. */
export const MAX_PLAYABLE_LEVEL = 52;
const MAX_MOOV = 16 * 1024 * 1024;
const MAX_COPY = 512 * 1024 * 1024;

async function bytes(blob, start, end) {
  return new Uint8Array(await blob.slice(start, end).arrayBuffer());
}

const fourcc = (b, i) => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
const u16 = (b, i) => (b[i] << 8) | b[i + 1];
const u32 = (b, i) => ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];

/** { start, end } of a top-level box, reading only box headers. */
async function topBox(blob, type) {
  let off = 0;
  for (let n = 0; n < 64 && off + 8 <= blob.size; n++) {
    const h = await bytes(blob, off, Math.min(blob.size, off + 16));
    let len = u32(h, 0);
    let hdr = 8;
    if (len === 1) {
      if (h.length < 16) return null;
      len = u32(h, 8) * 4294967296 + u32(h, 12);
      hdr = 16;
    } else if (len === 0) {
      len = blob.size - off;
    }
    if (len < hdr) return null;
    if (fourcc(h, 4) === type) return { start: off, end: off + len };
    off += len;
  }
  return null;
}

/**
 * The lowest level whose limits the video really stays within, so no decoder that played it before
 * can be hurt by the new label: the frame at up to 60 fps; the file's average bitrate with 2x
 * headroom for peaks (0 = unknown); and a frame buffer (MaxDpbFrames) holding every reference frame
 * the encoder declared plus one, and never fewer than 5. Unknown references count as 16, the most
 * H.264 allows, which only leaves the highest level.
 */
export function levelFor(width, height, bitsPerSecond = 0, refFrames = 16) {
  const mbs = Math.ceil(width / 16) * Math.ceil(height / 16);
  const frames = Math.max(5, refFrames + 1);
  for (const [level, maxMbps, maxFs, maxDpb, maxBr] of LEVELS) {
    const dpbFrames = Math.min(Math.floor(maxDpb / mbs), 16);
    if (mbs <= maxFs && mbs * 60 <= maxMbps && dpbFrames >= frames && bitsPerSecond * 2 <= maxBr) return level;
  }
  return MAX_PLAYABLE_LEVEL;
}

/**
 * max_num_ref_frames from an SPS NAL unit (H.264 7.3.2.1.1), or 16 when it can't be read (a
 * scaling matrix, or anything unexpected).
 */
export function spsRefFrames(nal) {
  try {
    const rbsp = [];
    for (let i = 1; i < nal.length; i++) { // skip the NAL header; drop emulation-prevention bytes
      if (i >= 3 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0) continue;
      rbsp.push(nal[i]);
    }
    let bit = 24; // past profile_idc, constraint flags, level_idc
    const u1 = () => { const v = (rbsp[bit >> 3] >> (7 - (bit & 7))) & 1; bit++; return v; };
    const ue = () => {
      let zeros = 0;
      while (u1() === 0) { if (++zeros > 31) throw new Error('bad ue'); }
      let v = 0;
      for (let k = 0; k < zeros; k++) v = v * 2 + u1();
      return 2 ** zeros - 1 + v;
    };
    const se = () => { const k = ue(); return k % 2 ? (k + 1) / 2 : -k / 2; };
    const profile = rbsp[0];
    ue(); // seq_parameter_set_id
    if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
      if (ue() === 3) u1(); // chroma_format_idc, separate_colour_plane_flag
      ue(); ue(); u1(); // bit depths, qpprime_y_zero_transform_bypass_flag
      if (u1()) return 16; // seq_scaling_matrix_present_flag: not parsed
    }
    ue(); // log2_max_frame_num_minus4
    const pocType = ue();
    if (pocType === 0) ue();
    else if (pocType === 1) {
      u1(); se(); se();
      for (let k = 0, n = ue(); k < n; k++) se();
    }
    const refs = ue();
    return refs >= 0 && refs <= 16 ? refs : 16;
  } catch {
    return 16;
  }
}

/** Duration in seconds from the movie header, or 0. */
function durationOf(b) {
  for (let i = 4; i + 4 <= b.length; i++) {
    if (b[i] !== 0x6d || fourcc(b, i) !== 'mvhd') continue; // 'm'
    const v = b[i + 4];
    const timescale = v === 1 ? u32(b, i + 24) : u32(b, i + 16);
    const duration = v === 1 ? u32(b, i + 28) * 4294967296 + u32(b, i + 32) : u32(b, i + 20);
    return timescale ? duration / timescale : 0;
  }
  return 0;
}

/**
 * Every H.264 track in a moov: { level, width, height, at: [byte offsets of its level bytes] }.
 * A plain scan for 'avc1' sample entries; the size checks keep a chance match in other data out.
 */
function avcTracks(b) {
  const tracks = [];
  for (let i = 4; i + 4 <= b.length; i++) {
    if (b[i] !== 0x61 || fourcc(b, i) !== 'avc1') continue; // 'a'
    const entryEnd = i - 4 + u32(b, i - 4);
    if (entryEnd > b.length || entryEnd < i + 82) continue;
    const width = u16(b, i + 4 + 24);
    const height = u16(b, i + 4 + 26);
    for (let j = i + 82; j + 4 <= entryEnd; j++) {
      if (b[j] !== 0x61 || fourcc(b, j) !== 'avcC') continue;
      const p = j + 4; // payload: version, profile, compat, level, lengthSize, numSPS, SPS...
      if (b[p] !== 1) break;
      const at = [p + 3];
      let refFrames = 0;
      let s = p + 6;
      for (let k = 0, n = b[p + 5] & 0x1f; k < n && s + 2 <= entryEnd; k++) {
        const len = u16(b, s);
        if (len >= 4 && s + 2 + len <= entryEnd) {
          at.push(s + 2 + 3); // NAL header, profile, flags, level
          refFrames = Math.max(refFrames, spsRefFrames(b.subarray(s + 2, s + 2 + len)));
        }
        s += 2 + len;
      }
      if (at.length === 1) refFrames = 16; // no SPS read: assume the most
      tracks.push({ level: b[p + 3], width, height, refFrames, at });
      break;
    }
  }
  return tracks;
}

/** { level, width, height } of a stored video's first H.264 track, or null (not MP4/H.264). */
export async function avcInfo(blob) {
  try {
    const moov = await topBox(blob, 'moov');
    if (!moov || moov.end - moov.start > MAX_MOOV) return null;
    const [first] = avcTracks(await bytes(blob, moov.start, moov.end));
    return first ? { level: first.level, width: first.width, height: first.height, refFrames: first.refFrames } : null;
  } catch {
    return null;
  }
}

/**
 * The same video relabelled to a level iPhones accept: { blob, from, to }, or null when it needs
 * nothing (not MP4/H.264, or already at 5.2 or below). Never throws.
 */
export async function fixAvcLevel(blob) {
  try {
    if (!blob || blob.size < 16) return null;
    const moov = await topBox(blob, 'moov');
    if (!moov || moov.end - moov.start > MAX_MOOV) return null;
    const b = await bytes(blob, moov.start, moov.end);
    let from = 0;
    let to = 0;
    const seconds = durationOf(b);
    const bitsPerSecond = seconds > 0 ? (blob.size * 8) / seconds : 0;
    for (const track of avcTracks(b)) {
      if (track.level <= MAX_PLAYABLE_LEVEL) continue;
      const level = levelFor(track.width, track.height, bitsPerSecond, track.refFrames);
      for (const at of track.at) if (b[at] > MAX_PLAYABLE_LEVEL) b[at] = level;
      from = track.level;
      to = level;
    }
    if (!to) return null;
    const type = blob.type || 'video/mp4';
    // A whole copy in memory, not slices of the old file: an iPhone told to store slices of a file
    // it already holds in IndexedDB kept the old bytes (seen on iOS 18.7 / Safari 27.2). Only huge
    // files, which aren't the Android app's clips, fall back to slices.
    let fixed;
    if (blob.size <= MAX_COPY) {
      const all = new Uint8Array(await blob.arrayBuffer());
      all.set(b, moov.start);
      fixed = new Blob([all], { type });
    } else {
      fixed = new Blob([blob.slice(0, moov.start), b, blob.slice(moov.end)], { type });
    }
    return { blob: fixed, from, to };
  } catch {
    return null;
  }
}

/** True when a video is H.264 labelled above what iPhones accept. Never throws. */
export async function needsLevelFix(blob) {
  const info = await avcInfo(blob);
  return !!info && info.level > MAX_PLAYABLE_LEVEL;
}

/** `fixAvcLevel`, or the blob as it was. */
export async function playableVideo(blob) {
  const r = await fixAvcLevel(blob);
  return r ? r.blob : blob;
}

/** e.g. 60 -> "6.0", 31 -> "3.1". */
export const levelText = (level) => (level ? `${Math.floor(level / 10)}.${level % 10}` : '?');
