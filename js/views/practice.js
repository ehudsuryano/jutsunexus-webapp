/**
 * The practice log on screen, as in the Android app: the Practice tab (streak, this week, a month
 * calendar and the entries), the technique's Practice section, the log dialog and the technique
 * picker. Data and date helpers are in practice.js.
 */
import { h, icon, iconButton, sheet, menu, fill, toast, confirmDialog } from '../dom.js';
import { t, tn, lang } from '../i18n.js';
import { lib, byName, ancestry } from '../library.js';
import { chrome, $main, nav } from '../ui.js';
import { followTyping } from './editors.js';
import {
  allEntries, entriesFor, practiceOf, entryName, logPractice, updatePractice, deletePractice,
  kindOf, sessionKindLabel, dayAtNow, dayKey, dayLabel, practicedWhen, formatTime, shiftDays, startOfDay, startOfWeek, currentStreak, parseCount,
} from '../practice.js';

// --- pieces ---------------------------------------------------------------------------------------

/** Five stars; with `onChange` they can be tapped (tapping the current rating clears it). */
export function ratingStars(value, onChange) {
  const box = h('div', { class: `stars${onChange ? ' editable' : ''}`, role: onChange ? 'radiogroup' : null, 'aria-label': t('practice.howDidItGo') });
  const draw = (v) => {
    fill(box, [1, 2, 3, 4, 5].map((n) => {
      const on = v != null && n <= v;
      if (!onChange) return h('span', { class: `star${on ? ' on' : ''}`, 'aria-hidden': 'true' }, icon(on ? 'star' : 'starOutline', 16));
      return h('button', {
        class: `star${on ? ' on' : ''}`, type: 'button', role: 'radio', 'aria-checked': String(v === n),
        'aria-label': tn('practice.ratingStars', n),
        onclick: () => { const next = v === n ? null : n; onChange(next); draw(next); },
      }, icon(on ? 'star' : 'starOutline', 30));
    }));
  };
  draw(value);
  if (!onChange && value != null) box.setAttribute('aria-label', tn('practice.ratingStars', value));
  return box;
}

/** One entry in a list: the technique (or the time), reps, stars and the note. */
export function entryRow(e, { showName = true, onClick } = {}) {
  const meta = [formatTime(e.practicedAt), e.reps != null ? tn('practice.repsCount', e.reps) : null].filter(Boolean).join(' • ');
  return h('button', { class: 'item entry', type: 'button', onclick: onClick },
    h('span', { class: 'item-body' },
      h('span', { class: 'item-title', dir: 'auto' }, showName ? entryName(e) : dayLabel(e.practicedAt)),
      h('span', { class: 'item-meta' }, meta),
      e.note ? h('span', { class: 'entry-note prose', dir: 'auto' }, e.note) : null),
    e.rating != null ? ratingStars(e.rating) : null);
}

const SESSION_ICONS = { TAUGHT: 'school', TRAINED: 'person', NOTE: 'editNote' };

/** A session or note in the Practice tab. Its text is the point, so more of it shows. */
function sessionRow(e) {
  const label = sessionKindLabel(e.kind);
  return h('button', { class: 'item entry session', type: 'button', onclick: () => nav(`/session/${encodeURIComponent(e.id)}`) },
    h('span', { class: 'session-icon' }, icon(SESSION_ICONS[e.kind], 20)),
    h('span', { class: 'item-body' },
      h('span', { class: 'item-title', dir: 'auto' }, entryName(e)),
      h('span', { class: 'item-meta' }, [e.techniqueName ? label : null, formatTime(e.practicedAt)].filter(Boolean).join(' • ')),
      e.note ? h('span', { class: 'entry-note prose', dir: 'auto' }, e.note) : null));
}

// --- log dialog -------------------------------------------------------------------------------------

/**
 * Log or edit an entry. `technique` for a new one (on `at`, now by default), `entry` to edit. Resolves true when something
 * was saved or deleted.
 */
