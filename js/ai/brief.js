/**
 * What the AI is told. The INSTRUCTIONS teach it the action block (reply.js reads it back, plan.js
 * turns it into reviewed changes); the LIBRARY SUMMARY tells it what is in this library. Both are
 * plain text the user sends themselves: this app never sends anything.
 *
 * The same protocol as the Android app (src/ai/brief.ts), so instructions saved in a Claude
 * Project or a custom GPT work with both. The web app has no video quality setting, so that
 * preference is left out. Keep this list in step with the actions plan.js understands.
 */
import { lang } from '../i18n.js';
import { dayKey, kindOf, timeText } from '../practice.js';
import { clock, groupPathOf, techniquePathOf } from './world.js';

const ACTIONS = `Actions (fields with ? are optional; leave out anything that isn't changing):
- create_group: name, parent? (the group it goes inside; leave it out to put it where I'm looking, null for the top level of the library), description?, tags?, notes?
- edit_group: group, then any of: name, description, tags (replaces all), add_tags, remove_tags, notes (replaces), add_note (appends)
- move_group: group, to (a group, or null for the top level)
- delete_group: group (deletes everything inside it too)
- create_technique: name, group? (the group it goes inside; leave it out to put it where I'm looking, null for the top level of the library), description, steps (a list, no numbers), difficulty (BEGINNER, INTERMEDIATE, ADVANCED or EXPERT), type (OFFENSE, DEFENSE, COUNTER or TRANSITION), position, tags, notes, links? ([{"title": "...", "url": "..."}]), favorite? (true/false)
- edit_technique: technique, then any of: name, description, steps (replaces all), add_steps (appends), difficulty, type, position, tags (replaces all), add_tags, remove_tags, notes (replaces), add_note (appends), add_links, remove_links (titles or urls)
- move_technique: technique, to (a group, or null for the top level)
- delete_technique: technique
- favorite: technique, on (true/false)
- connect: from, to, kind ("leads_to": from leads to to, drawn as an arrow on the technique map; or "related")
- disconnect: from, to, kind
- log_practice: technique, date (YYYY-MM-DD, "today" or "yesterday"), reps?, rating? (1-5), note?
- edit_practice: technique, date (finds that day's entry), then any of: reps, rating, note, new_date
- delete_practice: technique, date
- log_session: kind ("taught", "trained" or "note"), title? (such as the class: "Teenagers"), date, time? ("18:30"), note (what was done, in full). For a whole session or a remark about a day; it needs no technique from my library, so never create techniques for it. Two classes on one day are two log_session actions. Changing or deleting a session is done in the app.
- file_clips: clips (ids from my capture inbox, or "all"), technique (where they go; it can be one you create earlier in the block). Moves the videos out of the inbox onto the technique.
- delete_clips: clips (inbox ids, or "all")
- move_media: technique, media (numbers from that technique's media list, or "all"), to (another technique; it can be one created earlier in the block)
- delete_media: technique, media (numbers, or "all")
- add_markers: technique, media (the number of one video), markers ([{"time": "1:25", "note": "..."}]: points in the video, each with a short note)
- remove_markers: technique, media (one video's number), times? (["1:25"]; leave out to remove all of that video's markers)
- edit_profile: any of: display_name, username, bio, martial_arts (replaces the list: [{"name": "...", "rank": "...", "years": 0}]), add_martial_art ({"name": "...", "rank": "...", "years": 0})
- set_preference: any of: sort (name, modified, created or practiced), view (cards, list or compact), layout (list or graph), photo_quality (original, high or balanced)`;

export function buildInstructions() {
  const language = lang === 'he' ? 'Hebrew' : 'English';
  return `You are helping me with JutsuNexus, the app where I keep my martial arts techniques (organised in groups) and log my practice. You can't reach the app yourself. When I ask you to change something in it, end your reply with ONE JSON code block like this, and I'll bring your reply back to the app, which shows me each change and applies the ones I approve:

\`\`\`json
{"jutsunexus": 2, "actions": [
  {"do": "log_practice", "technique": "Kimura", "date": "today", "reps": 10},
  …one object per change…
]}
\`\`\`

${ACTIONS}

Rules:
- Put new groups and techniques exactly where I ask. If I don't say where, put them where I'm looking (it's said right before my request). Never pick a different group yourself because it seems to fit.
- Name new things what I asked for (in ${language}). Don't rename them or choose a different name.
- Use the exact names from my library summary. When a name appears more than once, use its path, e.g. "BJJ › Guard › Scissor Sweep". You can refer to things created earlier in the same block.
- One block can hold many actions; they run in order.
- Only include changes I asked for or agreed to. Ask me before deleting anything.
- Items marked "syllabus, read-only" come from a subscription: you can only favorite them, log practice for them, or connect other techniques to them. Their media can't be changed either.
- You can't watch the videos: go by what I tell you about them. Inbox clips are numbered as my inbox shows them (1 = newest); always refer to a clip by its id. A technique's media are numbered in its own list. Numbers always mean the lists as sent here, even after earlier actions in the block.
- Don't make up web links: only add links I give you or that you're sure exist.
- Write names, descriptions, steps and notes in ${language}. Keep the JSON keys and the capitalised values exactly as shown.
- If I only ask a question or want advice, just answer, with no block.
- Recording or adding new photos and videos (other than filing inbox clips), sharing, backups and syllabus subscriptions can't be done from here: tell me to do those in the app.
- After a block, add one short line reminding me to copy your whole reply back to JutsuNexus.`;
}

