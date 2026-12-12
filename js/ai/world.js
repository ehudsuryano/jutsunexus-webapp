/**
 * The library as the AI's actions see it: a copy, changed in memory while a block is planned so
 * that later actions can name what earlier ones create, rename or move. Ids of things created in
 * the plan start with NEW_ID_PREFIX until the plan is applied. (The Android app's src/ai/world.ts.)
 */
import { lib, mediaOf } from '../library.js';
import { cleanMarkers } from '../markers.js';
import { getMeta } from '../db.js';
import { lockedGroupIds } from '../subscriptions.js';
import { getPref } from '../prefs.js';
import { libraryLayout } from '../graph/view.js';

export const NEW_ID_PREFIX = 'new:';

const EMPTY_PROFILE = { displayName: '', username: '', bio: '', martialArts: [] };

export function makeWorld(data) {
  const world = {
    ...data,
    groupById: (id) => world.groups.find((g) => g.id === id),
    techniqueById: (id) => world.techniques.find((x) => x.id === id),
    isLockedGroup: (id) => id != null && world.locks.has(id),
    isLockedTechnique: (x) => world.isLockedGroup(x.groupId),
    practiceOf: (techniqueId) => {
      let count = 0;
      let last = 0;
      for (const e of world.entries) {
        if (e.techniqueId !== techniqueId) continue;
        count++;
        last = Math.max(last, e.practicedAt);
      }
      return { count, last };
    },
  };
  return world;
}

const clean = (v) => (Array.isArray(v) ? [...v] : []);

/** Everything the planner and the summary need, read now. */
export async function loadWorld() {
  let profile = EMPTY_PROFILE;
  try {
    const p = await getMeta('profile', null);
    if (p && typeof p === 'object') profile = { ...EMPTY_PROFILE, ...p, martialArts: clean(p.martialArts) };
  } catch { /* no profile yet */ }
  return makeWorld({
    groups: [...lib.groups.values()].map((g) => ({ ...g, parentId: g.parentId != null && lib.groups.has(g.parentId) ? g.parentId : null })),
    techniques: [...lib.techniques.values()].map((x) => ({ ...x, groupId: x.groupId != null && lib.groups.has(x.groupId) ? x.groupId : null })),
    entries: [...lib.practice.values()].sort((a, b) => b.practicedAt - a.practicedAt),
    locks: lockedGroupIds(),
    profile,
    prefs: { sortOption: getPref('sortOption'), viewMode: getPref('viewMode'), photoQuality: getPref('photoQuality'), libraryLayout: libraryLayout() },
    // Each technique's media in its order. The web app has no capture inbox (the Android widget).
    media: new Map([...lib.techniques.keys()].map((id) => [id, mediaOf(id).map((m) => ({ ...m, markers: cleanMarkers(m.markers) }))]).filter(([, list]) => list.length > 0)),
    inbox: [],
  });
}

/** A deep-enough copy for planning: the arrays and the items in them are new objects. */
export function cloneWorld(w) {
  return makeWorld({
    groups: w.groups.map((g) => ({ ...g, tags: clean(g.tags), links: clean(g.links) })),
    techniques: w.techniques.map((x) => ({
      ...x, steps: clean(x.steps), tags: clean(x.tags), links: clean(x.links), relatedIds: clean(x.relatedIds), leadsToIds: clean(x.leadsToIds),
    })),
    entries: [...w.entries],
    locks: new Set(w.locks),
    profile: { ...w.profile, martialArts: clean(w.profile.martialArts) },
    prefs: { ...w.prefs },
    media: new Map([...(w.media || new Map())].map(([id, list]) => [id, list.map((m) => ({ ...m, markers: [...(m.markers || [])] }))])),
    inbox: [...(w.inbox || [])],
  });
}

/** "BJJ › Guard". */
export function groupPathOf(world, groupId) {
  const names = [];
  let id = groupId;
  for (let guard = 0; id != null && guard < 50; guard++) {
    const g = world.groupById(id);
    if (!g) break;
    names.unshift(g.name);
    id = g.parentId;
  }
  return names.join(' › ');
}

/** "BJJ › Guard › Scissor Sweep", or just the name at the top level. */
export function techniquePathOf(world, x) {
  const group = groupPathOf(world, x.groupId);
  return group ? `${group} › ${x.name}` : x.name;
}

/** "0:42", "12:05" or "1:02:03". */
export function clock(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}
