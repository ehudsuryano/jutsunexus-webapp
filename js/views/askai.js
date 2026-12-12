/**
 * Ask AI, as in the Android app: the user writes (or says) what they want, the app builds one
 * message with the instructions, a summary of the library and the request, and the user sends it
 * to any AI chat themselves. The AI ends its answer with an action block; the user copies the
 * answer back, and the review screen lists every change for them to tick before it is applied.
 * Nothing is sent anywhere by this app: no server, no key, no account.
 *
 * On a phone browser there is no "open this app with this text": the message is copied, then the
 * AI's site opens (on an iPhone with the AI's app installed, its link usually opens the app), or
 * the share sheet hands the text to an app. The answer comes back by Paste. On Android, the
 * installed web app can also receive the answer from the share sheet (manifest share_target).
 */
import { h, icon, iconButton, fill, toast } from '../dom.js';
import { t, tn, lang } from '../i18n.js';
import { lib, validGroupId } from '../library.js';
import { chrome, $main, nav, routes } from '../ui.js';
import { followTyping } from './editors.js';
import { parseAiReply } from '../ai/reply.js';
import { loadWorld, groupPathOf } from '../ai/world.js';
import { buildInstructions, buildLibrarySummary, buildRequestMessage } from '../ai/brief.js';
import { planActions, blockedBy, applySteps } from '../ai/plan.js';

/** Where the chats are. Every assistant gets the same message; the answer comes back the same way. */
const AI_SITES = [
  { name: 'ChatGPT', url: 'https://chatgpt.com/' },
  { name: 'Claude', url: 'https://claude.ai/new' },
  { name: 'Gemini', url: 'https://gemini.google.com/app' },
  { name: 'Copilot', url: 'https://copilot.microsoft.com/' },
  { name: 'Perplexity', url: 'https://www.perplexity.ai/' },
  { name: 'Grok', url: 'https://grok.com/' },
  { name: 'DeepSeek', url: 'https://chat.deepseek.com/' },
];

const ANSWER_KEY = 'jn.aiAnswer';
const BACK_KEY = 'jn.aiBack';
const HOME_KEY = 'jn.aiHome';

let draftRequest = '';

/**
 * The answer waiting for review (kept for this tab, so a reload keeps it). `where` is where Ask AI
 * was opened ({ groupId?, techniqueId?, mediaId?, place? }): it says what "this" means and where
 * new things the AI gave no place go.
 */
export function setPendingAnswer(text, where = {}) {
  pendingWhere = where;
  try {
    sessionStorage.setItem(ANSWER_KEY, text);
    sessionStorage.setItem(HOME_KEY, JSON.stringify(where || {}));
  } catch { pendingAnswer = text; }
}
let pendingAnswer = '';
let pendingWhere = {};
function pendingWhereNow() {
  try {
    const raw = sessionStorage.getItem(HOME_KEY);
    if (!raw) return pendingWhere;
    // Before 1.8.2 this held a bare group id.
    if (!raw.startsWith('{')) return { groupId: raw };
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? v : {};
  } catch { return pendingWhere; }
}

/**
 * Where Ask AI was opened, from its route: #/ai, #/ai/<group>, #/ai/t/<technique>,
 * #/ai/m/<media>, #/ai/practice, #/ai/profile. Also where Back goes.
 */
function whereFromRoute(kind, id) {
  if (kind === 't' && id && lib.techniques.has(id)) return { where: { techniqueId: id }, back: routes.technique(id) };
  if (kind === 'm' && id && lib.media.has(id)) return { where: { mediaId: id }, back: routes.technique(lib.media.get(id).techniqueId) };
  if (kind === 'practice') return { where: { place: 'practice' }, back: '/practice' };
  if (kind === 'profile') return { where: { place: 'profile' }, back: '/profile' };
  const groupId = validGroupId(kind);
  return { where: groupId ? { groupId } : {}, back: groupId ? routes.group(groupId) : '/' };
}
function pendingAnswerText() {
  try { return sessionStorage.getItem(ANSWER_KEY) || pendingAnswer; } catch { return pendingAnswer; }
}

/** Copies text. Must run straight from a tap: iOS refuses clipboard writes after an `await`. */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Older browsers: a selected, off-screen textarea and the copy command.
    const area = h('textarea', { style: { position: 'fixed', top: '-1000px', opacity: '0' }, readonly: true });
    area.value = text;
    document.body.append(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    area.remove();
    return ok;
  }
}