// --- Library summary -------------------------------------------------------------------------

/** Past this the summary drops descriptions, steps and notes and lists the essentials only. */
const FULL_SUMMARY_LIMIT = 40_000;
const PRACTICE_DAYS = 60;
const PRACTICE_LINES = 80;

const lower = (s) => String(s || '').toLowerCase();
const list = (v) => (Array.isArray(v) ? v : []);

function oneLine(text, max = 300) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function prefsLine(p) {
  return `sort=${lower(p.sortOption)}, view=${lower(p.viewMode)}, layout=${lower(p.libraryLayout)}, photo_quality=${lower(p.photoQuality)}`;
}

function techniqueLines(world, x, full) {
  const byId = new Map(world.techniques.map((o) => [o.id, o]));
  const names = (ids) => list(ids).map((id) => byId.get(id)?.name).filter((n) => n != null);
  const facts = [];
  if (x.classification && x.classification !== 'UNSPECIFIED') facts.push(lower(x.classification));
  if (x.difficulty && x.difficulty !== 'UNSPECIFIED') facts.push(lower(x.difficulty));
  if (String(x.position || '').trim()) facts.push(`position: ${x.position.trim()}`);
  if (list(x.tags).length > 0) facts.push(`tags: ${x.tags.join(', ')}`);
  const leads = names(x.leadsToIds);
  if (leads.length > 0) facts.push(`leads to: ${leads.join(', ')}`);
  const related = names(x.relatedIds);
  if (related.length > 0) facts.push(`related: ${related.join(', ')}`);
  if (x.isFavorite) facts.push('favorite');
  if (world.isLockedTechnique(x)) facts.push('syllabus, read-only');
  const practice = world.practiceOf(x.id);
  if (practice.count > 0) facts.push(`practiced ${practice.count}x, last ${dayKey(practice.last)}`);
  if (!full && list(x.steps).length > 0) facts.push(`${x.steps.length} steps`);
  const media = (world.media && world.media.get(x.id)) || [];

  const lines = [`- ${techniquePathOf(world, x)}${facts.length > 0 ? ` | ${facts.join(' | ')}` : ''}`];
  if (full) {
    if (String(x.description || '').trim()) lines.push(`    description: ${oneLine(x.description)}`);
    list(x.steps).forEach((s, i) => lines.push(`    ${i + 1}. ${oneLine(s, 200)}`));
    if (String(x.notes || '').trim()) lines.push(`    notes: ${oneLine(x.notes)}`);
    if (list(x.links).length > 0) {
      lines.push(`    links: ${x.links.map((l) => (l.title ? `${l.title} (${l.url})` : l.url)).join(', ')}`);
    }
  }
  if (media.length > 0) lines.push(`    media: ${media.map((m, i) => `${i + 1}. ${mediaLine(m)}`).join('; ')}`);
  return lines;
}

/** "video 0:42 (markers: 0:15 "grip break")", "photo", "document "notes.pdf"". */
export function mediaLine(m) {
  if (m.type === 'IMAGE') return 'photo';
  if (m.type !== 'VIDEO') return `document "${m.fileName}"`;
  const length = m.durationMs > 0 ? ` ${clock(m.durationMs)}` : '';
  const markers = (m.markers || []).length > 0
    ? ` (markers: ${m.markers.map((k) => `${clock(k.timeMs)}${k.note ? ` "${oneLine(k.note, 60)}"` : ''}`).join(', ')})`
    : '';
  return `video${length}${markers}`;
}

function groupLine(world, g) {
  const facts = [];
  if (world.isLockedGroup(g.id)) facts.push('syllabus, read-only');
  if (list(g.tags).length > 0) facts.push(`tags: ${g.tags.join(', ')}`);
  if (String(g.description || '').trim()) facts.push(`description: ${oneLine(g.description, 150)}`);
  return `- ${groupPathOf(world, g.id)}${facts.length > 0 ? ` | ${facts.join(' | ')}` : ''}`;
}

