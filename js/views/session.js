/**
 * The session editor, as in the Android app (1.14.0): a session taught or trained, or a note about
 * a day, written freely, with nothing needed from the library. A day can hold any number of them.
 * A full screen rather than a sheet, because these texts get long and a stray tap beside a sheet
 * would lose one; leaving with unsaved text asks first (setLeaveGuard).
 */
import { h, iconButton, fill, toast, confirmDialog } from '../dom.js';
import { t } from '../i18n.js';
import { lib } from '../library.js';
import { chrome, $main, nav, goBack, setLeaveGuard } from '../ui.js';
import { field, textInput, textArea, floatingSave } from './editors.js';
import {
  allEntries, atTime, dayAtNow, dayLabel, daysAgo, deletePractice, kindOf, logSession, recentSessionTitles,
  sessionKindLabel, shiftDays, timeText, updateSession, SESSION_KINDS, SESSION_NOTE_MAX, SESSION_TITLE_MAX,
} from '../practice.js';

/** `id` to edit an entry; `day` ("2026-12-29") is the day a new one starts on, today when absent. */
export function renderSession({ id = null, day: startDay = null } = {}) {
  const entry = id ? lib.practice.get(id) : null;
  if (id && (!entry || kindOf(entry) === 'TECHNIQUE')) { nav('/practice', { replace: true }); return; }

  // Start on what was logged last: an instructor mostly logs classes.
  const last = entry || allEntries().find((e) => kindOf(e) !== 'TECHNIQUE');
  let kind = last ? kindOf(last) : 'TAUGHT';
  let day = entry ? entry.practicedAt : dayAtNow(startDay);
  let timePicked = false; // A time the user picked is theirs: picking a title must not replace it.
  let saving = false;

  const time = h('input', { class: 'field session-time', type: 'time', required: true, 'aria-label': t('practice.time') });
  time.value = timeText(entry ? entry.practicedAt : Date.now());
  const title = textInput(entry ? entry.techniqueName : '', { maxlength: SESSION_TITLE_MAX, enterkeyhint: 'next' });
  const note = textArea(entry ? entry.note : '', 7, { maxlength: SESSION_NOTE_MAX });

  const practicedAt = () => atTime(day, time.value);
  const hasText = () => Boolean(title.value.trim() || note.value.trim());
  const canSave = () => hasText() && practicedAt() != null && !saving;
  const isDirty = () => {
    if (!entry) return hasText();
    const at = practicedAt();
    return kind !== kindOf(entry) || title.value !== entry.techniqueName || note.value !== entry.note
      // Compared as shown, to the minute: the time field drops the seconds.
      || at == null || Math.floor(at / 60000) !== Math.floor(entry.practicedAt / 60000);
  };

  const leave = () => { setLeaveGuard(null); goBack('/practice'); };

  const save = async (another) => {
    if (!canSave()) return;
    const at = practicedAt();
    const draft = { kind, title: title.value, practicedAt: at, note: note.value };
    saving = true;
    sync();
    try {
      if (entry) await updateSession(entry.id, draft);
      else await logSession(draft);
    } catch {
      saving = false;
      sync();
      toast(t('practice.sessionNotSaved'), 5000);
      return;
    }
    saving = false;
    if (!another) {
      toast(t(entry ? 'practice.entryUpdated' : 'editor.saved'));
      leave();
      return;
    }
    // The next class of the same day: same day and type, an hour later until a title is picked.
    for (const el of [title, note]) { el.value = ''; el.dispatchEvent(new Event('input')); }
    timePicked = false;
    const next = at + 3600000;
    if (daysAgo(next) === daysAgo(at) && timeText(next) > timeText(at)) time.value = timeText(next);
    sync();
    window.scrollTo({ top: 0, behavior: 'smooth' });
    toast(t('practice.sessionSavedNext'));
  };

  const remove = async () => {
    const ok = await confirmDialog({ title: t('practice.deleteEntryTitle'), body: t('practice.deleteEntryMessage'), ok: t('common.delete'), cancel: t('common.cancel'), danger: true });
    if (!ok) return;
    await deletePractice(entry.id);
    toast(t('practice.entryDeleted'));
    leave();
  };

  chrome({
    title: entry ? t('practice.editSession') : t('practice.newSession'),
    back: '/practice',
    tab: 'practice',
    actions: entry ? [iconButton('trash', t('common.delete'), remove)] : [],
  });

  const kinds = h('div', { class: 'choices', role: 'radiogroup' });
  const titles = h('div', { class: 'choices' });
  const titleLabel = h('span', { class: 'form-label' });
  const noteLabel = h('span', { class: 'form-label' });
  const dayText = h('b', { class: 'day-text' });
  const move = (days) => { day = shiftDays(day, days); sync(); };
  const later = iconButton('next', t('practice.laterDay'), () => move(1));
  const anotherBtn = entry ? null : h('button', { class: 'btn tonal float-another', type: 'button', onclick: () => save(true) }, t('practice.saveAndAddAnother'));
  const floating = floatingSave({ label: t('common.save'), canSave, second: anotherBtn });

  const sync = () => {
    fill(kinds, SESSION_KINDS.map((k) => h('button', {
      class: `choice${k === kind ? ' on' : ''}`, type: 'button', role: 'radio', 'aria-checked': String(k === kind),
      onclick: () => { kind = k; sync(); },
    }, sessionKindLabel(k))));
    const isNote = kind === 'NOTE';
    titleLabel.textContent = t(isNote ? 'practice.noteTitle' : 'practice.sessionTitle');
    title.placeholder = t(isNote ? 'practice.optional' : 'practice.sessionTitlePlaceholder');
    noteLabel.textContent = t(isNote ? 'practice.note' : kind === 'TAUGHT' ? 'practice.whatTaught' : 'practice.whatTrained');
    note.placeholder = t(isNote ? 'practice.dayNotePlaceholder' : 'practice.sessionNotePlaceholder');
    dayText.textContent = dayLabel(day);
    later.disabled = daysAgo(day) === 0;
    syncText();
  };
  const syncText = () => {
    const typed = title.value.trim().toLowerCase();
    fill(titles, recentSessionTitles(allEntries(), kind).filter((s) => s.title.toLowerCase() !== typed).map((s) => h('button', {
      class: 'choice', type: 'button', dir: 'auto',
      onclick: () => {
        title.value = s.title;
        title.dispatchEvent(new Event('input'));
        // A class usually keeps its hour; an entry being edited keeps its own.
        if (!entry && !timePicked) time.value = timeText(s.practicedAt);
        syncText();
      },
    }, s.title)));
    titles.hidden = !titles.childElementCount;
    if (anotherBtn) anotherBtn.disabled = !canSave();
    floating.sync();
  };
  title.addEventListener('input', syncText);
  note.addEventListener('input', syncText);
  time.addEventListener('input', () => { timePicked = true; syncText(); });
  // Enter in the title goes on to the text instead of saving.
  title.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); note.focus(); } });
  sync();

  setLeaveGuard({ hash: location.hash, isDirty });

  fill($main(), h('form', { class: 'form session-form', onsubmit: (e) => { e.preventDefault(); save(false); } },
    kinds,
    h('div', { class: 'when-row' },
      h('div', { class: 'day-row' }, iconButton('prev', t('practice.earlierDay'), () => move(-1)), dayText, later),
      time),
    h('div', { class: 'form-field' }, field(titleLabel, title), titles),
    field(noteLabel, note),
    floating.end,
    floating.bar));
}
