/**
 * The practice log (as in the Android app 1.10.0): one entry per time a technique was practiced,
 * with optional reps, a 1–5 rating and a note. Rows live in the `practice` store (library.js
 * holds them in `lib.practice`). `sets` is kept for the shape the apps share (FitnessNexus logs
 * sets); this app never fills it, and keeps whatever a backup brought.
 */
import { lib, commit, uuid } from './library.js';
import { t, tn, lang } from './i18n.js';

export const MAX_REPS = 100000;
export const PRACTICE_NOTE_MAX = 2000;
const DAY_MS = 86_400_000;
const SET_KINDS = ['WARMUP', 'NORMAL', 'DROP', 'FAILURE'];

// --- days ---------------------------------------------------------------------------------------

/** Local midnight of the day `ms` falls in. */
export function startOfDay(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** "2026-12-10" in local time: a stable key for grouping entries by day. */
export function dayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** The same time of day, `days` days later (negative: earlier). Safe across DST changes. */
export function shiftDays(ms, days) {
  const d = new Date(ms);
  d.setDate(d.getDate() + days);
  return d.getTime();
}

/** Whole days since `ms` (0 = today, 1 = yesterday), by calendar day. */
export function daysAgo(ms, now = Date.now()) {
  return Math.max(0, Math.round((startOfDay(now) - startOfDay(ms)) / DAY_MS));
}

/** Start of the current week: Sunday, as the week starts in Israel and the US. */
export function startOfWeek(now = Date.now()) {
  const d = new Date(startOfDay(now));
  d.setDate(d.getDate() - d.getDay());
  return d.getTime();
}

/** Days in a row with an entry, counting back from today (or from yesterday, before today's training). */
export function currentStreak(entries, now = Date.now()) {
  const days = new Set(entries.map((e) => dayKey(e.practicedAt)));
  let cursor = startOfDay(now);
  if (!days.has(dayKey(cursor))) cursor = shiftDays(cursor, -1);
  let streak = 0;
  while (days.has(dayKey(cursor))) {
    streak++;
    cursor = shiftDays(cursor, -1);
  }
  return streak;
}

const dateFormat = new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'short', year: 'numeric' });
const weekdayFormat = new Intl.DateTimeFormat(lang, { weekday: 'long', day: 'numeric', month: 'long' });
const timeFormat = new Intl.DateTimeFormat(lang, { hour: 'numeric', minute: '2-digit' });

export const formatDate = (ms) => dateFormat.format(ms);
export const formatTime = (ms) => timeFormat.format(ms);

/** "Today", "Yesterday" or the date: how the log heads a day. */
export function dayLabel(ms) {
  const ago = daysAgo(ms);
  if (ago === 0) return t('practice.today');
  if (ago === 1) return t('practice.yesterday');
  return daysAgo(ms) < 7 ? weekdayFormat.format(ms) : formatDate(ms);
}

/** "Today", "Yesterday", "3 days ago" or the date: when something was last practiced. */
export function practicedWhen(ms) {
  const ago = daysAgo(ms);
  if (ago === 0) return t('practice.today');
  if (ago === 1) return t('practice.yesterday');
  if (ago < 7) return tn('practice.daysAgo', ago);
  return formatDate(ms);
}

// --- values -------------------------------------------------------------------------------------

export function clampRating(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const r = Math.round(value);
  return r >= 1 && r <= 5 ? r : null;
}

/** A count typed by the user, or null for empty/invalid input. */
export function parseCount(text, max = MAX_REPS) {
  const n = Number.parseInt(String(text).replace(/[^0-9]/g, ''), 10);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(n, max);
}

/** Sets from a backup: drops anything malformed. Never throws. */
export function decodeSets(list) {
  if (!Array.isArray(list)) return [];
  const num = (v, max) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(v, max) : null);
  return list.filter((x) => x && typeof x === 'object').slice(0, 200).map((o) => ({
    kind: SET_KINDS.includes(o.kind) ? o.kind : 'NORMAL',
    reps: num(o.reps, MAX_REPS),
    weightKg: num(o.weightKg, 10000),
    durationSec: num(o.durationSec, 24 * 3600),
  }));
}

const cleanNote = (note) => String(note || '').trim().slice(0, PRACTICE_NOTE_MAX);

// --- queries ------------------------------------------------------------------------------------

const newestFirst = (a, b) => b.practicedAt - a.practicedAt || (b.createdAt || 0) - (a.createdAt || 0);

/** Every entry, newest first. */
export function allEntries() {
  return [...lib.practice.values()].sort(newestFirst);
}