export function openLogDialog({ technique = null, entry = null, at: startAt = Date.now(), showOpen = false } = {}) {
  return new Promise((resolve) => {
    const x = technique || (entry && entry.techniqueId ? lib.techniques.get(entry.techniqueId) : null);
    const name = entry ? entryName(entry) : x.name;
    let at = entry ? entry.practicedAt : startAt;
    let rating = entry ? entry.rating : null;
    let changed = false;
    let close;

    const dayText = h('b', { class: 'day-text' });
    const later = iconButton('next', t('practice.laterDay'), () => move(1));
    const move = (days) => {
      const next = shiftDays(at, days);
      if (startOfDay(next) > startOfDay(Date.now())) return;
      at = next;
      draw();
    };
    const draw = () => {
      dayText.textContent = dayLabel(at);
      later.disabled = startOfDay(shiftDays(at, 1)) > startOfDay(Date.now());
    };
    draw();

    const reps = followTyping(h('input', {
      class: 'field', type: 'text', inputmode: 'numeric', pattern: '[0-9]*', autocomplete: 'off',
      placeholder: t('practice.optional'), value: entry && entry.reps != null ? String(entry.reps) : '', 'aria-label': t('practice.reps'),
    }));
    const note = followTyping(h('textarea', { class: 'field', rows: 3, maxlength: 2000, placeholder: t('practice.notePlaceholder'), 'aria-label': t('practice.note') }));
    note.value = entry ? entry.note || '' : '';

    const save = async () => {
      const draft = { practicedAt: at, reps: parseCount(reps.value), rating, note: note.value };
      if (entry) {
        await updatePractice(entry.id, draft);
        toast(t('practice.entryUpdated'));
      } else {
        await logPractice(x, draft);
        toast(t('practice.logged'));
      }
      changed = true;
      close();
    };
    const remove = async () => {
      close();
      const ok = await confirmDialog({ title: t('practice.deleteEntryTitle'), body: t('practice.deleteEntryMessage'), ok: t('common.delete'), cancel: t('common.cancel'), danger: true });
      if (!ok) { resolve(false); return; }
      await deletePractice(entry.id);
      toast(t('practice.entryDeleted'));
      resolve(true);
    };

    let deleting = false;
    close = sheet(h('form', { class: 'dialog log-dialog', onsubmit: (e) => { e.preventDefault(); save(); } },
      h('h2', {}, entry ? t('practice.editEntry') : t('practice.logPractice')),
      h('div', { class: 'log-technique' },
        h('span', { class: 'item-title', dir: 'auto' }, name),
        showOpen && x ? iconButton('openNew', t('practice.openTechnique'), () => { close(); nav(`/t/${x.id}`); }) : null),
      h('div', { class: 'day-row' }, iconButton('prev', t('practice.earlierDay'), () => move(-1)), dayText, later),
      h('label', { class: 'form-field' }, h('span', { class: 'form-label' }, t('practice.reps')), reps),
      h('div', { class: 'form-field' }, h('span', { class: 'form-label' }, t('practice.howDidItGo')), ratingStars(rating, (v) => { rating = v; })),
      h('label', { class: 'form-field' }, h('span', { class: 'form-label' }, t('practice.note')), note),
      h('div', { class: 'dialog-actions' },
        entry ? h('button', { class: 'text-btn danger-text', type: 'button', onclick: () => { deleting = true; remove(); } }, t('common.delete')) : null,
        h('span', { class: 'spacer' }),
        h('button', { class: 'btn tonal', type: 'button', onclick: () => close() }, t('common.cancel')),
        h('button', { class: 'btn', type: 'submit' }, t('common.save')))),
    { onClose: () => { if (!deleting) resolve(changed); } });
  });
}

// --- technique picker -------------------------------------------------------------------------------

function pathOf(x) {
  return ancestry(x.groupId).map((g) => g.name).join(' › ');
}

