/**
 * Object URLs for stored files, video probing and thumbnails.
 *
 * A Blob read back from IndexedDB is backed by the browser's own file, so an object URL to it
 * plays a video without loading it into memory. URLs are cached per key and the oldest are
 * revoked once there are many, so browsing a long list doesn't pin every file.
 */
import * as db from './db.js';
import { lib, mediaOf, setThumb, commit } from './library.js';
import { fixAvcLevel, needsLevelFix } from './avcfix.js';

const urls = new Map(); // key -> url (insertion order = age)
const MAX_URLS = 80;
const pinned = new Set();

export async function urlFor(key) {
  if (!key) return null;
  if (urls.has(key)) {
    const u = urls.get(key);
    urls.delete(key);
    urls.set(key, u);
    return u;
  }
  const blob = await db.getBlob(key);
  if (!blob) return null;
  if (urls.has(key)) return urls.get(key); // a concurrent call got there first
  const url = URL.createObjectURL(blob);
  urls.set(key, url);
  trim();
  return url;
}

function trim() {
  for (const [k, u] of urls) {
    if (urls.size <= MAX_URLS) break;
    if (pinned.has(k)) continue;
    URL.revokeObjectURL(u);
    urls.delete(k);
  }
}

/** Keeps a URL alive while something (the player) is using it. */
export function pin(key) { pinned.add(key); }
export function unpin(key) { pinned.delete(key); trim(); }

export function forget(keys) {
  for (const k of keys) {
    for (const kk of [k, `mem:${k}`]) {
      const u = urls.get(kk);
      if (u) URL.revokeObjectURL(u);
      urls.delete(kk);
    }
    const c = videoCopies.get(k);
    if (c) { URL.revokeObjectURL(c); videoCopies.delete(k); }
    levelChecks.delete(k);
  }
}

// --- fallbacks for browsers that won't load a stored file through its own URL ----------------------
// iOS has shipped versions where a URL made from a Blob read out of IndexedDB fails to load (17.4.1;
// fixed in 17.5), while the same bytes play fine another way. Two other ways are tried, in order:
//  'source' — the same URL, set on a <source> child instead of the video's src (Apple's suggested
//             workaround for 17.4.1);
//  'memory' — a copy of the bytes in memory, no longer tied to IndexedDB's file.
// The way that worked is remembered so later videos start with it.

export const PLAY_MODES = ['src', 'source', 'memory'];
const PLAY_MODE_KEY = 'jn.playMode';

export function preferredPlayMode() {
  try {
    const m = localStorage.getItem(PLAY_MODE_KEY);
    return PLAY_MODES.includes(m) ? m : 'src';
  } catch {
    return 'src';
  }
}

export function rememberPlayMode(mode) {
  try {
    if (mode === 'src') localStorage.removeItem(PLAY_MODE_KEY);
    else localStorage.setItem(PLAY_MODE_KEY, mode);
  } catch { /* private mode */ }
}

/** The modes to try, the remembered one first. */
export function playModesInOrder() {
  const first = preferredPlayMode();
  return [first, ...PLAY_MODES.filter((m) => m !== first)];
}

// Copies of whole videos are kept apart and only the last two: each one holds a file in memory.
const videoCopies = new Map(); // key -> url (insertion order = age)
const MAX_VIDEO_COPIES = 2;

/**
 * A URL to an in-memory copy of a stored file. Photos and thumbnails share urlFor's cache;
 * videos (`video` true) keep at most two copies.
 */
export async function memoryUrlFor(key, type, video = false) {
  if (!key) return null;
  const cache = video ? videoCopies : urls;
  const k = video ? key : `mem:${key}`;
  if (cache.has(k)) return cache.get(k);
  const blob = await db.getBlob(key);
  if (!blob) return null;
  // A video still labelled with a level iPhones refuse is relabelled in the copy (avcfix.js).
  const fixed = video ? await fixAvcLevel(blob) : null;
  const copy = fixed ? fixed.blob : new Blob([await blob.arrayBuffer()], { type: type || blob.type });
  if (cache.has(k)) return cache.get(k);
  const url = URL.createObjectURL(copy);
  cache.set(k, url);
  if (video) {
    for (const [ok, ou] of videoCopies) {
      if (videoCopies.size <= MAX_VIDEO_COPIES) break;
      URL.revokeObjectURL(ou);
      videoCopies.delete(ok);
    }
  } else {
    trim();
  }
  return url;
}

// Whether a stored video still carries an H.264 level iPhones refuse (it should have been stored
// relabelled; this is the safety net). Reads only the file's index, once per key.
const levelChecks = new Map(); // key -> Promise<boolean>