/** Dictation language, chosen by the EN/עב switch beside the mic; starts on the app language. */
const VOICE_LANG_KEY = 'jn.aiVoiceLanguage';
function savedVoiceLang() {
  try {
    const v = localStorage.getItem(VOICE_LANG_KEY);
    if (v === 'en' || v === 'he') return v;
  } catch { /* private mode */ }
  return lang === 'he' ? 'he' : 'en';
}

/** Speech to text where the browser has it (Chrome, Safari 14.5+); null elsewhere. */
function recognizer(voiceLang) {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return null;
  const r = new SR();
  r.lang = voiceLang === 'he' ? 'he-IL' : 'en-US';
  r.interimResults = true;
  r.continuous = false;
  return r;
}

/** Opens the review when `text` holds an action block; says so when it doesn't. */
function review(text, where = {}) {
  const actions = parseAiReply(text || '');
  if (!actions) { toast(t('ai.nothingFound'), 4500); return false; }
  setPendingAnswer(text, where);
  nav('/ai-review');
  return true;
}

// --- Ask AI -----------------------------------------------------------------------------------------

export function renderAskAi(kind, id) {
  const { where, back } = whereFromRoute(kind, id);
  try { sessionStorage.setItem(BACK_KEY, back); } catch { /* private mode */ }
  chrome({ title: t('ai.title'), back });

  // The world is read now, so the message can be built inside the tap that copies it.
  let world = null;
  const ready = loadWorld().then((w) => { world = w; });

  const request = followTyping(h('textarea', { class: 'field', rows: 4, maxlength: 4000, placeholder: t(where.mediaId ? 'ai.placeholderVideo' : 'ai.placeholder'), 'aria-label': t('ai.step1'), dir: 'auto' }));
  request.value = draftRequest;
  request.addEventListener('input', () => { draftRequest = request.value; });

  // Voice: the browser's speech recognition when it has one, else the keyboard's microphone.
  let listening = null;
  const micBtn = h('button', { class: 'btn tonal', type: 'button' }, icon('mic', 20), h('span', {}, t('ai.speak')));
  const stopListening = () => { if (listening) { listening.stop(); } };
  let voiceLang = savedVoiceLang();
  const enMark = h('span', {}, 'EN');
  const heMark = h('span', {}, 'עב');
  const langBtn = h('button', { class: 'voice-lang', type: 'button', dir: 'ltr' }, enMark, h('span', { class: 'sep' }, '/'), heMark);
  const showVoiceLang = () => {
    enMark.classList.toggle('on', voiceLang === 'en');
    heMark.classList.toggle('on', voiceLang === 'he');
    const label = t('ai.voiceLanguage', { language: t(voiceLang === 'he' ? 'ai.voiceHebrew' : 'ai.voiceEnglish') });
    langBtn.title = label;
    langBtn.setAttribute('aria-label', label);
  };
  showVoiceLang();
  langBtn.addEventListener('click', () => {
    voiceLang = voiceLang === 'he' ? 'en' : 'he';
    try { localStorage.setItem(VOICE_LANG_KEY, voiceLang); } catch { /* private mode */ }
    showVoiceLang();
    stopListening();
  });
  micBtn.addEventListener('click', () => {
    if (listening) { stopListening(); return; }
    const r = recognizer(voiceLang);
    if (!r) { toast(t('ai.voiceUnavailable'), 5000); request.focus(); return; }
    const before = request.value.trim();
    listening = r;
    micBtn.classList.add('on');
    micBtn.lastChild.textContent = t('ai.listening');
    r.onresult = (e) => {
      const said = [...e.results].map((res) => res[0].transcript).join(' ').trim();
      request.value = before ? `${before} ${said}` : said;
      draftRequest = request.value;
    };
    r.onerror = (e) => {
      if (e && (e.error === 'not-allowed' || e.error === 'service-not-allowed' || e.error === 'audio-capture')) toast(t('ai.voiceUnavailable'), 5000);
    };
    r.onend = () => {
      listening = null;
      micBtn.classList.remove('on');
      micBtn.lastChild.textContent = t('ai.speak');
    };
    try { r.start(); } catch { r.onend(); toast(t('ai.voiceUnavailable'), 5000); }
  });

  const message = () => {
    const text = request.value.trim();
    if (!text) { toast(t('ai.writeFirst')); request.focus(); return null; }
    if (!world) { toast(t('common.loading')); return null; }
    return buildRequestMessage(world, text, where);
  };

  const sendTo = async (site) => {
    const text = message();
    if (!text) return;
    // Both inside the tap: the copy starts while this page still has focus (Safari refuses it
    // after), and the new tab opens before any await (a popup blocker allows that).
    const copying = copyText(text);
    window.open(site.url, '_blank', 'noopener');
    const ok = await copying;
    toast(ok ? t('ai.pasteInChat') : t('ai.copyFailed'), 5000);
    if (!ok) showMessage(text);
  };

  const share = async () => {
    const text = message();
    if (!text) return;
    try {
      await navigator.share({ text });
    } catch (e) {
      if (e && e.name !== 'AbortError') { const ok = await copyText(text); toast(ok ? t('ai.messageCopied') : t('ai.copyFailed')); }
    }
  };

  const copyOnly = async () => {
    const text = message();
    if (!text) return;
    if (await copyText(text)) toast(t('ai.messageCopied'));
    else showMessage(text);
  };

  const messageSlot = h('div');
  const showMessage = (text) => {
    const area = h('textarea', { class: 'field mono', rows: 6, readonly: true });
    area.value = text;
    fill(messageSlot, h('p', { class: 'small muted' }, t('ai.copyFailed')), area);
    area.focus();
    area.select();
  };

  // Step 2: the answer comes back by Paste, or into the box.
  const answerBox = followTyping(h('textarea', { class: 'field', rows: 3, placeholder: t('ai.pasteHere'), 'aria-label': t('ai.pasteHere') }));
  const pasteBtn = h('button', { class: 'btn block', type: 'button' }, icon('paste', 20), t('ai.paste'));
  pasteBtn.addEventListener('click', async () => {
    if (!(navigator.clipboard && navigator.clipboard.readText)) { toast(t('ai.clipboardDenied'), 5000); answerBox.focus(); return; }
    let text = '';
    try {
      text = await navigator.clipboard.readText();
    } catch {
      toast(t('ai.clipboardDenied'), 5000);
      answerBox.focus();
      return;
    }
    if (!text.trim()) { toast(t('ai.clipboardEmpty')); return; }
    review(text, where);
  });
  const reviewBtn = h('button', { class: 'btn tonal', type: 'button', onclick: () => review(answerBox.value, where) }, t('ai.review'));
  answerBox.addEventListener('input', () => {
    // A paste into the box with a whole answer goes straight to the review.
    if (parseAiReply(answerBox.value)) review(answerBox.value, where);
  });

  const group = where.groupId ? lib.groups.get(where.groupId) : null;
  const media = where.mediaId ? lib.media.get(where.mediaId) : null;
  const technique = lib.techniques.get(media ? media.techniqueId : where.techniqueId || '');
  const contextLine = media && technique ? t('ai.aboutMedia', { name: technique.name })
    : technique ? t('ai.aboutTechnique', { name: technique.name })
      : group ? t('ai.goesInto', { group: groupPathOf({ groupById: (gid) => lib.groups.get(gid) }, group.id) }) : null;
  const regular = h('div', { class: 'card' },
    h('h2', {}, t('ai.regularTitle')),
    h('p', {}, t('ai.regularBody')),
    h('div', { class: 'row', style: { marginTop: '10px' } },
      h('button', { class: 'btn tonal', type: 'button', onclick: async () => { toast((await copyText(buildInstructions())) ? t('ai.instructionsCopied') : t('ai.copyFailed')); } }, icon('copy', 18), t('ai.copyInstructions')),
      h('button', {
        class: 'btn tonal', type: 'button',
        onclick: async () => { if (!world) await ready; toast((await copyText(buildLibrarySummary(world))) ? t('ai.libraryCopied') : t('ai.copyFailed')); },
      }, icon('copy', 18), t('ai.copyLibrary'))));

  fill($main(),
    h('p', { class: 'muted ai-intro' }, t('ai.intro')),
    h('section', { class: 'section' },
      h('h2', {}, t('ai.step1')),
      request,
      h('div', { class: 'row', style: { marginTop: '8px' } }, micBtn, langBtn, h('span', { class: 'small muted' }, t('ai.voiceHint'))),
      contextLine ? h('p', { class: 'small muted', dir: 'auto' }, contextLine) : null),
    h('section', { class: 'section' },
      h('h2', {}, t('ai.sendTo')),
      h('p', { class: 'small muted' }, t('ai.sendToHint')),
      h('div', { class: 'ai-sites' }, AI_SITES.map((site) => h('button', { class: 'pl-chip ai-chip', type: 'button', onclick: () => sendTo(site) }, site.name))),
      h('div', { class: 'row', style: { marginTop: '10px' } },
        navigator.share ? h('button', { class: 'btn tonal', type: 'button', onclick: share }, icon('share', 18), t('ai.otherApp')) : null,
        h('button', { class: 'btn tonal', type: 'button', onclick: copyOnly }, icon('copy', 18), t('ai.copyMessage'))),
      messageSlot,
      h('p', { class: 'small muted' }, t('ai.keepChatting'))),
    h('section', { class: 'section' },
      h('h2', {}, t('ai.step2')),
      h('p', { class: 'small muted' }, t('ai.step2Body')),
      pasteBtn,
      h('div', { class: 'row paste-row' }, answerBox, reviewBtn)),
    regular);
}