function buildSummary(world, full) {
  const now = Date.now();
  const out = [`MY JUTSUNEXUS LIBRARY (as of ${dayKey(now)})`];

  const p = world.profile;
  const who = [p.displayName, p.username ? `@${p.username}` : ''].filter(Boolean).join(' ');
  const arts = list(p.martialArts)
    .map((a) => [a.name, a.rank, a.yearsTraining > 0 ? `${a.yearsTraining} years` : ''].filter(Boolean).join(', '))
    .join('; ');
  out.push(`Profile: ${who || '(no name)'}${arts ? ` | martial arts: ${arts}` : ''}${p.bio ? ` | bio: ${oneLine(p.bio, 200)}` : ''}`);
  out.push(`Settings: ${prefsLine(world.prefs)}`);

  const groups = [...world.groups].sort((a, b) => groupPathOf(world, a.id).localeCompare(groupPathOf(world, b.id)));
  out.push('', `Groups (${groups.length}):`);
  if (groups.length === 0) out.push('- (none)');
  for (const g of groups) out.push(groupLine(world, g));

  const techniques = [...world.techniques].sort((a, b) => techniquePathOf(world, a).localeCompare(techniquePathOf(world, b)));
  out.push('', `Techniques (${techniques.length}; a path's last part is the technique, the rest its group):`);
  if (techniques.length === 0) out.push('- (none)');
  for (const x of techniques) out.push(...techniqueLines(world, x, full));

  const since = now - PRACTICE_DAYS * 86_400_000;
  const recent = world.entries.filter((e) => e.practicedAt >= since).slice(0, PRACTICE_LINES);
  out.push('', `Practice log, last ${PRACTICE_DAYS} days (${recent.length} entries shown):`);
  if (recent.length === 0) out.push('- (none)');
  for (const e of recent) {
    const kind = kindOf(e);
    if (kind !== 'TECHNIQUE') {
      out.push(`- ${dayKey(e.practicedAt)} ${timeText(e.practicedAt)} [${kind === 'NOTE' ? 'note' : `session ${kind.toLowerCase()}`}] ${e.techniqueName}: "${oneLine(e.note, 300)}"`);
      continue;
    }
    const name = (e.techniqueId && world.techniqueById(e.techniqueId)?.name) || e.techniqueName;
    const bits = [e.reps != null ? `${e.reps} reps` : '', e.rating != null ? `rating ${e.rating}` : '', e.note ? `"${oneLine(e.note, 120)}"` : '']
      .filter(Boolean)
      .join(', ');
    out.push(`- ${dayKey(e.practicedAt)} ${name}${bits ? `: ${bits}` : ''}`);
  }
  return out.join('\n');
}

/** Everything the AI needs to know about this library, as compact as the library allows. */
export function buildLibrarySummary(world) {
  const full = buildSummary(world, true);
  return full.length <= FULL_SUMMARY_LIMIT ? full : buildSummary(world, false);
}

const TOP_LEVEL_DEFAULT = 'New groups and techniques go at the top level of my library (leave out "parent" / "group") unless I say otherwise.';

/**
 * Where Ask AI was opened: { groupId?, techniqueId?, mediaId?, place?: 'practice' | 'profile' }.
 * Says what "here", "this technique" and "this video" mean, and where new things go.
 */
export function whereLine(world, where = {}) {
  const lines = [];
  const media = where.mediaId ? [...world.media.values()].flat().find((m) => m.id === where.mediaId) : undefined;
  const technique = world.techniqueById((media && media.techniqueId) || where.techniqueId || '');
  if (media && technique) {
    const n = (world.media.get(technique.id) || []).findIndex((m) => m.id === media.id) + 1;
    lines.push(`I'm watching media ${n} (${mediaLine(media)}) of the technique "${techniquePathOf(world, technique)}". "This video" means it: technique "${techniquePathOf(world, technique)}", media ${n}.`);
  } else if (technique) {
    lines.push(`I'm looking at the technique "${techniquePathOf(world, technique)}". "This technique" or "it" means it.`);
  } else if (where.place === 'practice') {
    lines.push(`I'm looking at my practice log.`);
  } else if (where.place === 'profile') {
    lines.push(`I'm looking at my profile.`);
  }
  const groupId = where.groupId || (technique && !media ? technique.groupId : null);
  if (where.groupId && world.groupById(where.groupId)) {
    lines.push(`I'm looking at the group "${groupPathOf(world, where.groupId)}"; new things go there unless I say otherwise (leave out "parent" / "group" for here; use null for the top level).`);
  } else if (groupId && world.groupById(groupId)) {
    lines.push(`New things go in its group "${groupPathOf(world, groupId)}" unless I say otherwise (leave out "parent" / "group" for there; use null for the top level).`);
  } else if (lines.length === 0) {
    lines.push(`I'm at the top level of my library, not inside any group. ${TOP_LEVEL_DEFAULT}`);
  } else {
    lines.push(TOP_LEVEL_DEFAULT);
  }
  return lines.join(' ');
}

/** The group new things go into when the AI gives them no place (null = the top level). */
export function homeGroupOf(world, where = {}) {
  if (where.groupId) return where.groupId;
  if (where.mediaId) return null;
  const x = world.techniqueById(where.techniqueId || '');
  return x ? x.groupId : null;
}

/** One message with everything: instructions, the library and the request. */
export function buildRequestMessage(world, request, where = {}) {
  const parts = [buildInstructions(), buildLibrarySummary(world), `Today is ${dayKey(Date.now())}.`, whereLine(world, where)];
  parts.push(`My request: ${String(request || '').trim()}`);
  return parts.join('\n\n');
}