function stillMislabelled(key) {
  if (!levelChecks.has(key)) {
    levelChecks.set(key, db.getBlob(key).then((b) => (b ? needsLevelFix(b) : false)).catch(() => false));
  }
  return levelChecks.get(key);
}

function playableType(video, mime) {
  try { return mime && video.canPlayType(mime) ? mime : null; } catch { return null; }
}

/**
 * Points a video at a stored file in one of PLAY_MODES. Resolves false when the file is missing.
 * An error from a <source> child doesn't bubble: listen for 'error' on the video with capture.
 */
export async function setVideoSource(video, key, mime, mode, fragment = '') {
  video.removeAttribute('src');
  video.replaceChildren();
  // A file that still reads mislabelled plays from a relabelled copy in memory, whatever the mode.
  const relabel = mode === 'memory' || (await stillMislabelled(key));
  video.dataset.relabelled = relabel && mode !== 'memory' ? '1' : '';
  const url = relabel ? await memoryUrlFor(key, mime, true) : await urlFor(key);
  if (!url) return false;
  if (mode === 'src') {
    video.src = url + fragment;
  } else {
    const source = document.createElement('source');
    source.src = url + fragment;
    const type = playableType(video, mime);
    if (type) source.type = type;
    video.append(source);
    video.load();
  }
  return true;
}

/** Gives an <img> of a stored file one retry from an in-memory copy if its URL fails to load. */
export function retryImageFromMemory(img, key) {
  if (!key) return;
  img.addEventListener('error', async () => {
    const u = await memoryUrlFor(key).catch(() => null);
    if (u && img.isConnected) img.src = u;
  }, { once: true });
}

/** An error listener for a video showing a stored file: on failure, moves on to the next mode. */
export function withPlayFallback(video, key, mime, { fragment = '', onGiveUp = () => {}, onWorked = () => {} } = {}) {
  const modes = playModesInOrder();
  let i = 0;
  let settled = false;
  let firstError = null; // the first real MediaError; a <source> failure carries none
  const tryNext = async () => {
    i += 1;
    if (!video.isConnected) { settled = true; return; } // the viewer moved on
    if (i >= modes.length) { settled = true; onGiveUp(modes, firstError); return; }
    const ok = await setVideoSource(video, key, mime, modes[i], fragment).catch(() => false);
    if (!ok) { settled = true; onGiveUp(modes.slice(0, i + 1), firstError); }
  };
  video.addEventListener('error', () => {
    if (settled) return;
    if (!firstError && video.error) firstError = { code: video.error.code, message: video.error.message || '' };
    tryNext();
  }, true);
  video.addEventListener('loadedmetadata', () => {
    if (settled) return;
    settled = true;
    rememberPlayMode(modes[i]);
    onWorked(modes[i]);
  });
  return setVideoSource(video, key, mime, modes[0], fragment).catch(() => false);
}

export function forgetAll() {
  for (const u of urls.values()) URL.revokeObjectURL(u);
  urls.clear();
  for (const u of videoCopies.values()) URL.revokeObjectURL(u);
  videoCopies.clear();
  levelChecks.clear();
}

// --- probing ------------------------------------------------------------------------------------

function once(target, events, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('timeout')); }, ms);
    const ok = () => { cleanup(); resolve(); };
    const bad = () => { cleanup(); reject(new Error('media error')); };
    const cleanup = () => {
      clearTimeout(timer);
      for (const e of events) target.removeEventListener(e, ok);
      target.removeEventListener('error', bad);
    };
    for (const e of events) target.addEventListener(e, ok);
    target.addEventListener('error', bad);
  });
}

function canvasBlob(source, w, h, maxW = 360, rejectBlank = false) {
  const scale = Math.min(1, maxW / Math.max(1, w));
  const cw = Math.max(1, Math.round(w * scale));
  const ch = Math.max(1, Math.round(h * scale));
  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d', { willReadFrequently: rejectBlank });
  ctx.drawImage(source, 0, 0, cw, ch);
  if (rejectBlank && isBlank(ctx, cw, ch)) return Promise.resolve(null);
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.8));
}

/** All (near) black: what a browser hands back when it can't copy a video frame. */
function isBlank(ctx, w, h) {
  const d = ctx.getImageData(0, 0, w, h).data;
  let sum = 0;
  let max = 0;
  for (let i = 0; i < d.length; i += 16) {
    const v = d[i] + d[i + 1] + d[i + 2];
    sum += v;
    if (v > max) max = v;
  }
  return sum / (d.length / 16) < 15 && max < 60;
}

