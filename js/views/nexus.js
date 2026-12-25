/**
 * The Nexus tab, as in the Android app (NexusScreen, SendScreen): how techniques move between people
 * without JutsuNexus hosting anything.
 * - Following: syllabi kept at an instructor's fixed link, refreshed on request.
 * - Sharing: packages this browser has put on the user's own Drive.
 * - The emblem button, on both: open a link or file someone sent, or send something.
 */
import { h, icon, iconButton, fill, menu, sheet, toast } from '../dom.js';
import { t, lang } from '../i18n.js';
import { lib, ancestry, validGroupId, byName } from '../library.js';
import { chrome, $main, nav, routes, formatBytes } from '../ui.js';
import { DriveError, driveShareLink } from '../drive.js';
import { listSubscriptions, checkForUpdate, sourceLabel } from '../subscriptions.js';
import { canNotify, pushSupported, needsInstallForPush, notifyFileId } from '../notify.js';
import { driveErrorText, listPublications } from './drivescreen.js';
import { toggleNotify } from './import.js';
import { shareExport, shareText } from '../share.js';
import { spiralFab } from '../spiral.js';

/** A tapped update notification: the Drive file whose syllabus to check when the list shows. */
let pendingCheck = null;
export function setPendingCheck(fileId) { pendingCheck = fileId; }

/** Until a tab is tapped, someone who only shares starts on Sharing; everyone else on Following. */
let chosenTab = null;

const relative = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' });
function ago(ms) {
  const minutes = Math.floor(Math.max(0, Date.now() - ms) / 60_000);
  if (minutes < 1) return t('nx.justNow');
  if (minutes < 60) return relative.format(-minutes, 'minute');
  if (minutes < 24 * 60) return relative.format(-Math.floor(minutes / 60), 'hour');
  if (minutes < 7 * 24 * 60) return relative.format(-Math.floor(minutes / (24 * 60)), 'day');
  return new Date(ms).toLocaleDateString(lang);
}

export async function renderNexus(tab = null) {
  if (tab === 'following' || tab === 'sharing') chosenTab = tab;
  if (pendingCheck) chosenTab = 'following';
  chrome({
    title: 'Nexus', tab: 'nexus',
    actions: [iconButton('help', t('nx.help'), openHelp), iconButton('more', t('common.more'), openMore)],
  });
  const here = h('div', { class: 'nexus' });
  fill($main(), here);
  const pubs = await listPublications();
  if (!here.isConnected) return; // left while the list was loading
  const subs = listSubscriptions();
  const current = chosenTab || (!subs.length && pubs.length ? 'sharing' : 'following');

  const body = h('div', { class: 'nx-list', role: 'tabpanel', id: 'nx-panel', 'aria-labelledby': `nx-tab-${current}` });
  const tabs = h('div', { class: 'nx-tabs', role: 'tablist' }, ['following', 'sharing'].map((id) =>
    h('button', {
      type: 'button', role: 'tab', id: `nx-tab-${id}`, 'aria-selected': String(id === current), 'aria-controls': 'nx-panel',
      onclick: () => { if (id !== current) { chosenTab = id; renderNexus(); } },
    }, t(`nx.${id}`))));
  fill(here, tabs, body, spiralFab({
    rest: 'emblem', openLabel: t('nx.openActions'), closeLabel: t('nx.closeActions'),
    actions: [
      { label: t('nx.gotLink'), icon: 'link', onSelect: openLink },
      { label: t('nx.send'), icon: 'send', onSelect: openSend },
    ],
  }));
  if (current === 'sharing') drawSharing(body, pubs);
  else drawFollowing(body, subs, !pubs.length);
}

const openLink = () => nav('/import');
const openSend = () => { choice = newChoice(); nav('/send'); };

function openMore() {
  const subs = listSubscriptions();
  menu(null, [
    subs.length > 1 ? { label: t('subs.checkAll'), icon: 'sync', onSelect: () => { checkEverything = true; nav('/nexus/following'); } } : null,
    { label: t('nx.shareApp'), icon: 'public', onSelect: () => shareText(`${t('nx.shareAppText')}\n${location.origin}${location.pathname}`) },
  ]);
}

function openHelp() {
  const part = (title, text) => [h('h3', {}, title), h('p', {}, text)];
  let close;
  close = sheet(h('div', { class: 'dialog nx-help' },
    h('h2', {}, t('nx.help')),
    part(t('nx.following'), t('nx.helpFollowing')),
    part(t('nx.sharing'), t('nx.helpSharing')),
    part(t('nx.gotLink'), t('nx.helpLink')),
    part(t('nx.send'), `${t('nx.helpSend')} ${t('nx.helpViewer')}`),
    h('p', { class: 'small muted' }, t('nx.private')),
    h('div', { class: 'dialog-actions' }, h('button', { class: 'btn tonal', type: 'button', onclick: () => close() }, t('common.close')))));
}

function empty({ logo, iconName, title, caption, action }) {
  return h('div', { class: 'nx-empty' },
    logo ? h('img', { src: 'logo.png', alt: 'JutsuNexus', width: 220, height: 113 }) : icon(iconName, 48),
    h('h2', {}, title), h('p', {}, caption), action);
}