export function entriesFor(techniqueId) {
  return allEntries().filter((e) => e.techniqueId === techniqueId);
}

/** { count, last } for a technique (last = 0 when never practiced). */
export function practiceOf(techniqueId) {
  let count = 0;
  let last = 0;
  for (const e of lib.practice.values()) {
    if (e.techniqueId !== techniqueId) continue;
    count++;
    last = Math.max(last, e.practicedAt);
  }
  return { count, last };
}

/** The name an entry shows: the technique's current name, or the saved one once it's deleted. */
export function entryName(e) {
  const x = e.techniqueId ? lib.techniques.get(e.techniqueId) : null;
  return x ? x.name : t('practice.deletedTechnique', { name: e.techniqueName || '?' });
}

// --- changes ------------------------------------------------------------------------------------

/** draft: { practicedAt, reps, rating, note }. Resolves the new entry's id. */
export async function logPractice(technique, draft, sessionId = null) {
  const row = {
    id: uuid(), techniqueId: technique.id, techniqueName: technique.name,
    practicedAt: draft.practicedAt, reps: draft.reps ?? null, rating: clampRating(draft.rating),
    note: cleanNote(draft.note), sets: [], sessionId, createdAt: Date.now(),
  };
  await commit({ practice: [row] });
  return row.id;
}

export async function updatePractice(id, draft) {
  const e = lib.practice.get(id);
  if (!e) return;
  const x = e.techniqueId ? lib.techniques.get(e.techniqueId) : null;
  await commit({
    practice: [{
      ...e, practicedAt: draft.practicedAt, reps: draft.reps ?? null, rating: clampRating(draft.rating),
      note: cleanNote(draft.note), ...(x ? { techniqueName: x.name } : {}),
    }],
  });
}

export async function deletePractice(id) {
  await commit({ delPractice: [id] });
}

/** Entries for a backup (the app's PracticeDto). */
export function practiceDtos() {
  return allEntries().map((e) => ({
    techniqueId: e.techniqueId, techniqueName: e.techniqueName, practicedAt: e.practicedAt,
    reps: e.reps, rating: e.rating, note: e.note,
    ...(e.sets && e.sets.length ? { sets: e.sets } : {}),
    sessionId: e.sessionId ?? null,
  }));
}

/** A backup's entries as rows, re-pointed at the imported techniques' new ids. */
export function rowsFromDtos(dtos, techniqueIdMap, techniqueNames) {
  const now = Date.now();
  return (Array.isArray(dtos) ? dtos : [])
    .filter((p) => p && typeof p.practicedAt === 'number' && Number.isFinite(p.practicedAt))
    .map((p) => {
      const techniqueId = p.techniqueId != null ? techniqueIdMap.get(p.techniqueId) ?? null : null;
      return {
        id: uuid(), techniqueId,
        techniqueName: (techniqueId && techniqueNames.get(techniqueId)) || (typeof p.techniqueName === 'string' ? p.techniqueName : ''),
        practicedAt: p.practicedAt,
        reps: typeof p.reps === 'number' && Number.isFinite(p.reps) && p.reps > 0 ? Math.min(Math.round(p.reps), MAX_REPS) : null,
        rating: clampRating(p.rating),
        note: typeof p.note === 'string' ? p.note.slice(0, PRACTICE_NOTE_MAX) : '',
        sets: decodeSets(p.sets),
        sessionId: typeof p.sessionId === 'string' ? p.sessionId : null,
        createdAt: now,
      };
    });
}

/**
 * A syllabus update replaces its techniques with new copies: their practice entries follow the
 * copy with the same origin (the sender's id), else the only one with the same name.
 */
export function carryOver(oldTechniques, newTechniques) {
  if (!oldTechniques.length || !newTechniques.length) return [];
  const byOrigin = new Map();
  const byName = new Map();
  for (const x of newTechniques) {
    if (x.originId) byOrigin.set(x.originId, x);
    const key = x.name.trim().toLowerCase();
    byName.set(key, byName.has(key) ? null : x);
  }
  const target = new Map();
  for (const o of oldTechniques) {
    const match = (o.originId && byOrigin.get(o.originId)) || byName.get(o.name.trim().toLowerCase());
    if (match) target.set(o.id, match);
  }
  const moved = [];
  for (const e of lib.practice.values()) {
    const to = e.techniqueId ? target.get(e.techniqueId) : null;
    if (to) moved.push({ ...e, techniqueId: to.id, techniqueName: to.name });
  }
  return moved;
}
