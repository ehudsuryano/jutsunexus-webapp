/**
 * Turns the AI's actions into Steps the user reviews: each says in plain words what it will do, or
 * why it can't, and carries a `run` that does it. Planning works on a copy of the library so that
 * later actions can name what earlier ones create, rename or move; things created in the plan get
 * `new:` ids, mapped to real ids as the steps run (and a step that needs one waits for the step
 * that makes it: `deps`).
 *
 * Nothing here changes the library until `applySteps`. Syllabus items follow the app's rules:
 * they can be favorited, practiced and linked TO, never edited, moved or deleted.
 * A port of the Android app's src/ai/plan.ts; keep the action list in step with brief.js.
 *
 * Step: { title, lines[], danger, error (null when it can run), deps[], run(ids) }
 * StepResult: { status: 'done' } | { status: 'failed', reason } | { status: 'skipped' }
 */
import { t, tn } from '../i18n.js';
import {
  lib, newGroup, newTechnique, saveGroup, saveTechnique, deleteGroup, deleteTechnique, setFavorite,
  canMoveGroup, validGroupId, DIFFICULTIES, CLASSIFICATIONS, commit, deleteMedia, mediaOf, uuid,
} from '../library.js';
import { cleanMarkers } from '../markers.js';
import { homeGroupOf } from './brief.js';
import { setMeta } from '../db.js';
import { setPref } from '../prefs.js';
import { setLibraryLayout } from '../graph/view.js';
import {
  clampRating, dayKey, dayLabel, shiftDays, startOfDay, MAX_REPS, PRACTICE_NOTE_MAX,
  logPractice, updatePractice, deletePractice, logSession, atTime, timeText, sessionKindLabel,
  SESSION_NOTE_MAX, SESSION_TITLE_MAX,
} from '../practice.js';
import { clock, cloneWorld, groupPathOf, NEW_ID_PREFIX, techniquePathOf } from './world.js';

// --- Reading fields --------------------------------------------------------------------------

function str(v) {
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number') return String(v);
  return undefined;
}

function strList(v) {
  if (v == null) return undefined;
  const items = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : [];
  return items
    .map((x) => (typeof x === 'string' ? x.trim() : typeof x === 'number' ? String(x) : ''))
    .filter((x) => x.length > 0);
}

/** Steps: a list, or lines of one string; numbering the AI added anyway is dropped. */
function stepList(v) {
  if (v == null) return undefined;
  const items = typeof v === 'string' ? v.split('\n') : Array.isArray(v) ? v : [];
  return items
    .filter((x) => typeof x === 'string')
    .map((s) => s.trim().replace(/^(?:\d+\s*[.):-]|[-•*])\s*/, ''))
    .filter((s) => s.length > 0);
}

/** Text that may come as a list of lines. */
function text(v) {
  if (Array.isArray(v)) return strList(v)?.join('\n');
  return str(v);
}

function bool(v) {
  if (typeof v === 'boolean') return v;
  if (v === 'true' || v === 1) return true;
  if (v === 'false' || v === 0) return false;
  return undefined;
}

function count(v) {
  if (v === null) return null;
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.trim()) : NaN;
  if (!Number.isFinite(n) || n < 0) return undefined;
  return Math.min(Math.round(n), MAX_REPS);
}