// --- Review ------------------------------------------------------------------------------------------

function leave() {
  let back = '/';
  try { back = sessionStorage.getItem(BACK_KEY) || '/'; sessionStorage.removeItem(ANSWER_KEY); } catch { /* private mode */ }
  pendingAnswer = '';
  nav(back, { replace: true });
}

export async function renderAiReview() {
  chrome({ title: t('ai.rvTitle'), back: '/ai' });
  const answer = pendingAnswerText();
  const actions = answer ? parseAiReply(answer) : null;
  if (!actions) {
    fill($main(), h('div', { class: 'empty' },
      h('h2', {}, t('ai.rvNone')),
      h('p', { class: 'muted' }, t('ai.rvNoneCaption')),
      h('a', { class: 'btn tonal', href: '#/ai' }, t('ai.title'))));
    return;
  }
  fill($main(), h('p', { class: 'loading' }, t('common.loading')));
  const world = await loadWorld();
  const steps = planActions(actions, world, pendingWhereNow());
  // Deletions start unticked: the user opts in to each one.
  const selected = steps.map((s) => s.error == null && !s.danger);
  let results = null;
  let applying = false;

  const list = h('div', { class: 'ai-steps' });
  const applyBtn = h('button', { class: 'btn block', type: 'button' });
  const runnable = () => steps.filter((s, i) => selected[i] && s.error == null && blockedBy(steps, i, selected) == null).length;

  const draw = () => {
    fill(list, steps.map((s, i) => {
      const blocker = s.error == null ? blockedBy(steps, i, selected) : null;
      const r = results ? results[i] : null;
      let status = null;
      if (s.error) status = h('p', { class: 'step-error' }, t('ai.rvCantDo', { reason: s.error }));
      else if (r && r.status === 'failed') status = h('p', { class: 'step-error' }, t('ai.rvFailed', { reason: r.reason }));
      else if (r && r.status === 'done') status = h('p', { class: 'step-done' }, t('ai.rvSucceeded'));
      else if (r && r.status === 'skipped') status = h('p', { class: 'small muted' }, t('ai.rvSkipped'));
      else if (blocker != null) status = h('p', { class: 'small muted' }, t('ai.rvNeeds', { n: blocker + 1 }));
      const lead = r
        ? icon(r.status === 'done' ? 'checkCircle' : r.status === 'failed' ? 'errorCircle' : 'block', 22)
        : s.error
          ? icon('block', 22)
          : h('input', {
            type: 'checkbox', checked: selected[i], disabled: blocker != null || applying, 'aria-label': s.title,
            onchange: (e) => { selected[i] = e.target.checked; draw(); },
          });
      return h('label', { class: `card step${s.danger ? ' danger' : ''}${s.error || blocker != null ? ' off' : ''}${r ? ` ${r.status}` : ''}` },
        h('span', { class: 'step-lead' }, lead),
        h('span', { class: 'step-body' },
          h('b', { dir: 'auto' }, `${i + 1}. ${s.title}`),
          s.lines.length ? h('span', { class: 'step-lines', dir: 'auto' }, s.lines.join('\n')) : null,
          status));
    }));
    if (results) {
      const done = results.filter((r) => r.status === 'done').length;
      applyBtn.textContent = t('ai.rvClose');
      applyBtn.disabled = false;
      head.textContent = tn('ai.rvApplied', done);
    } else {
      const n = runnable();
      applyBtn.textContent = applying ? t('ai.rvApplying') : tn('ai.rvApply', n);
      applyBtn.disabled = applying || n === 0;
    }
  };

  applyBtn.addEventListener('click', async () => {
    if (results) { leave(); return; }
    applying = true;
    draw();
    results = await applySteps(steps, selected);
    applying = false;
    if (results.some((r) => r.status === 'done')) draftRequest = '';
    try { sessionStorage.removeItem(ANSWER_KEY); } catch { /* private mode */ }
    draw();
  });

  const head = h('p', { class: 'muted' }, t('ai.rvIntro'));
  chrome({ title: t('ai.rvTitle'), back: '/ai', actions: [iconButton('close', t('ai.rvClose'), leave)] });
  fill($main(), head, list, h('div', { class: 'apply-bar' }, applyBtn));
  draw();
}
