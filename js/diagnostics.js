/**
 * Diagnostics: why videos or thumbnails might not work on this phone, in words a user can act on
 * and in a short report they can copy and send.
 *
 * Two conditions are known to break media on iPhones:
 *  - Lockdown Mode: it turns off several web features in every browser on the phone (Safari and
 *    Chrome alike). There is no API that reports it; WebAssembly and WebGL both missing on iOS is
 *    the tell (both are off in Lockdown Mode and on in every normal iOS browser we support).
 *  - "bytes" storage (db.js): the browser refused to store a file as a Blob, so the bytes are kept
 *    instead and every video is played from memory, which iPhones often can't do. Private browsing
 *    and Lockdown Mode both cause it.
 */
import * as db from './db.js';
import { h, icon } from './dom.js';
import { t } from './i18n.js';
import { lib } from './library.js';
import { frameCopyState, preferredPlayMode, setVideoSource, PLAY_MODES } from './media.js';
import { isIos, isStandalone } from './ui.js';
import { APP_VERSION } from './packages.js';
import { avcInfo, levelText, LEVEL_OK } from './avcfix.js';

const PLAY_ERROR_KEY = 'jn.lastPlayError';
const DISMISS_KEY = 'jn.healthDismissed';

let webgl = null;
function webglAvailable() {
  if (webgl === null) {
    try {
      const c = document.createElement('canvas');
      webgl = !!(c.getContext('webgl') || c.getContext('experimental-webgl'));
    } catch {
      webgl = false;
    }
  }
  return webgl;
}

const wasmAvailable = () => typeof WebAssembly === 'object';

export function lockdownSuspected() {
  return isIos() && !wasmAvailable() && !webglAvailable();
}

let healthPromise = null;

/** { mode, lockdown, problem: null | 'lockdown' | 'bytes' }. Cached: none of it changes while the page is open. */
export function storageHealth() {
  if (!healthPromise) {
    healthPromise = (async () => {
      let mode;
      try { mode = await db.blobMode(); } catch { mode = 'none'; }
      const lockdown = lockdownSuspected();
      const problem = lockdown ? 'lockdown' : (mode === 'bytes' && isIos()) ? 'bytes' : null;
      return { mode, lockdown, problem };
    })();
  }
  return healthPromise;
}

// --- playback errors ---------------------------------------------------------------------------

const MEDIA_ERRORS = { 1: 'aborted', 2: 'network', 3: 'decode', 4: 'not supported' };

/** Remembers the last video that failed to play, for the report. Returns a short code to show. */
/** `err`: a MediaError, or { code, message } kept from an earlier attempt. */
export function recordPlayError(m, err, tried = []) {
  const code = err ? err.code : 0;
  const entry = {
    at: new Date().toISOString(),
    code,
    kind: MEDIA_ERRORS[code] || 'unknown',
    message: (err && err.message) || '',
    mime: m.mimeType || '',
    size: m.sizeBytes || 0,
    tried: tried.join(','),
  };
  try { localStorage.setItem(PLAY_ERROR_KEY, JSON.stringify(entry)); } catch { /* private mode */ }
  return `${code} ${entry.kind}`;
}

function lastPlayError() {
  try { return JSON.parse(localStorage.getItem(PLAY_ERROR_KEY) || 'null'); } catch { return null; }
}

// --- the warning ---------------------------------------------------------------------------------

/** The explanation and the steps to fix it, for a health problem. */
export function healthWarning(problem, { compact = false } = {}) {
  if (!problem) return null;
  const steps = problem === 'lockdown'
    ? ['diag.fixLockdown1', 'diag.fixLockdown2', 'diag.fixReimport']
    : ['diag.fixPrivate', 'diag.fixLockdown1', 'diag.fixReimport'];
  return h('div', { class: 'diag-warning' },
    h('h2', {}, icon('info', 22), t(problem === 'lockdown' ? 'diag.lockdownTitle' : 'diag.bytesTitle')),
    compact ? null : h('p', {}, t(problem === 'lockdown' ? 'diag.lockdownBody' : 'diag.bytesBody')),
    h('ol', {}, steps.map((k) => h('li', {}, t(k)))));
}