function links(v) {
  if (!Array.isArray(v)) return undefined;
  const out = [];
  for (const l of v) {
    if (typeof l === 'string' && /^https?:\/\//i.test(l.trim())) out.push({ title: '', url: l.trim() });
    else if (l && typeof l === 'object') {
      const url = str(l.url);
      if (url && /^https?:\/\//i.test(url)) out.push({ title: str(l.title) ?? '', url });
    }
  }
  return out;
}

const has = (a, key) => a[key] !== undefined;

function enumOf(values, v) {
  const s = str(v)?.toUpperCase().replace(/[\s-]+/g, '_');
  return s && values.includes(s) ? s : undefined;
}

const DIFFS = DIFFICULTIES.filter((d) => d !== 'UNSPECIFIED');
const TYPES = CLASSIFICATIONS.filter((c) => c !== 'UNSPECIFIED');

// --- Finding things by name ------------------------------------------------------------------

const norm = (s) => String(s).trim().toLowerCase().replace(/\s+/g, ' ');
const splitPath = (ref) => ref.split(/\s*[›>]\s*/).map((p) => p.trim()).filter((p) => p.length > 0);

/** Does `path` (names from the top) end with `suffix`? */
function endsWith(path, suffix) {
  if (suffix.length > path.length) return false;
  const offset = path.length - suffix.length;
  return suffix.every((s, i) => norm(path[offset + i]) === norm(s));
}

function groupNames(world, id) {
  const path = groupPathOf(world, id);
  return path ? path.split(' › ') : [];
}

const TOP_LEVEL = /^(?:|top|top level|root|library|none|null|ספרייה|הספרייה|רמה עליונה|הרמה העליונה|שורש)$/i;

/** { item } or { error } */
function findGroup(world, ref) {
  const name = str(ref);
  if (!name) return { error: t('ai.errMissing', { field: 'group' }) };
  const parts = splitPath(name);
  const matches = world.groups.filter((g) => endsWith(groupNames(world, g.id), parts));
  if (matches.length === 1) return { item: matches[0] };
  if (matches.length === 0) return { error: t('ai.errNoGroup', { name }) };
  return { error: t('ai.errAmbiguous', { name, list: matches.map((g) => groupPathOf(world, g.id)).join('; ') }) };
}

/** A destination: a group, or the top level (null / "root" / missing). */
function findDestination(world, ref) {
  if (ref == null || (typeof ref === 'string' && TOP_LEVEL.test(ref.trim()))) return { item: null };
  return findGroup(world, ref);
}

function findTechnique(world, ref) {
  const name = str(ref);
  if (!name) return { error: t('ai.errMissing', { field: 'technique' }) };
  const parts = splitPath(name);
  const matches = world.techniques.filter((x) => endsWith([...groupNames(world, x.groupId), x.name], parts));
  if (matches.length === 1) return { item: matches[0] };
  if (matches.length === 0) return { error: t('ai.errNoTechnique', { name }) };
  return { error: t('ai.errAmbiguous', { name, list: matches.map((x) => techniquePathOf(world, x)).join('; ') }) };
}

// --- Dates -----------------------------------------------------------------------------------

/** A day the AI named, as a time on that day (now's time of day, like the log dialog). */
function parseDay(v) {
  const raw = str(v) ?? 'today';
  const s = raw.toLowerCase();
  const now = Date.now();
  if (s === '' || s === 'today' || s === 'היום') return { at: now };
  if (s === 'yesterday' || s === 'אתמול') return { at: shiftDays(now, -1) };
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (!m) return { error: t('ai.errBadDate', { value: raw }) };
  const target = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  if (Number.isNaN(target)) return { error: t('ai.errBadDate', { value: raw }) };
  const days = Math.round((startOfDay(now) - startOfDay(target)) / 86_400_000);
  if (days < 0) return { error: t('ai.errFuture') };
  return { at: shiftDays(now, -days) };
}

function sessionKindOf(v) {
  const s = (str(v) ?? '').toLowerCase();
  if (s === 'note') return 'NOTE';
  return s === 'trained' ? 'TRAINED' : 'TAUGHT';
}

function findEntry(world, technique, at) {
  const key = dayKey(at);
  return world.entries.find((e) => e.techniqueId === technique.id && dayKey(e.practicedAt) === key);
}

// --- Planning --------------------------------------------------------------------------------

/** Real id for an id that may be one the plan created. */
function real(ids, id) {
  if (id == null || !id.startsWith(NEW_ID_PREFIX)) return id;
  const found = ids.get(id);
  if (!found) throw new Error(t('ai.errNotCreated'));
  return found;
}

function depsOf(ctx, ...ids) {
  const out = [];
  for (const id of ids) {
    const step = id != null ? ctx.createdBy.get(id) : undefined;
    if (step != null && !out.includes(step)) out.push(step);
  }
  return out;
}

const quoteList = (items) => items.join(', ');
const NOOP = async () => {};

function failed(title, error) {
  return { title, lines: [], danger: false, error, deps: [], run: NOOP };
}

function where(world, groupId) {
  return groupId == null ? t('ai.topLevel') : groupPathOf(world, groupId);
}

/** The technique and group currently in the library, or an error. */
function currentTechnique(id) {
  const x = lib.techniques.get(id);
  if (!x) throw new Error(t('ai.errGone'));
  return x;
}

function currentGroup(id) {
  const g = lib.groups.get(id);
  if (!g) throw new Error(t('ai.errGone'));
  return g;
}

/** The fields of create/edit technique shared by both, applied to `x` and described in `lines`. */
function techniqueFields(a, x, lines, editing) {
  const name = str(a.name);
  if (editing && name && name !== x.name) {
    x.name = name;
    lines.push(t('ai.lnRename', { value: name }));
  }
  const description = text(a.description);
  if (description !== undefined) {
    x.description = description;
    if (description) lines.push(t('ai.lnDescription', { value: description }));
  }
  const steps = stepList(a.steps);
  if (steps !== undefined) {
    x.steps = steps;
    lines.push(t('ai.lnSteps'), ...steps.map((s, i) => `   ${i + 1}. ${s}`));
  }
  const addSteps = stepList(a.add_steps);
  if (addSteps && addSteps.length > 0) {
    const from = x.steps.length;
    x.steps = [...x.steps, ...addSteps];
    lines.push(t('ai.lnAddSteps'), ...addSteps.map((s, i) => `   ${from + i + 1}. ${s}`));
  }
  if (has(a, 'difficulty')) {
    const d = enumOf(DIFFS, a.difficulty);
    if (d) {
      x.difficulty = d;
      lines.push(t('ai.lnDifficulty', { value: t(`difficulty.${d}`) }));
    } else lines.push(t('ai.lnIgnored', { field: 'difficulty', value: String(a.difficulty) }));
  }
  const typeRaw = a.type ?? a.classification;
  if (typeRaw !== undefined) {
    const c = enumOf(TYPES, typeRaw);
    if (c) {
      x.classification = c;
      lines.push(t('ai.lnType', { value: t(`classification.${c}`) }));
    } else lines.push(t('ai.lnIgnored', { field: 'type', value: String(typeRaw) }));
  }
  const position = str(a.position);
  if (position !== undefined) {
    x.position = position;
    if (position) lines.push(t('ai.lnPosition', { value: position }));
  }
  const tags = strList(a.tags);
  if (tags !== undefined) {
    x.tags = [...new Set(tags)];
    if (tags.length > 0 || editing) lines.push(t('ai.lnTags', { value: quoteList(x.tags) || '—' }));
  }
  const addTags = strList(a.add_tags)?.filter((s) => !x.tags.some((y) => norm(y) === norm(s)));
  if (addTags && addTags.length > 0) {
    x.tags = [...x.tags, ...addTags];
    lines.push(t('ai.lnAddTags', { value: quoteList(addTags) }));
  }
  const removeTags = strList(a.remove_tags);
  if (removeTags && removeTags.length > 0) {
    const drop = new Set(removeTags.map(norm));
    const gone = x.tags.filter((s) => drop.has(norm(s)));
    x.tags = x.tags.filter((s) => !drop.has(norm(s)));
    if (gone.length > 0) lines.push(t('ai.lnRemoveTags', { value: quoteList(gone) }));
  }
  const notes = text(a.notes);
  if (notes !== undefined) {
    x.notes = notes;
    if (notes || editing) lines.push(t('ai.lnNotes', { value: notes || '—' }));
  }
  const addNote = text(a.add_note);
  if (addNote) {
    x.notes = String(x.notes || '').trim() ? `${x.notes.trim()}\n\n${addNote}` : addNote;
    lines.push(t('ai.lnAddNote', { value: addNote }));
  }
  const setLinks = links(a.links);
  if (setLinks !== undefined) {
    x.links = editing ? [...x.links, ...setLinks] : setLinks;
    if (setLinks.length > 0) lines.push(t('ai.lnLinks', { value: setLinks.map((l) => l.url).join(', ') }));
  }
  const addLinks = links(a.add_links);
  if (addLinks && addLinks.length > 0) {
    x.links = [...x.links, ...addLinks];
    lines.push(t('ai.lnAddLinks', { value: addLinks.map((l) => l.url).join(', ') }));
  }
  const removeLinks = strList(a.remove_links);
  if (removeLinks && removeLinks.length > 0) {
    const drop = new Set(removeLinks.map(norm));
    const gone = x.links.filter((l) => drop.has(norm(l.url)) || drop.has(norm(l.title || '')));
    x.links = x.links.filter((l) => !gone.includes(l));
    if (gone.length > 0) lines.push(t('ai.lnRemoveLinks', { value: gone.map((l) => l.title || l.url).join(', ') }));
  }
}

/** Fields of create/edit group, applied to `g` and described in `lines`. */
function groupFields(a, g, lines, editing) {
  const name = str(a.name);
  if (editing && name && name !== g.name) {
    g.name = name;
    lines.push(t('ai.lnRename', { value: name }));
  }
  const description = text(a.description);
  if (description !== undefined) {
    g.description = description;
    if (description || editing) lines.push(t('ai.lnDescription', { value: description || '—' }));
  }
  const tags = strList(a.tags);
  if (tags !== undefined) {
    g.tags = [...new Set(tags)];
    if (tags.length > 0 || editing) lines.push(t('ai.lnTags', { value: quoteList(g.tags) || '—' }));
  }
  const addTags = strList(a.add_tags)?.filter((s) => !g.tags.some((y) => norm(y) === norm(s)));
  if (addTags && addTags.length > 0) {
    g.tags = [...g.tags, ...addTags];
    lines.push(t('ai.lnAddTags', { value: quoteList(addTags) }));
  }
  const removeTags = strList(a.remove_tags);
  if (removeTags && removeTags.length > 0) {
    const drop = new Set(removeTags.map(norm));
    const gone = g.tags.filter((s) => drop.has(norm(s)));
    g.tags = g.tags.filter((s) => !drop.has(norm(s)));
    if (gone.length > 0) lines.push(t('ai.lnRemoveTags', { value: quoteList(gone) }));
  }
  const notes = text(a.notes);
  if (notes !== undefined) {
    g.notes = notes;
    if (notes || editing) lines.push(t('ai.lnNotes', { value: notes || '—' }));
  }
  const addNote = text(a.add_note);
  if (addNote) {
    g.notes = String(g.notes || '').trim() ? `${g.notes.trim()}\n\n${addNote}` : addNote;
    lines.push(t('ai.lnAddNote', { value: addNote }));
  }
}

function lockedError(world, name, groupId) {
  return world.isLockedGroup(groupId) ? t('ai.errLocked', { name }) : null;
}

function descendantsOf(world, groupId) {
  const out = [groupId];
  for (let i = 0; i < out.length; i++) {
    for (const g of world.groups) if (g.parentId === out[i]) out.push(g.id);
  }
  return out;
}

/** A related link has no direction here (library.relatedOf): either side holding it counts. */
function areRelated(a, b) {
  return (a.relatedIds || []).includes(b.id) || (b.relatedIds || []).includes(a.id);
}

/** findTechnique, or the technique Ask AI was opened on when the AI named none. */
function findTq(ctx, ref) {
  if (ref === undefined && ctx.here != null) {
    const x = ctx.world.techniqueById(ctx.here);
    if (x) return { item: x };
  }
  return findTechnique(ctx.world, ref);
}

const ALL = /^(?:all|every|everything|הכל|הכול|כולם|את כולם)$/i;

/** A list of references: an array, one value, or "1, 2". */
function refs(v) {
  if (v == null) return [];
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter((x) => x.length > 0);
  return String(v).split(',').map((x) => x.trim()).filter((x) => x.length > 0);
}

/** "#3", "video 3" or "3" → 3. */
function numberIn(ref) {
  const m = /^(?:#|clip\s*|video\s*|media\s*|קליפ\s*|סרטון\s*)?(\d+)$/i.exec(String(ref).trim());
  return m ? Number(m[1]) : null;
}

function mediaLabel(p) {
  const kind = p.item.type === 'VIDEO' ? t('ai.mediaVideo') : p.item.type === 'IMAGE' ? t('ai.mediaPhoto') : p.item.fileName;
  const length = p.item.durationMs > 0 ? ` · ${clock(p.item.durationMs)}` : '';
  return t('ai.lnMedia', { n: p.n, kind, length });
}

/** A technique's media an action names (numbers or "all"; none = the media being watched). */
function pickMedia(ctx, x, v) {
  const list = ctx.base.media.get(x.id) || [];
  if (list.length === 0) return { error: t('ai.errNoMedia', { name: x.name }) };
  let wanted = refs(v);
  if (wanted.length === 0 && ctx.mediaHere != null) {
    const n = list.findIndex((m) => m.id === ctx.mediaHere) + 1;
    if (n > 0) wanted = [String(n)];
  }
  if (wanted.length === 0) return { error: t('ai.errMissing', { field: 'media' }) };
  const out = [];
  for (const ref of wanted) {
    if (ALL.test(ref)) {
      list.forEach((item, i) => {
        if (!ctx.usedMedia.has(item.id) && !out.some((p) => p.item === item)) out.push({ n: i + 1, item });
      });
      continue;
    }
    const n = numberIn(ref);
    const item = n != null ? list[n - 1] : undefined;
    if (!item) return { error: t('ai.errNoMediaN', { n: ref, name: x.name }) };
    if (ctx.usedMedia.has(item.id)) return { error: t('ai.errMediaUsed', { n: ref }) };
    if (!out.some((p) => p.item === item)) out.push({ n, item });
  }
  if (out.length === 0) return { error: t('ai.errNoMedia', { name: x.name }) };
  return { item: out };
}

/** "1:25", "85", "1:02:03" or a number of seconds → milliseconds. */
function parseTime(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return Math.round(v * 1000);
  const s = str(v);
  if (!s) return null;
  const parts = s.split(':').map((x) => x.trim());
  if (parts.length > 3 || parts.some((x) => !/^\d+(?:\.\d+)?$/.test(x))) return null;
  return Math.round(parts.reduce((acc, x) => acc * 60 + Number(x), 0) * 1000);
}

/** One video of a technique, for the marker actions: { x, video } or { step }. */
function pickVideo(ctx, a, title) {
  const found = findTq(ctx, a.technique);
  if (found.error) return { step: failed(title(str(a.technique) ?? '?'), found.error) };
  const x = found.item;
  const locked = lockedError(ctx.world, x.name, x.groupId);
  if (locked) return { step: failed(title(x.name), locked) };
  const picked = pickMedia(ctx, x, a.media ?? a.video);
  if (picked.error) return { step: failed(title(x.name), picked.error) };
  if (picked.item.length !== 1 || picked.item[0].item.type !== 'VIDEO') return { step: failed(title(x.name), t('ai.errOneVideo')) };
  return { x, video: picked.item[0] };
}

/** Saves a media row's changed fields, keeping whatever else it has now. */
async function saveMediaRow(id, change) {
  const current = lib.media.get(id);
  if (!current) throw new Error(t('ai.errGone'));
  await commit({ media: [{ ...current, ...change }] });
}

function planOne(a, ctx) {
  const w = ctx.world;
  switch (a.do) {
    case 'create_group': {
      const name = str(a.name);
      if (!name) return failed(t('ai.stCreateGroup', { name: '?' }), t('ai.errMissing', { field: 'name' }));
      const title = t('ai.stCreateGroup', { name });
      const parent = placeOf(ctx, a, ['parent', 'group', 'to']);
      if ('error' in parent) return failed(title, parent.error);
      const parentId = parent.item?.id ?? null;
      if (w.isLockedGroup(parentId)) return failed(title, t('ai.errLockedTarget', { name: parent.item.name }));
      const id = `${NEW_ID_PREFIX}${ctx.next++}`;
      const g = { id, parentId, name, description: '', tags: [], notes: '', links: [] };
      const lines = [t('ai.lnIn', { path: where(w, parentId) })];
      groupFields(a, g, lines, false);
      w.groups.push(g);
      ctx.createdBy.set(id, ctx.index);
      return {
        title, lines, danger: false, error: null, deps: depsOf(ctx, parentId),
        run: async (ids) => {
          const row = { ...newGroup(real(ids, g.parentId)), name: g.name, description: g.description, tags: g.tags, notes: g.notes };
          await saveGroup(row);
          ids.set(id, row.id);
        },
      };
    }

    case 'edit_group': {
      const found = findGroup(w, a.group ?? a.name);
      if ('error' in found) return failed(t('ai.stEditGroup', { name: str(a.group) ?? '?' }), found.error);
      const g = found.item;
      const title = t('ai.stEditGroup', { name: g.name });
      const locked = lockedError(w, g.name, g.id);
      if (locked) return failed(title, locked);
      const lines = [];
      groupFields({ ...a, name: a.group !== undefined ? a.name : undefined }, g, lines, true);
      if (lines.length === 0) return failed(title, t('ai.errNothing'));
      const snapshot = { ...g, tags: [...g.tags] };
      return {
        title, lines, danger: false, error: null, deps: depsOf(ctx, g.id),
        run: async (ids) => {
          const current = currentGroup(real(ids, snapshot.id));
          await saveGroup({ ...current, name: snapshot.name, description: snapshot.description, tags: snapshot.tags, notes: snapshot.notes });
        },
      };
    }

    case 'move_group': {
      const found = findGroup(w, a.group ?? a.name);
      if ('error' in found) return failed(t('ai.stMoveGroup', { name: str(a.group) ?? '?', to: '?' }), found.error);
      const g = found.item;
      const dest = findDestination(w, a.to ?? a.parent);
      const toName = 'item' in dest ? where(w, dest.item?.id ?? null) : str(a.to) ?? '?';
      const title = t('ai.stMoveGroup', { name: g.name, to: toName });
      if ('error' in dest) return failed(title, dest.error);
      const destId = dest.item?.id ?? null;
      if (w.isLockedGroup(g.id)) return failed(title, t('ai.errLocked', { name: g.name }));
      if (w.isLockedGroup(destId)) return failed(title, t('ai.errLockedTarget', { name: dest.item.name }));
      if (destId != null && descendantsOf(w, g.id).includes(destId)) return failed(title, t('ai.errIntoItself'));
      if (g.parentId === destId) return failed(title, t('ai.errNothing'));
      g.parentId = destId;
      const id = g.id;
      return {
        title, lines: [], danger: false, error: null, deps: depsOf(ctx, id, destId),
        run: async (ids) => {
          const current = currentGroup(real(ids, id));
          const to = real(ids, destId);
          if (!canMoveGroup(current.id, to)) throw new Error(t('ai.errIntoItself'));
          await saveGroup({ ...current, parentId: to });
        },
      };
    }

    case 'delete_group': {
      const found = findGroup(w, a.group ?? a.name);
      if ('error' in found) return failed(t('ai.stDeleteGroup', { name: str(a.group) ?? '?' }), found.error);
      const g = found.item;
      const title = t('ai.stDeleteGroup', { name: groupPathOf(w, g.id) });
      const subtree = descendantsOf(w, g.id);
      if (subtree.some((id) => w.isLockedGroup(id))) return { ...failed(title, t('ai.errHoldsSyllabus')), danger: true };
      const techniques = w.techniques.filter((x) => x.groupId != null && subtree.includes(x.groupId));
      const lines = [t('ai.lnDeletesInside', { groups: tn('ai.nGroups', subtree.length - 1), techniques: tn('ai.nTechniques', techniques.length) })];
      w.groups = w.groups.filter((x) => !subtree.includes(x.id));
      w.techniques = w.techniques.filter((x) => !techniques.includes(x));
      const id = g.id;
      return {
        title, lines, danger: true, error: null, deps: depsOf(ctx, id),
        run: async (ids) => { currentGroup(real(ids, id)); await deleteGroup(real(ids, id)); },
      };
    }

    case 'create_technique': {
      const name = str(a.name);
      if (!name) return failed(t('ai.stCreateTechnique', { name: '?' }), t('ai.errMissing', { field: 'name' }));
      const title = t('ai.stCreateTechnique', { name });
      const dest = placeOf(ctx, a, ['group', 'to', 'parent']);
      if ('error' in dest) return failed(title, dest.error);
      const groupId = dest.item?.id ?? null;
      if (w.isLockedGroup(groupId)) return failed(title, t('ai.errLockedTarget', { name: dest.item.name }));
      const id = `${NEW_ID_PREFIX}${ctx.next++}`;
      const x = {
        id, groupId, name, description: '', steps: [], difficulty: 'UNSPECIFIED', position: '', classification: 'UNSPECIFIED',
        tags: [], notes: '', links: [], relatedIds: [], leadsToIds: [], isFavorite: bool(a.favorite) === true,
      };
      const lines = [t('ai.lnIn', { path: where(w, groupId) })];
      techniqueFields(a, x, lines, false);
      if (x.isFavorite) lines.push(t('ai.lnFavorite'));
      w.techniques.push(x);
      ctx.createdBy.set(id, ctx.index);
      return {
        title, lines, danger: false, error: null, deps: depsOf(ctx, groupId),
        run: async (ids) => {
          const row = {
            ...newTechnique(real(ids, x.groupId)), name: x.name, description: x.description, steps: x.steps, difficulty: x.difficulty,
            position: x.position, classification: x.classification, tags: x.tags, notes: x.notes, links: x.links, isFavorite: x.isFavorite,
          };
          await saveTechnique(row);
          ids.set(id, row.id);
        },
      };
    }

    case 'edit_technique': {
      const found = findTq(ctx, a.technique ?? a.name);
      if ('error' in found) return failed(t('ai.stEditTechnique', { name: str(a.technique) ?? '?' }), found.error);
      const x = found.item;
      const title = t('ai.stEditTechnique', { name: x.name });
      const locked = lockedError(w, x.name, x.groupId);
      if (locked) return failed(title, locked);
      const lines = [];
      techniqueFields({ ...a, name: a.technique !== undefined ? a.name : undefined }, x, lines, true);
      if (has(a, 'favorite') && bool(a.favorite) !== undefined && bool(a.favorite) !== !!x.isFavorite) {
        x.isFavorite = bool(a.favorite);
        lines.push(x.isFavorite ? t('ai.lnFavorite') : t('ai.lnUnfavorite'));
      }
      if (lines.length === 0) return failed(title, t('ai.errNothing'));
      const snapshot = { ...x, steps: [...x.steps], tags: [...x.tags], links: [...x.links] };
      return {
        title, lines, danger: false, error: null, deps: depsOf(ctx, x.id),
        run: async (ids) => {
          const current = currentTechnique(real(ids, snapshot.id));
          await saveTechnique({
            ...current, name: snapshot.name, description: snapshot.description, steps: snapshot.steps, difficulty: snapshot.difficulty,
            position: snapshot.position, classification: snapshot.classification, tags: snapshot.tags, notes: snapshot.notes,
            links: snapshot.links, isFavorite: !!snapshot.isFavorite,
          });
        },
      };
    }

    case 'move_technique': {
      const found = findTq(ctx, a.technique ?? a.name);
      if ('error' in found) return failed(t('ai.stMoveTechnique', { name: str(a.technique) ?? '?', to: '?' }), found.error);
      const x = found.item;
      const dest = findDestination(w, a.to ?? a.group);
      const toName = 'item' in dest ? where(w, dest.item?.id ?? null) : str(a.to) ?? '?';
      const title = t('ai.stMoveTechnique', { name: x.name, to: toName });
      if ('error' in dest) return failed(title, dest.error);
      const destId = dest.item?.id ?? null;
      const locked = lockedError(w, x.name, x.groupId);
      if (locked) return failed(title, locked);
      if (w.isLockedGroup(destId)) return failed(title, t('ai.errLockedTarget', { name: dest.item.name }));
      if (x.groupId === destId) return failed(title, t('ai.errNothing'));
      x.groupId = destId;
      const id = x.id;
      return {
        title, lines: [], danger: false, error: null, deps: depsOf(ctx, id, destId),
        run: async (ids) => {
          const current = currentTechnique(real(ids, id));
          const to = real(ids, destId);
          if (to != null && validGroupId(to) == null) throw new Error(t('ai.errGone'));
          await saveTechnique({ ...current, groupId: to });
        },
      };
    }

    case 'delete_technique': {
      const found = findTq(ctx, a.technique ?? a.name);
      if ('error' in found) return failed(t('ai.stDeleteTechnique', { name: str(a.technique) ?? '?' }), found.error);
      const x = found.item;
      const title = t('ai.stDeleteTechnique', { name: techniquePathOf(w, x) });
      const locked = lockedError(w, x.name, x.groupId);
      if (locked) return { ...failed(title, locked), danger: true };
      w.techniques = w.techniques.filter((o) => o !== x);
      const id = x.id;
      return {
        title, lines: [t('ai.lnDeletesMedia')], danger: true, error: null, deps: depsOf(ctx, id),
        run: async (ids) => { currentTechnique(real(ids, id)); await deleteTechnique(real(ids, id)); },
      };
    }

    case 'favorite':
    case 'unfavorite': {
      const found = findTq(ctx, a.technique ?? a.name);
      const on = a.do === 'unfavorite' ? false : bool(a.on ?? a.favorite ?? a.value) ?? true;
      const key = on ? 'ai.stFavoriteOn' : 'ai.stFavoriteOff';
      if ('error' in found) return failed(t(key, { name: str(a.technique) ?? '?' }), found.error);
      const x = found.item;
      const title = t(key, { name: x.name });
      if (!!x.isFavorite === on) return failed(title, t('ai.errNothing'));
      x.isFavorite = on;
      const id = x.id;
      return {
        title, lines: [], danger: false, error: null, deps: depsOf(ctx, id),
        run: async (ids) => { currentTechnique(real(ids, id)); await setFavorite(real(ids, id), on); },
      };
    }

    case 'connect':
    case 'disconnect': {
      const connect = a.do === 'connect';
      const kind = norm(str(a.kind) ?? 'leads_to').replace(/[\s-]+/g, '_') === 'related' ? 'related' : 'leads_to';
      const key = kind === 'related'
        ? connect ? 'ai.stConnectRelated' : 'ai.stDisconnectRelated'
        : connect ? 'ai.stConnectLeads' : 'ai.stDisconnectLeads';
      const from = findTq(ctx, a.from ?? a.technique);
      const to = findTechnique(w, a.to);
      const title = t(key, {
        from: 'item' in from ? from.item.name : str(a.from) ?? '?',
        to: 'item' in to ? to.item.name : str(a.to) ?? '?',
      });
      if ('error' in from) return failed(title, from.error);
      if ('error' in to) return failed(title, to.error);
      const src = from.item;
      const dst = to.item;
      if (src === dst) return failed(title, t('ai.errSelf'));
      const locked = lockedError(w, src.name, src.groupId);
      if (locked) return failed(title, locked);
      const listKey = kind === 'related' ? 'relatedIds' : 'leadsToIds';
      const present = kind === 'related' ? areRelated(src, dst) : src.leadsToIds.includes(dst.id);
      if (present === connect) return failed(title, t('ai.errNothing'));
      // A related link can sit on either side: removing it clears both (the other side unless it's a syllabus's).
      const alsoOther = kind === 'related' && !connect && dst.relatedIds.includes(src.id) && !w.isLockedTechnique(dst);
      if (kind === 'related' && !connect && !src.relatedIds.includes(dst.id) && !alsoOther) return failed(title, t('ai.errLocked', { name: dst.name }));
      src[listKey] = connect ? [...src[listKey], dst.id] : src[listKey].filter((id) => id !== dst.id);
      if (alsoOther) dst.relatedIds = dst.relatedIds.filter((id) => id !== src.id);
      const srcId = src.id;
      const dstId = dst.id;
      return {
        title, lines: [], danger: false, error: null, deps: depsOf(ctx, srcId, dstId),
        run: async (ids) => {
          const current = currentTechnique(real(ids, srcId));
          const target = real(ids, dstId);
          currentTechnique(target);
          const list = (current[listKey] || []).filter((id) => id !== target);
          await saveTechnique({ ...current, [listKey]: connect ? [...list, target] : list });
          if (alsoOther) {
            const other = lib.techniques.get(target);
            if (other) await saveTechnique({ ...other, relatedIds: (other.relatedIds || []).filter((id) => id !== current.id) });
          }
        },
      };
    }

    case 'log_practice': {
      const found = findTq(ctx, a.technique ?? a.name);
      const day = parseDay(a.date);
      const dayText = 'at' in day ? dayLabel(day.at) : str(a.date) ?? '';
      if ('error' in found) return failed(t('ai.stLog', { name: str(a.technique) ?? '?', day: dayText }), found.error);
      const x = found.item;
      const title = t('ai.stLog', { name: x.name, day: dayText });
      if ('error' in day) return failed(title, day.error);
      const reps = count(a.reps) ?? null;
      const rating = clampRating(a.rating);
      const note = (text(a.note) ?? '').slice(0, PRACTICE_NOTE_MAX);
      const lines = [];
      if (reps != null) lines.push(t('ai.lnReps', { value: String(reps) }));
      if (rating != null) lines.push(t('ai.lnRating', { value: String(rating) }));
      if (note) lines.push(t('ai.lnNote', { value: note }));
      const id = x.id;
      const at = day.at;
      return {
        title, lines, danger: false, error: null, deps: depsOf(ctx, id),
        run: async (ids) => {
          const current = currentTechnique(real(ids, id));
          await logPractice({ id: current.id, name: current.name }, { practicedAt: at, reps, rating, note });
        },
      };
    }

    case 'log_session': {
      const kind = sessionKindOf(a.kind);
      const day = parseDay(a.date);
      const dayText = 'at' in day ? dayLabel(day.at) : str(a.date) ?? '';
      const name = (str(a.title) ?? '').slice(0, SESSION_TITLE_MAX);
      const title = kind === 'NOTE'
        ? t('ai.stDayNote', { name: name ? `${name}, ${dayText}` : dayText })
        : t('ai.stSession', { name: name || sessionKindLabel(kind), day: dayText });
      if ('error' in day) return failed(title, day.error);
      const time = str(a.time);
      const at = time ? atTime(day.at, time) : day.at;
      if (at == null) return failed(title, t('ai.errBadTime', { value: time ?? '' }));
      const note = (text(a.note) ?? '').slice(0, SESSION_NOTE_MAX);
      if (!name && !note) return failed(title, t('ai.errNothing'));
      const lines = [];
      if (name) lines.push(sessionKindLabel(kind));
      if (time) lines.push(t('ai.lnTime', { value: timeText(at) }));
      if (note) lines.push(t('ai.lnNote', { value: note }));
      return {
        title, lines, danger: false, error: null, deps: [],
        run: async () => { await logSession({ kind, title: name, practicedAt: at, note }); },
      };
    }

    case 'edit_practice':
    case 'delete_practice': {
      const editing = a.do === 'edit_practice';
      const found = findTq(ctx, a.technique ?? a.name);
      const day = parseDay(a.date);
      const dayText = 'at' in day ? dayLabel(day.at) : str(a.date) ?? '';
      const key = editing ? 'ai.stEditPractice' : 'ai.stDeletePractice';
      if ('error' in found) return failed(t(key, { name: str(a.technique) ?? '?', day: dayText }), found.error);
      const x = found.item;
      const title = t(key, { name: x.name, day: dayText });
      if ('error' in day) return failed(title, day.error);
      const entry = findEntry(w, x, day.at);
      if (!entry) return failed(title, t('ai.errNoEntry', { name: x.name, day: dayText }));
      if (!editing) {
        w.entries = w.entries.filter((e) => e !== entry);
        return {
          title, lines: [], danger: true, error: null, deps: [],
          run: async () => {
            if (!lib.practice.has(entry.id)) throw new Error(t('ai.errGone'));
            await deletePractice(entry.id);
          },
        };
      }
      const lines = [];
      let { reps, rating, note, practicedAt } = entry;
      if (has(a, 'reps')) {
        reps = count(a.reps) ?? null;
        lines.push(t('ai.lnReps', { value: reps == null ? '—' : String(reps) }));
      }
      if (has(a, 'rating')) {
        rating = clampRating(a.rating);
        lines.push(t('ai.lnRating', { value: rating == null ? '—' : String(rating) }));
      }
      if (has(a, 'note')) {
        note = (text(a.note) ?? '').slice(0, PRACTICE_NOTE_MAX);
        lines.push(t('ai.lnNote', { value: note || '—' }));
      }
      if (has(a, 'new_date')) {
        const moved = parseDay(a.new_date);
        if ('error' in moved) return failed(title, moved.error);
        practicedAt = moved.at;
        lines.push(t('ai.lnNewDate', { value: dayLabel(moved.at) }));
      }
      if (lines.length === 0) return failed(title, t('ai.errNothing'));
      return {
        title, lines, danger: false, error: null, deps: [],
        run: async () => {
          if (!lib.practice.has(entry.id)) throw new Error(t('ai.errGone'));
          await updatePractice(entry.id, { practicedAt, reps, rating, note });
        },
      };
    }

    case 'edit_profile': {
      const title = t('ai.stProfile');
      const p = { ...w.profile, martialArts: [...w.profile.martialArts] };
      const lines = [];
      const displayName = str(a.display_name ?? a.name);
      if (displayName !== undefined && displayName !== p.displayName) {
        p.displayName = displayName;
        lines.push(t('ai.lnDisplayName', { value: displayName || '—' }));
      }
      const username = str(a.username)?.replace(/^@/, '');
      if (username !== undefined && username !== p.username) {
        p.username = username;
        lines.push(t('ai.lnUsername', { value: username || '—' }));
      }
      const bio = text(a.bio);
      if (bio !== undefined && bio !== p.bio) {
        p.bio = bio;
        lines.push(t('ai.lnBio', { value: bio || '—' }));
      }
      const art = (v) => {
        if (!v || typeof v !== 'object') return null;
        const name = str(v.name);
        if (!name) return null;
        return { name, rank: str(v.rank) ?? '', yearsTraining: Math.min(80, count(v.years ?? v.yearsTraining) ?? 0) };
      };
      const describe = (m) => [m.name, m.rank, m.yearsTraining > 0 ? tn('ai.nYears', m.yearsTraining) : ''].filter(Boolean).join(' · ');
      if (Array.isArray(a.martial_arts)) {
        p.martialArts = a.martial_arts.map(art).filter((m) => m != null);
        lines.push(t('ai.lnMartialArts', { value: p.martialArts.map(describe).join('; ') || '—' }));
      }
      const added = art(a.add_martial_art);
      if (added) {
        p.martialArts = [...p.martialArts.filter((m) => norm(m.name) !== norm(added.name)), added];
        lines.push(t('ai.lnAddMartialArt', { value: describe(added) }));
      }
      if (lines.length === 0) return failed(title, t('ai.errNothing'));
      w.profile = p;
      return {
        title, lines, danger: false, error: null, deps: [],
        run: async () => setMeta('profile', { displayName: p.displayName, username: p.username, bio: p.bio, martialArts: p.martialArts }),
      };
    }

    case 'set_preference':
    case 'set_preferences': {
      const title = t('ai.stPrefs');
      const lines = [];
      const writes = [];
      const pick = (field, values, label, lineKey, write) => {
        if (!has(a, field)) return;
        const v = enumOf(values, a[field]);
        if (!v) {
          lines.push(t('ai.lnIgnored', { field, value: String(a[field]) }));
          return;
        }
        lines.push(t(lineKey, { value: label(v) }));
        writes.push(() => write(v));
      };
      pick('sort', ['NAME', 'MODIFIED', 'CREATED', 'PRACTICED'], (v) => t(`sort.${v}`), 'ai.lnSort', (v) => setPref('sortOption', v));
      pick('view', ['CARDS', 'LIST', 'COMPACT'], (v) => t(`view.${v}`), 'ai.lnView', (v) => setPref('viewMode', v));
      pick('layout', ['LIST', 'GRAPH'], (v) => (v === 'GRAPH' ? t('graph.graph') : t('graph.list')), 'ai.lnLayout', setLibraryLayout);
      pick('photo_quality', ['ORIGINAL', 'HIGH', 'BALANCED'], (v) => t(`quality.${v}`), 'ai.lnPhotoQuality', (v) => setPref('photoQuality', v));
      if (has(a, 'video_quality')) lines.push(t('ai.lnNoVideoQuality'));
      if (writes.length === 0) return failed(title, lines[0] ?? t('ai.errNothing'));
      return {
        title, lines, danger: false, error: null, deps: [],
        run: async () => { for (const write of writes) await write(); },
      };
    }

    case 'file_clips':
    case 'file_clip':
    case 'delete_clips':
    case 'delete_clip':
      return { ...failed(t('ai.stInbox'), t('ai.errInboxApp')), danger: a.do.startsWith('delete') };

    case 'move_media':
    case 'delete_media': {
      const moving = a.do === 'move_media';
      const found = findTq(ctx, a.technique ?? a.from);
      const fromName = found.item ? found.item.name : str(a.technique) ?? '?';
      const dest = moving ? findTechnique(w, a.to) : null;
      const toName = dest && dest.item ? dest.item.name : str(a.to) ?? '?';
      const picked = found.item ? pickMedia(ctx, found.item, a.media ?? a.video) : null;
      const n = picked && picked.item ? picked.item.length : 1;
      const title = moving
        ? tn('ai.stMoveMedia', n, { from: fromName, to: toName })
        : tn('ai.stDeleteMedia', n, { name: fromName });
      const fail = (error) => ({ ...failed(title, error), danger: !moving });
      if (found.error) return fail(found.error);
      const x = found.item;
      const locked = lockedError(w, x.name, x.groupId);
      if (locked) return fail(locked);
      if (dest && dest.error) return fail(dest.error);
      if (dest && w.isLockedTechnique(dest.item)) return fail(t('ai.errLockedTarget', { name: dest.item.name }));
      if (dest && dest.item.id === x.id) return fail(t('ai.errNothing'));
      if (!picked || picked.error) return fail(picked ? picked.error : t('ai.errMissing', { field: 'media' }));
      const ids = picked.item.map((p) => p.item.id);
      for (const id of ids) ctx.usedMedia.add(id);
      const toId = dest ? dest.item.id : null;
      return {
        title,
        lines: picked.item.map(mediaLabel),
        danger: !moving,
        error: null,
        deps: depsOf(ctx, toId),
        run: async (made) => {
          if (toId == null) {
            for (const id of ids) await deleteMedia(id);
            return;
          }
          const target = real(made, toId);
          let order = mediaOf(target).reduce((m, row) => Math.max(m, row.sortOrder ?? 0), 0);
          for (const id of ids) await saveMediaRow(id, { techniqueId: target, sortOrder: ++order });
        },
      };
    }

    case 'add_markers':
    case 'add_marker': {
      const pick = pickVideo(ctx, a, (name) => t('ai.stAddMarkers', { name }));
      if (pick.step) return pick.step;
      const { x, video } = pick;
      const title = t('ai.stAddMarkers', { name: x.name });
      const raw = Array.isArray(a.markers) ? a.markers : a.marker != null ? [a.marker] : [];
      const added = [];
      for (const r of raw) {
        const o = r && typeof r === 'object' ? r : { time: r };
        const timeMs = parseTime(o.time ?? o.at);
        if (timeMs == null) return failed(title, t('ai.errBadTime', { value: String(o.time ?? '') }));
        const length = video.item.durationMs;
        if (length > 0 && timeMs > length) return failed(title, t('ai.errPastEnd', { value: clock(timeMs), length: clock(length) }));
        added.push({ timeMs, note: text(o.note ?? o.label ?? o.text) ?? '' });
      }
      if (added.length === 0) return failed(title, t('ai.errMissing', { field: 'markers' }));
      const id = video.item.id;
      return {
        title,
        lines: [mediaLabel(video), ...added.map((m) => t('ai.lnMarker', { time: clock(m.timeMs), note: m.note }))],
        danger: false,
        error: null,
        deps: [],
        run: async () => {
          const current = lib.media.get(id);
          if (!current) throw new Error(t('ai.errGone'));
          await saveMediaRow(id, { markers: cleanMarkers([...cleanMarkers(current.markers), ...added.map((m) => ({ id: uuid(), ...m }))]) });
        },
      };
    }

    case 'remove_markers':
    case 'remove_marker': {
      const pick = pickVideo(ctx, a, (name) => t('ai.stRemoveMarkers', { name }));
      if (pick.step) return pick.step;
      const { x, video } = pick;
      const title = t('ai.stRemoveMarkers', { name: x.name });
      const given = refs(a.times ?? a.time);
      const times = given.map((v) => parseTime(v));
      if (times.some((v) => v == null)) return failed(title, t('ai.errBadTime', { value: given.join(', ') }));
      const seconds = new Set(times.map((v) => Math.round(v / 1000)));
      const gone = (video.item.markers || []).filter((m) => seconds.size === 0 || seconds.has(Math.round(m.timeMs / 1000)));
      if (gone.length === 0) return failed(title, t('ai.errNoMarkers'));
      const goneIds = new Set(gone.map((m) => m.id));
      const id = video.item.id;
      return {
        title,
        lines: [mediaLabel(video), ...gone.map((m) => t('ai.lnMarker', { time: clock(m.timeMs), note: m.note }))],
        danger: true,
        error: null,
        deps: [],
        run: async () => {
          const current = lib.media.get(id);
          if (!current) throw new Error(t('ai.errGone'));
          await saveMediaRow(id, { markers: cleanMarkers(current.markers).filter((m) => !goneIds.has(m.id)) });
        },
      };
    }

    default:
      return failed(t('ai.stUnknown', { name: a.do }), t('ai.errUnknown'));
  }
}

/** One Step per action, in order. `base` is not changed. */
/**
 * Where a new group or technique goes: the first of `keys` the AI wrote (a group, or null / "top
 * level" for the top level), else the group Ask AI was opened from (`ctx.home`, null = top level).
 */
function placeOf(ctx, a, keys) {
  for (const k of keys) if (a[k] !== undefined) return findDestination(ctx.world, a[k]);
  const home = ctx.home == null ? undefined : ctx.world.groups.find((g) => g.id === ctx.home);
  return { item: home ?? null };
}

/** `where` is where Ask AI was opened ({ groupId?, techniqueId?, mediaId?, place? }). */
export function planActions(actions, base, where = {}) {
  const media = where.mediaId ? [...base.media.values()].flat().find((m) => m.id === where.mediaId) : undefined;
  const ctx = {
    world: cloneWorld(base),
    base,
    here: (media && media.techniqueId) || where.techniqueId || null,
    mediaHere: media ? media.id : null,
    usedMedia: new Set(),
    createdBy: new Map(),
    index: 0,
    next: 1,
    home: homeGroupOf(base, where),
  };
  return actions.map((a, i) => {
    ctx.index = i;
    try {
      return planOne(a, ctx);
    } catch (e) {
      return failed(t('ai.stUnknown', { name: a.do }), (e && e.message) || String(e));
    }
  });
}

/** Can step `i` run, given which steps are ticked? Index of the step blocking it, or null. */
export function blockedBy(steps, i, selected) {
  for (const d of steps[i].deps) {
    if (!selected[d] || steps[d].error != null || blockedBy(steps, d, selected) != null) return d;
  }
  return null;
}

/** Runs the ticked steps in order. A step whose prerequisite failed is skipped. */
export async function applySteps(steps, selected) {
  const ids = new Map();
  const results = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const depFailed = step.deps.some((d) => results[d]?.status !== 'done');
    if (!selected[i] || step.error != null || depFailed) {
      results.push({ status: 'skipped' });
      continue;
    }
    try {
      await step.run(ids);
      results.push({ status: 'done' });
    } catch (e) {
      results.push({ status: 'failed', reason: (e && e.message) || String(e) });
    }
  }
  return results;
}
