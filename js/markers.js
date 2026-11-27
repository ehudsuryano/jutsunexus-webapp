/**
 * Video markers: a moment in a clip plus a note, as in the Android app (src/data/rows.ts
 * decodeMarkers). Stored on the media row as `markers` and carried in packages on each media
 * entry as `markers: [{ id, timeMs, note }]` (absent = none; older apps ignore it).
 */

/** Longest note kept; a marker is a reminder, not the technique's notes. */
export const MARKER_NOTE_MAX = 500;

/** Drops anything malformed, rounds times, trims notes and sorts by time. Never throws. */
export function cleanMarkers(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const x of list) {
    if (!x || typeof x !== 'object') continue;
    const timeMs = x.timeMs;
    if (typeof timeMs !== 'number' || !Number.isFinite(timeMs) || timeMs < 0) continue;
    out.push({
      id: typeof x.id === 'string' && x.id ? x.id.slice(0, 64) : `m${out.length}_${Math.round(timeMs)}`,
      timeMs: Math.round(timeMs),
      note: typeof x.note === 'string' ? x.note.trim().slice(0, MARKER_NOTE_MAX) : '',
    });
  }
  return out.sort((a, b) => a.timeMs - b.timeMs);
}