/** Once per visit, when something on this phone will stop videos from working. */
export async function warnAtStartup(show) {
  const { problem } = await storageHealth();
  if (!problem) return;
  try {
    if (sessionStorage.getItem(DISMISS_KEY) === problem) return;
    sessionStorage.setItem(DISMISS_KEY, problem);
  } catch { /* private mode: show it */ }
  show(healthWarning(problem));
}

// --- the report ----------------------------------------------------------------------------------

function canPlay(type) {
  try { return document.createElement('video').canPlayType(type) || 'no'; } catch { return 'no'; }
}

/** Lines of "key: value", plain English so they can be sent to the developer as they are. */
export async function diagnosticsReport() {
  const health = await storageHealth();
  const lines = [];
  const add = (k, v) => lines.push(`${k}: ${v}`);
  add('app', APP_VERSION);
  add('browser', navigator.userAgent);
  add('home screen app', isStandalone() ? 'yes' : 'no');
  add('storage mode', health.mode);
  add('lockdown suspected', health.lockdown ? 'yes' : 'no');
  add('webassembly', wasmAvailable() ? 'yes' : 'no');
  add('webgl', webglAvailable() ? 'yes' : 'no');
  add('frame copy', frameCopyState());
  add('can play h264', canPlay('video/mp4; codecs="avc1.42E01E"'));
  add('can play hevc', canPlay('video/mp4; codecs="hvc1.1.6.L93.B0"'));
  add('can play quicktime', canPlay('video/quicktime'));

  try {
    const est = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate() : null;
    if (est) add('storage used', `${Math.round((est.usage || 0) / 1048576)} MB of ${Math.round((est.quota || 0) / 1048576)} MB`);
    const persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted() : null;
    if (persisted !== null) add('persisted', persisted ? 'yes' : 'no');
  } catch { /* not offered */ }

  const media = [...lib.media.values()];
  const videos = media.filter((m) => m.type === 'VIDEO');
  const types = {};
  for (const m of videos) types[m.mimeType || '?'] = (types[m.mimeType || '?'] || 0) + 1;
  add('media rows', `${media.length} (${videos.length} videos: ${Object.entries(types).map(([k, n]) => `${k} x${n}`).join(', ') || 'none'})`);
  try {
    const keys = new Set(await db.blobKeys());
    const missing = media.filter((m) => !keys.has(m.blobKey)).length;
    const thumbs = videos.filter((m) => m.thumbKey && keys.has(m.thumbKey)).length;
    add('missing files', missing);
    add('video thumbnails stored', `${thumbs} of ${videos.length}`);
  } catch (e) {
    add('missing files', `can't tell (${(e && e.message) || e})`);
  }

  const err = lastPlayError();
  add('play mode', preferredPlayMode());
  let levelFix = null;
  try { levelFix = JSON.parse(localStorage.getItem('jn.levelFix') || 'null'); } catch { /* private mode */ }
  add('videos checked for level', `${videos.filter((m) => m.levelOk === LEVEL_OK).length} of ${videos.length}`);
  add('level fix', levelFix
    ? `${levelFix.count} relabelled ${levelText(levelFix.from)} -> ${levelText(levelFix.to)}`
      + (levelFix.stillWrong != null ? `, stored ok ${levelFix.stored}, still wrong ${levelFix.stillWrong} (reads ${levelText(levelFix.storedLevel)})` : '')
      + ` (${levelFix.at})`
    : 'none needed');
  add('last play error', err ? `${err.code} ${err.kind} ${err.message} (${err.mime}, ${err.size} B, tried ${err.tried || 'src'}, ${err.at})` : 'none');
  return lines;
}

// --- a live test on one stored video -------------------------------------------------------------