// --- Following ------------------------------------------------------------------------------------

let checkEverything = false;

function drawFollowing(body, subs, logo) {
  if (!subs.length) {
    pendingCheck = null;
    // The brand mark greets someone who has not used Nexus yet, and only them.
    fill(body, empty({
      logo, iconName: 'school', title: t('nx.noSubs'), caption: t('nx.noSubsCaption'),
      action: h('button', { class: 'btn', type: 'button', onclick: openLink }, icon('link', 20), t('nx.gotLink')),
    }));
    return;
  }
  const cards = subs.map((sub) => ({ sub, card: syllabusCard(sub) }));
  fill(body, cards.map((c) => c.card.el));

  const wanted = pendingCheck;
  pendingCheck = null;
  const all = checkEverything;
  checkEverything = false;
  // Opened from an update notification (check that syllabus now), or "Check all".
  const run = all ? cards : cards.filter((c) => wanted && notifyFileId(c.sub) === wanted).slice(0, 1);
  if (run.length) {
    setTimeout(async () => {
      if (!all) run[0].card.el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      for (const c of run) if (c.card.el.isConnected) await c.card.check();
    }, 0);
  }
}

function syllabusCard(sub) {
  const el = h('div', { class: 'nx-card' });
  const nameNow = () => lib.groups.get(sub.rootGroupId)?.name || '';
  let error = '';
  const draw = (checking = false) => {
    // An update replaces the stored record's dates, so read it again.
    sub = listSubscriptions().find((s) => s.id === sub.id) || sub;
    const name = nameNow();
    const bellLabel = t(sub.notify ? 'notify.offA11y' : 'notify.onA11y', { name });
    const bell = canNotify(sub) && (pushSupported() || needsInstallForPush())
      ? h('button', {
        class: `icon-btn sub-bell${sub.notify ? ' on' : ''}`, type: 'button', 'aria-pressed': String(!!sub.notify), 'aria-label': bellLabel, title: bellLabel,
        onclick: async (e) => {
          const btn = e.currentTarget;
          btn.disabled = true;
          if (await toggleNotify(sub, !sub.notify, name)) draw(checking);
          else btn.disabled = false;
        },
      }, icon(sub.notify ? 'bell' : 'bellOff', 24))
      : null;
    fill(el,
      h('div', { class: 'nx-top' },
        h('div', { class: 'nx-text' },
          h('b', { dir: 'auto' }, name),
          h('span', {}, sub.packageExportedAt
            ? t('nx.versionOf', { source: sourceLabel(sub.url), date: new Date(sub.packageExportedAt).toLocaleDateString(lang) })
            : sourceLabel(sub.url)),
          h('small', {}, t('nx.checked', { when: ago(sub.lastCheckedAt) }))),
        bell),
      checking ? h('div', { class: 'nx-progress', role: 'status' }, h('progress'), h('small', {}, t('subs.checking'))) : null,
      error ? h('p', { class: 'nx-error small warn' }, error) : null,
      h('div', { class: 'nx-actions' },
        h('button', { type: 'button', disabled: checking, onclick: () => nav(routes.group(sub.rootGroupId)) }, icon('folderOpen', 20), t('import.open')),
        h('button', { class: 'wide', type: 'button', disabled: checking, onclick: check }, icon('sync', 20), t('subs.check'))));
  };
  async function check() {
    if (el.querySelector('.nx-progress')) return;
    error = '';
    draw(true);
    try {
      const r = await checkForUpdate(sub, (done, total) => {
        const line = el.querySelector('.nx-progress small');
        if (line) line.textContent = t('import.savingFiles', { done, total });
      });
      const name = nameNow();
      toast(r.status === 'UP_TO_DATE'
        ? t('subs.upToDate', { name })
        : `${t('subs.updated', { name })} — ${t('import.done', { techniques: r.result.techniques, media: r.result.media })}`, 4000);
    } catch (e) {
      error = `${t('subs.updateFailed')}: ${driveErrorText(e)}`;
    }
    draw();
  }
  draw();
  return { el, check };
}

// --- Sharing ----------------------------------------------------------------------------------------

function drawSharing(body, pubs) {
  if (!pubs.length) {
    fill(body, empty({
      iconName: 'cloudUpload', title: t('nx.noShares'), caption: t('nx.noSharesCaption'),
      action: h('button', { class: 'btn', type: 'button', onclick: openSend }, icon('send', 20), t('nx.send')),
    }));
    return;
  }
  fill(body, pubs.map((p) => {
    const open = `/drive/${p.kind}/${p.id || 'all'}`;
    return h('div', { class: 'nx-card nx-share' },
      h('a', { class: 'nx-share-open', href: `#${open}` },
        h('span', { class: 'nx-tile' }, icon('folderShared', 24)),
        h('span', { class: 'nx-text' },
          h('b', { dir: 'auto' }, p.name),
          h('span', {}, t('nx.driveSize', { size: formatBytes(p.sizeBytes) })),
          h('small', {}, t('nx.uploaded', { when: ago(p.publishedAt) })))),
      iconButton('more', t('nx.optionsFor', { name: p.name }), () => menu(p.name, [
        p.exists ? { label: t('drive.uploadLatest'), icon: 'cloudUpload', onSelect: () => nav(`${open}/upload`) } : null,
        { label: t('nx.shareLink'), icon: 'share', onSelect: () => shareText(`${p.name} — JutsuNexus\n${driveShareLink(p.fileId)}`) },
      ])));
  }));
}