// --- can this browser copy a frame out of a video? ------------------------------------------------
// Firefox on Android can show a video but every copy of a frame (canvas, createImageBitmap) comes
// out black, and it has no WebCodecs (measured on Firefox 159 for Android, 2026-11-07). There the
// thumbnail is the paused video itself, showing its frame at 0.5 s.

const FRAME_KEY = 'jn.frameCopy';
let frameCopy = (() => { try { return localStorage.getItem(FRAME_KEY) || 'unknown'; } catch { return 'unknown'; } })();
function setFrameCopy(v) {
  frameCopy = v;
  try { localStorage.setItem(FRAME_KEY, v); } catch { /* private mode */ }
}
let blankCopies = 0;
export const canCopyFrames = () => frameCopy !== 'no';
/** 'yes' | 'no' | 'unknown', for diagnostics. */
export const frameCopyState = () => frameCopy;

let probeChain = Promise.resolve();

/**
 * { durationMs, width, height, thumb } of a video or photo. Runs one at a time: phones handle a
 * single hidden video decoder fine and a dozen of them badly.
 */
export function probe(blob, type) {
  const run = () => (type === 'VIDEO' ? probeVideo(blob) : probeImage(blob));
  const p = probeChain.then(run, run);
  probeChain = p.catch(() => {});
  return p;
}

async function probeImage(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return { width: img.naturalWidth, height: img.naturalHeight };
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function probeVideo(blob) {
  const url = URL.createObjectURL(blob);
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.setAttribute('playsinline', '');
  v.preload = 'auto';
  // iOS only decodes a video that is in the document.
  Object.assign(v.style, { position: 'fixed', left: '-10px', top: '-10px', width: '2px', height: '2px', opacity: '0', pointerEvents: 'none' });
  document.body.append(v);
  try {
    v.src = url;
    await once(v, ['loadedmetadata'], 15000);
    const info = {
      durationMs: Number.isFinite(v.duration) ? Math.round(v.duration * 1000) : null,
      width: v.videoWidth || null,
      height: v.videoHeight || null,
    };
    if (!canCopyFrames()) return info;
    try {
      if (v.readyState < 2) await once(v, ['loadeddata'], 8000);
      v.currentTime = Math.min(0.5, (v.duration || 1) / 3);
      await once(v, ['seeked'], 8000);
      if (v.videoWidth > 0) {
        const thumb = await canvasBlob(v, v.videoWidth, v.videoHeight, 360, true);
        if (thumb) { info.thumb = thumb; if (frameCopy !== 'yes') setFrameCopy('yes'); }
        // Two blank copies from a browser that has never given a real one: it can't copy frames.
        // (One alone could be a clip that really starts on black.)
        else if (frameCopy !== 'yes' && ++blankCopies >= 2) setFrameCopy('no');
      }
    } catch {
      // No frame (iOS sometimes won't decode off-screen): the tile falls back to an icon.
    }
    return info;
  } finally {
    v.removeAttribute('src');
    v.load();
    v.remove();
    URL.revokeObjectURL(url);
  }
}

// --- photo size (the app's "Photo quality") ----------------------------------------------------

const PHOTO_MAX_EDGE = { HIGH: 3072, BALANCED: 2048 };
const PHOTO_JPEG_QUALITY = 0.85;
const MIN_PHOTO_BYTES = 300 * 1024;

/**
 * A new photo shrunk to the chosen size before it is stored, as the Android app does: the longer
 * edge to 3072 or 2048 px, JPEG at 85% (PNG stays PNG). Small photos, and any photo the browser
 * can't decode, are kept as they are. Videos are never re-encoded here — a browser can't.
 */
export async function compressPhoto(file, quality) {
  if (quality === 'ORIGINAL' || !PHOTO_MAX_EDGE[quality] || file.size < MIN_PHOTO_BYTES) return file;
  if (!/^image\/(jpeg|png|webp|heic|heif)$/i.test(file.type || '')) return file;
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const w = img.naturalWidth;
    const hgt = img.naturalHeight;
    const scale = Math.min(1, PHOTO_MAX_EDGE[quality] / Math.max(w, hgt));
    const png = /png/i.test(file.type);
    if (scale === 1 && !/heic|heif/i.test(file.type)) return file;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(hgt * scale));
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    const type = png ? 'image/png' : 'image/jpeg';
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, type, PHOTO_JPEG_QUALITY));
    if (!blob || blob.size >= file.size) return file;
    const base = (file.name || 'photo').replace(/\.[^.]+$/, '');
    return new File([blob], `${base}.${png ? 'png' : 'jpg'}`, { type, lastModified: Date.now() });
  } catch {
    return file;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Downscaled copy of a picked photo for use as a cover. */
export async function coverFromImage(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return (await canvasBlob(img, img.naturalWidth, img.naturalHeight, 1280)) || file;
  } finally {
    URL.revokeObjectURL(url);
  }
}