/** Resolves the picked technique, or null. */
export function pickTechnique() {
  return new Promise((resolve) => {
    let picked = null;
    const all = [...lib.techniques.values()].sort(byName);
    const results = h('div', { class: 'list picker-list' });
    const input = followTyping(h('input', { type: 'search', class: 'field', placeholder: t('practice.searchTechniques'), autocomplete: 'off', 'aria-label': t('practice.searchTechniques') }));
    let close;
    const run = () => {
      const q = input.value.trim().toLocaleLowerCase();
      const list = q ? all.filter((x) => x.name.toLocaleLowerCase().includes(q) || pathOf(x).toLocaleLowerCase().includes(q)) : all;
      if (!list.length) { fill(results, h('p', { class: 'empty small' }, all.length ? t('practice.noTechniquesFound') : t('practice.noTechniquesYet'))); return; }
      fill(results, list.slice(0, 200).map((x) => h('button', { class: 'item', type: 'button', onclick: () => { picked = x; close(); } },
        h('span', { class: 'item-body' },
          h('span', { class: 'item-title', dir: 'auto' }, x.name),
          pathOf(x) ? h('span', { class: 'item-meta', dir: 'auto' }, pathOf(x)) : null))));
    };
    input.addEventListener('input', run);
    close = sheet(h('div', { class: 'dialog picker' },
      h('h2', {}, t('practice.chooseTechnique')),
      h('div', { class: 'search-box' }, icon('search', 20), input),
      results,
      h('div', { class: 'dialog-actions' }, h('button', { class: 'btn tonal', type: 'button', onclick: () => close() }, t('common.cancel')))),
    { onClose: () => resolve(picked) });
    run();
    if (all.length > 8) setTimeout(() => input.focus(), 50);
  });
}

async function logForPickedTechnique(rerender, at) {
  const x = await pickTechnique();
  if (!x) return;
  if (await openLogDialog({ technique: x, at }) && rerender) rerender();
}

// --- the technique's Practice section ---------------------------------------------------------------

export function practiceSection(x, rerender) {
  const entries = entriesFor(x.id);
  const { count, last } = practiceOf(x.id);
  return h('section', { class: 'section practice-section' },
    h('div', { class: 'section-head' },
      h('div', {},
        h('h2', {}, t('practice.tabPractice')),
        h('p', { class: 'small muted' }, count === 0 ? t('practice.neverPracticed')
          : `${tn('practice.timesPracticed', count)} • ${t('practice.lastPracticed', { when: practicedWhen(last) })}`)),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn', type: 'button', onclick: async () => { if (await openLogDialog({ technique: x })) rerender(); } }, icon('add', 18), t('practice.logPractice'))),
    entries.length
      ? h('div', { class: 'list' }, entries.slice(0, 50).map((e) => entryRow(e, { showName: false, onClick: async () => { if (await openLogDialog({ entry: e })) rerender(); } })))
      : h('p', { class: 'small muted' }, t('practice.techniqueEmptyCaption')));
}

// --- the Practice tab -------------------------------------------------------------------------------

let month = null; // first day of the month shown, local time
let selectedDay = null; // dayKey of the day tapped in the calendar: the list shows it, and new entries go on it

function monthStart(ms) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
}

function addMonths(ms, n) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth() + n, 1).getTime();
}

const monthTitle = new Intl.DateTimeFormat(lang, { month: 'long', year: 'numeric' });
const weekdayShort = new Intl.DateTimeFormat(lang, { weekday: 'narrow' });

function stat(iconName, value, label) {
  return h('div', { class: 'stat' }, icon(iconName, 22), h('b', {}, String(value)), h('small', {}, label));
}