// --- Send -------------------------------------------------------------------------------------------

const newChoice = () => ({ what: 'group', group: null, technique: null });
/** Kept while the page is open, so Back from a way of sending finds the choice as it was. */
let choice = newChoice();

const pathOf = (groupId) => ancestry(validGroupId(groupId)).map((g) => g.name).join(' › ');

/** What to send, then how. Each way of sending has its own screen, which does the work. */
export function renderSend() {
  chrome({ title: t('nx.send'), tab: 'nexus', back: '/nexus' });
  const { what } = choice;
  const list = what === 'group' ? lib.groups : lib.techniques;
  const item = what === 'library' ? null : list.get(choice[what]) || null;
  const ready = what === 'library' ? lib.groups.size + lib.techniques.size > 0 : !!item;
  const parentOf = (x) => pathOf(what === 'group' ? x.parentId : x.groupId);
  const chooseLabel = t(what === 'group' ? 'sd.chooseGroup' : 'sd.chooseTechnique');

  const kinds = h('div', { role: 'radiogroup', 'aria-label': t('sd.what') }, ['group', 'technique', 'library'].map((kind) =>
    h('label', { class: 'sd-radio' },
      h('input', { type: 'radio', name: 'sd-what', value: kind, checked: kind === what, onchange: () => {
        choice.what = kind;
        renderSend();
        document.querySelector('.sd-radio input:checked')?.focus();
      } }),
      h('span', {}, t(`sd.${kind}`)))));

  const picker = what === 'library' ? null : !list.size
    ? h('p', { class: 'sd-none' }, t(what === 'group' ? 'sd.noGroups' : 'sd.noTechniques'))
    : h('button', { class: 'sd-choice', type: 'button', onclick: () => pickItem(chooseLabel, [...list.values()], parentOf, item, (id) => { choice[what] = id; renderSend(); }) },
      h('span', { class: 'nx-text' },
        h('span', { class: item ? 'sd-name' : 'muted', dir: 'auto' }, item ? item.name : chooseLabel),
        item && parentOf(item) ? h('small', { dir: 'auto' }, parentOf(item)) : null),
      icon('down', 24));

  const way = (iconName, title, caption, onSelect) => h('button', { class: 'nx-card sd-way', type: 'button', disabled: !ready, onclick: onSelect },
    icon(iconName, 24), h('span', { class: 'nx-text' }, h('b', {}, title), h('span', {}, caption)), icon('next', 22));

  fill($main(), h('div', { class: 'send' },
    h('h2', {}, t('sd.what')),
    h('div', { class: 'nx-card sd-what' }, kinds, picker),
    h('h2', {}, t('sd.how')),
    way('cloudUpload', t('sd.drive'), t('sd.driveCaption'), () => nav(what === 'library' ? '/drive/library' : `/drive/${what}/${item.id}`)),
    // Something sent to other people never carries the sender's practice log, unlike a backup.
    way('zip', t('sd.package'), t('sd.packageCaption'), () => shareExport(what === 'library' ? { kind: 'library' } : { kind: what, id: item.id }, true, { includePractice: false })),
    what === 'technique' ? way('qr', t('sd.text'), t('sd.textCaption'), () => nav(`/qr/${item.id}`)) : null));
}

function pickItem(title, items, parentOf, selected, onPick) {
  const rows = items.map((x) => ({ id: x.id, name: x.name, path: parentOf(x) }))
    .sort((a, b) => byName(a, b) || a.path.localeCompare(b.path));
  let close;
  const listEl = h('div', { class: 'sd-list' });
  const draw = (query = '') => {
    const q = query.trim().toLowerCase();
    const shown = q ? rows.filter((r) => `${r.path} ${r.name}`.toLowerCase().includes(q)) : rows;
    fill(listEl, shown.length ? shown.map((r) => h('button', { class: 'sd-row', type: 'button', onclick: () => { close(); onPick(r.id); } },
      h('span', { class: 'nx-text' }, h('span', { class: 'sd-name', dir: 'auto' }, r.name), r.path ? h('small', { dir: 'auto' }, r.path) : null),
      selected && r.id === selected.id ? icon('check', 20) : null)) : h('p', { class: 'sd-none' }, t('search.none')));
  };
  draw();
  close = sheet(h('div', { class: 'dialog' }, h('h2', {}, title),
    rows.length > 8 ? h('div', { class: 'search-box' }, icon('search', 20), h('input', { class: 'field', type: 'search', placeholder: t('tab.search'), 'aria-label': t('tab.search'), oninput: (e) => draw(e.target.value) })) : null,
    listEl,
    h('div', { class: 'dialog-actions' }, h('button', { class: 'btn tonal', type: 'button', onclick: () => close() }, t('common.cancel')))));
}