// --- thumbnails ---------------------------------------------------------------------------------

const pendingThumbs = new Map();
const checkedThumbs = new Map();

/**
 * A thumbnail stored before blank frames were caught may itself be black (made by Firefox on
 * Android). Checked once per row: a black one is dropped so the live-frame fallback takes over.
 */
function storedThumbOk(m) {
  if (m.thumbOk) return Promise.resolve(true);
  if (!checkedThumbs.has(m.id)) {
    checkedThumbs.set(m.id, (async () => {
      const blob = await db.getBlob(m.thumbKey);
      if (!blob) return false;
      const url = URL.createObjectURL(blob);
      try {
        const img = new Image();
        img.src = url;
        await img.decode();
        const blank = !(await canvasBlob(img, img.naturalWidth, img.naturalHeight, 64, true));
        const fresh = lib.media.get(m.id);
        if (!fresh) return false;
        if (blank) {
          await commit({ media: [{ ...fresh, thumbKey: null, thumbOk: false }], delBlobs: [m.thumbKey] });
          forget([m.thumbKey]);
          return false;
        }
        await commit({ media: [{ ...fresh, thumbOk: true }] });
        return true;
      } finally {
        URL.revokeObjectURL(url);
      }
    })().catch(() => false));
  }
  return checkedThumbs.get(m.id);
}

/**
 * What to show as a media row's thumbnail: { img: url } (a photo, or a stored video frame) or
 * { video: url } (the paused clip itself, for browsers that can't copy frames). null = an icon.
 */
export async function mediaThumb(m) {
  if (m.type === 'IMAGE') { const u = await urlFor(m.blobKey); return u ? { img: u, key: m.blobKey } : null; }
  if (m.type !== 'VIDEO') return null;
  const live = async () => { const u = await urlFor(m.blobKey); return u ? { video: `${u}#t=0.5`, key: m.blobKey, mime: m.mimeType } : null; };
  if (m.thumbKey && (await storedThumbOk(m))) {
    const u = await urlFor(m.thumbKey);
    if (u) return { img: u, key: m.thumbKey };
  }
  if (!canCopyFrames()) return live();
  if (!pendingThumbs.has(m.id)) {
    pendingThumbs.set(m.id, (async () => {
      const blob = await db.getBlob(m.blobKey);
      if (!blob) return null;
      const info = await probe(blob, 'VIDEO').catch(() => ({}));
      if (!info.thumb) return null;
      await setThumb(m.id, info.thumb);
      return urlFor(`th:${m.id}`);
    })().catch(() => null));
  }
  const u = await pendingThumbs.get(m.id);
  return u ? { img: u, key: `th:${m.id}` } : live();
}

/** Only a stored image (for covers made from a video frame); null where frames can't be copied. */
export async function mediaThumbUrl(m) {
  const r = await mediaThumb(m);
  return r && r.img ? r.img : null;
}

/** Library thumbnail of a technique: its cover, else its first video (as in the app). */
export async function techniqueThumb(t) {
  if (t.coverKey) {
    const u = await urlFor(t.coverKey);
    if (u) return { img: u, key: t.coverKey };
  }
  const firstVideo = mediaOf(t.id).find((m) => m.type === 'VIDEO');
  return firstVideo ? mediaThumb(firstVideo) : null;
}

/** The element for a thumbnail result: an <img>, or a paused muted video showing one frame. */
export function thumbNode(res) {
  if (!res) return null;
  if (res.img) {
    const img = Object.assign(document.createElement('img'), { alt: '', decoding: 'async' });
    retryImageFromMemory(img, res.key);
    img.src = res.img;
    return img;
  }
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.setAttribute('playsinline', '');
  v.preload = 'metadata';
  v.disablePictureInPicture = true;
  v.tabIndex = -1;
  v.setAttribute('aria-hidden', 'true');
  v.className = 'thumb-video';
  // A paused clip as a thumbnail: retried as a <source>, never copied into memory (a whole video per tile).
  if (res.key) {
    v.addEventListener('error', () => {
      if (v.dataset.retried) return;
      v.dataset.retried = '1';
      setVideoSource(v, res.key, res.mime, 'source', '#t=0.5').catch(() => {});
    }, true);
  }
  v.src = res.video;
  return v;
}

export function firstVideoOf(t) {
  return mediaOf(t.id).find((m) => m.type === 'VIDEO') || null;
}

export function isMediaRow(id) { return lib.media.has(id); }