export function renderPractice() {
  const rerender = () => renderPractice();
  const entryDay = selectedDay ? dayAtNow(selectedDay) : Date.now();
  const add = () => menu(selectedDay ? t('practice.addToDay', { day: dayLabel(entryDay) }) : t('practice.addEntry'), [
    { label: t('practice.sessionOrNote'), icon: 'editNote', onSelect: () => nav(`/session/new${selectedDay ? `/${selectedDay}` : ''}`) },
    { label: t('practice.techniqueFromLibrary'), icon: 'event', onSelect: () => logForPickedTechnique(rerender, selectedDay ? entryDay : undefined) },
  ]);
  chrome({ title: t('practice.tabPractice'), tab: 'practice', actions: [iconButton('sparkle', t('ai.title'), () => nav('/ai/practice'))] });
  const entries = allEntries();
  const now = Date.now();
  if (month == null) month = monthStart(now);

  const days = new Set(entries.map((e) => dayKey(e.practicedAt)));
  const weekStart = startOfWeek(now);
  // A note on its own (a rest day, an injury) isn't training, so it doesn't count toward these.
  const trained = entries.filter((e) => kindOf(e) !== 'NOTE');
  const thisWeek = new Set(trained.filter((e) => e.practicedAt >= weekStart).map((e) => dayKey(e.practicedAt))).size;
  const stats = h('div', { class: 'stats' },
    stat('fire', currentStreak(trained, now), t('practice.dayStreak')),
    stat('event', thisWeek, t('practice.daysThisWeek')),
    stat('checkCircle', entries.length, t('practice.totalEntries')));

  const isThisMonth = month === monthStart(now);
  const nav_ = h('div', { class: 'month-nav' },
    iconButton('prev', t('practice.previousMonth'), () => { month = addMonths(month, -1); selectedDay = null; rerender(); }),
    h('b', {}, monthTitle.format(month)),
    iconButton('next', t('practice.nextMonth'), () => { month = addMonths(month, 1); selectedDay = null; rerender(); }));
  nav_.lastChild.disabled = isThisMonth;

  // Month grid: weeks start on Sunday, as startOfWeek does.
  const first = new Date(month);
  const cells = [];
  for (let i = 0; i < 7; i++) cells.push(h('span', { class: 'cal-head', 'aria-hidden': 'true' }, weekdayShort.format(new Date(2026, 0, 4 + i)) /* 4 Jan 2026 was a Sunday */));
  for (let i = 0; i < first.getDay(); i++) cells.push(h('span', { class: 'cal-day blank' }));
  const daysInMonth = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  const todayKey = dayKey(now);
  for (let d = 1; d <= daysInMonth; d++) {
    const ms = new Date(first.getFullYear(), first.getMonth(), d).getTime();
    const key = dayKey(ms);
    const selected = key === selectedDay;
    cells.push(h('button', {
      class: `cal-day${days.has(key) ? ' on' : ''}${key === todayKey ? ' today' : ''}${selected ? ' selected' : ''}`,
      type: 'button', disabled: key > todayKey, 'aria-pressed': String(selected), 'aria-label': dayLabel(ms),
      onclick: () => { selectedDay = selected ? null : key; rerender(); },
    }, String(d)));
  }
  const calendar = h('div', { class: 'card calendar' }, nav_, h('div', { class: 'cal-grid' }, cells));

  const inMonth = entries.filter((e) => e.practicedAt >= month && e.practicedAt < addMonths(month, 1)
    && (!selectedDay || dayKey(e.practicedAt) === selectedDay));
  let body;
  if (!entries.length && !selectedDay) {
    body = h('div', { class: 'empty' },
      h('h2', {}, t('practice.emptyTitle')),
      h('p', { class: 'muted' }, t('practice.emptyCaption')));
  } else if (!inMonth.length) {
    body = h('p', { class: 'empty small' }, selectedDay ? t('practice.nothingThisDay', { day: dayLabel(entryDay) }) : t('practice.nothingThisMonth'));
  } else {
    const byDay = new Map();
    for (const e of inMonth) {
      const key = dayKey(e.practicedAt);
      if (!byDay.has(key)) byDay.set(key, []);
      byDay.get(key).push(e);
    }
    body = [...byDay.entries()].map(([key, list]) => h('section', { class: 'section day-section', id: `day-${key}` },
      h('h2', {}, dayLabel(list[0].practicedAt)),
      h('div', { class: 'list' }, list.map((e) => (kindOf(e) !== 'TECHNIQUE' ? sessionRow(e) : entryRow(e, { onClick: async () => { if (await openLogDialog({ entry: e, showOpen: true })) rerender(); } }))))));
  }

  fill($main(), stats, calendar, body,
    selectedDay ? h('button', { class: 'btn tonal wide', type: 'button', onclick: add }, icon('add', 18), t('practice.addToDay', { day: dayLabel(entryDay) })) : null,
    h('button', { class: 'btn fab', type: 'button', 'aria-label': t('practice.addEntry'), title: t('practice.addEntry'), onclick: add }, icon('add', 26)));
}