function waitFor(target, okEvent, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { done(); reject(new Error(`no ${okEvent} after ${ms / 1000} s`)); }, ms);
    const ok = () => { done(); resolve(); };
    const bad = () => {
      done();
      const e = target.error;
      reject(new Error(e ? `media error ${e.code} ${MEDIA_ERRORS[e.code] || ''} ${e.message || ''}`.trim() : 'media error'));
    };
    // Capture: an error from a <source> child doesn't bubble.
    const done = () => { clearTimeout(timer); target.removeEventListener(okEvent, ok); target.removeEventListener('error', bad, true); };
    target.addEventListener(okEvent, ok);
    target.addEventListener('error', bad, true);
  });
}

/**
 * Reads the first stored video, plays its metadata and copies a frame, reporting each step.
 * Resolves lines of text; never throws.
 */
export async function videoTest() {
  const lines = [];
  const add = (k, v) => lines.push(`${k}: ${v}`);
  const m = [...lib.media.values()].find((x) => x.type === 'VIDEO');
  if (!m) { add('video test', 'no videos in the library'); return lines; }
  add('video test', `${m.fileName} (${m.mimeType}, ${m.sizeBytes} B)`);

  let blob;
  try {
    blob = await db.getBlob(m.blobKey);
  } catch (e) {
    add('read', `failed: ${(e && e.message) || e}`);
    return lines;
  }
  if (!blob) { add('read', 'file missing'); return lines; }
  add('read', `${blob.size} B, type "${blob.type}", ${blob instanceof File ? 'File' : 'Blob'}`);
  const avc = await avcInfo(blob);
  add('h264', avc ? `level ${levelText(avc.level)}, ${avc.width}x${avc.height}, ${avc.refFrames} ref frames` : 'not found');

  try {
    const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    const tag = String.fromCharCode(...head.slice(4, 8));
    add('header', tag === 'ftyp' ? 'ok (ftyp)' : `unexpected "${tag.replace(/[^\x20-\x7e]/g, '?')}"`);
  } catch (e) {
    add('header', `can't read the bytes: ${(e && e.message) || e}`);
    return lines;
  }

  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.setAttribute('playsinline', '');
  v.preload = 'auto';
  Object.assign(v.style, { position: 'fixed', left: '-10px', top: '-10px', width: '2px', height: '2px', opacity: '0', pointerEvents: 'none' });
  document.body.append(v);
  try {
    // Every way the player can load a stored video (media.js PLAY_MODES), each on its own.
    let loaded = false;
    for (const mode of PLAY_MODES) {
      try {
        const waiting = waitFor(v, 'loadedmetadata', 15000);
        waiting.catch(() => {}); // awaited below unless the file is missing
        if (!(await setVideoSource(v, m.blobKey, m.mimeType, mode))) { add(`load (${mode})`, 'file missing'); continue; }
        await waiting;
        add(`load (${mode})`, `ok, ${v.videoWidth}x${v.videoHeight}, ${Number.isFinite(v.duration) ? v.duration.toFixed(1) : '?'} s${v.dataset.relabelled ? ' (relabelled copy)' : ''}`);
        loaded = true;
        break;
      } catch (e) {
        add(`load (${mode})`, `failed: ${e.message}${v.dataset.relabelled ? " (relabelled copy)" : ""}`);
      }
    }
    if (!loaded) return lines;
    try {
      if (v.readyState < 2) await waitFor(v, 'loadeddata', 8000);
      v.currentTime = Math.min(0.5, (v.duration || 1) / 3);
      await waitFor(v, 'seeked', 8000);
      const c = document.createElement('canvas');
      c.width = 64; c.height = 64;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(v, 0, 0, 64, 64);
      const d = ctx.getImageData(0, 0, 64, 64).data;
      let max = 0;
      for (let i = 0; i < d.length; i += 4) max = Math.max(max, d[i] + d[i + 1] + d[i + 2]);
      add('frame', max < 60 ? 'blank (black)' : 'ok');
    } catch (e) {
      add('frame', `failed: ${e.message}`);
    }
  } finally {
    v.removeAttribute('src');
    v.replaceChildren();
    v.load();
    v.remove();
  }
  return lines;
}
