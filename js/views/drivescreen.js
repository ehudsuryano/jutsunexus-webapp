/**
 * "Send by Drive link", as in the Android app (DrivePublishScreen): upload a copy with its videos
 * to the user's own Google Drive and get a link that works with this phone off. Uploading again
 * keeps the link; Stop sharing deletes the file. Which items are shared is kept in this browser.
 * With "Let subscribers know" on, an update also notifies the students who turned on the bell.
 */
import { h, icon, fill, toast, confirmDialog, sheet } from '../dom.js';
import { t } from '../i18n.js';
import { lib } from '../library.js';
import { getMeta, setMeta } from '../db.js';
import { chrome, $main, routes, formatBytes } from '../ui.js';
import { exportPackage } from '../packages.js';
import {
  loadGoogleSignIn, signIn, signInReady, signOut, isSignedIn, driveAccount, publishPackage, deleteDriveFile,
  driveShareLink, driveFileIdFrom, checkCanReplace, DriveError, driveToken,
} from '../drive.js';
import { notifySubscribers } from '../notify.js';
import { qrDataUrl } from './sharescreens.js';

const PUBS_KEY = 'drivePublications';

async function publications() {
  try { return (await getMeta(PUBS_KEY, null)) || {}; } catch { return {}; }
}
async function savePublication(key, pub) {
  const all = await publications();
  if (pub) all[key] = pub; else delete all[key];
  await setMeta(PUBS_KEY, all);
}

/**
 * What this browser has put on the user's Drive, newest first, for the Nexus tab. `exists`: the item
 * is still in the library; without it the link can be shared or stopped, but not updated.
 */
export async function listPublications() {
  return Object.entries(await publications()).map(([key, pub]) => {
    const [type, id = null] = key.split(':');
    const kind = type.toLowerCase();
    const info = targetOf(kind, id);
    return { ...pub, kind, id, exists: !!info, name: info ? info.name : pub.name };
  }).sort((a, b) => b.publishedAt - a.publishedAt);
}

export function driveErrorText(e) {
  if (e instanceof DriveError) {
    const known = ['notPublic', 'gone', 'offline', 'full', 'noAccess', 'cancelled', 'popup', 'busy', 'signedOut', 'notYours'];
    return known.includes(e.code) ? t(`drive.err.${e.code}`) : t('drive.err.failed', { detail: e.detail || e.code });
  }
  return (e && e.message) || String(e);
}

function targetOf(kind, id) {
  if (kind === 'technique') { const x = lib.techniques.get(id); return x ? { target: { kind, id }, name: x.name, back: routes.technique(id) } : null; }
  if (kind === 'group') { const g = lib.groups.get(id); return g ? { target: { kind, id }, name: g.name, back: routes.group(id) } : null; }
  return { target: { kind: 'library' }, name: t('sd.library'), back: '/more' };
}

let account = null;
/** "Let subscribers know": on unless the instructor turns it off (kept while the page is open). */
let letKnow = true;

function letKnowRow() {
  return h('label', { class: 'drive-letknow' },
    h('input', { type: 'checkbox', checked: letKnow, onchange: (e) => { letKnow = e.target.checked; } }),
    h('span', {}, h('b', {}, t('drive.letKnow')), h('span', { class: 'small muted' }, t('drive.letKnowHint'))));
}

/** action 'upload': came for "Upload latest changes", so bring that button into view. */
export async function renderDrive(kind, id, action = null) {
  chrome({ title: t('drive.title'), back: '/nexus', tab: 'nexus' });
  const key = kind === 'library' ? 'LIBRARY' : `${kind.toUpperCase()}:${id}`;
  const hash = location.hash;
  const pub = (await publications())[key] || null;
  if (location.hash !== hash) return; // left while it was loading
  const found = targetOf(kind, id);
  // Deleted from the library since: its link still works, and can still be stopped here.
  const info = found || (pub ? { target: null, name: pub.name } : null);
  if (!info) { fill($main(), h('p', { class: 'empty' }, t('map.gone'))); return; }

  const status = h('div');
  const progress = h('progress', { max: 1, value: 0, hidden: true });
  let busy = null; // AbortController while uploading

  // Google's sign-in window has to open straight from the tap, so its script loads now.
  const ready = loadGoogleSignIn().then(() => true, () => false);

  const setStatus = (text, cls = 'muted') => fill(status, text ? h('p', { class: `small ${cls}` }, text) : null);

  /**
   * `replaceId`: a link sent before that this browser has no record of (new phone, cleared
   * storage, sent from the Android app); that file is overwritten so subscribers keep the link.
   */
  async function upload(replaceId = null) {
    if (busy) return;
    const replacing = !pub && replaceId ? replaceId : null;
    // Nothing may be awaited before signIn(): browsers only open Google's window straight from a tap.
    if (!signInReady()) { setStatus(t('drive.loadingGoogle'), 'warn'); ready.then((ok) => setStatus(ok ? '' : t('drive.err.offline'), ok ? 'muted' : 'warn')); return; }
    let signing;
    try { signing = signIn(); } catch (e) { setStatus(driveErrorText(e), 'warn'); return; } // opens Google's window now
    busy = new AbortController();
    draw();
    try {
      setStatus(t('drive.signingIn'));
      await signing;
      driveAccount().then((a) => { account = a; drawAccount(); }).catch(() => {});
      if (replacing) await checkCanReplace(replacing);
      setStatus(t('drive.preparing'));
      progress.hidden = false;
      const exported = await exportPackage(info.target, true, (done, total) => { progress.max = Math.max(1, total); progress.value = done; });
      if (busy.signal.aborted) throw new DriveError('cancelled');
      const total = exported.blob.size;
      setStatus(t('drive.uploading', { sent: formatBytes(0), total: formatBytes(total) }));
      const result = await publishPackage(exported.blob, exported.fileName, pub ? pub.fileId : replacing, (sent, all) => {
        progress.max = Math.max(1, all);
        progress.value = sent;
        setStatus(sent >= all ? t('drive.almostDone') : t('drive.uploading', { sent: formatBytes(sent), total: formatBytes(all) }));
      }, busy.signal, !!replacing);
      await savePublication(key, { fileId: result.fileId, name: info.name, sizeBytes: total, publishedAt: Date.now() });
      const sameLinkUpdate = !result.linkChanged && !!(pub || replacing);
      if (sameLinkUpdate && letKnow) {
        setStatus(t('drive.notifying'));
        const sent = await notifySubscribers(result.fileId, info.name, driveToken());
        toast(sent === 'sent' ? t('drive.notified') : t('drive.notifyFailed'), 6000);
      } else {
        toast(result.linkChanged ? t('drive.newLink') : pub || replacing ? t('drive.updated') : t('drive.shared'), 5000);
      }
      busy = null;
      renderDrive(kind, id);
    } catch (e) {
      busy = null;
      progress.hidden = true;
      if (e instanceof DriveError && e.code === 'cancelled') setStatus('');
      else setStatus(driveErrorText(e), 'warn');
      draw();
    }
  }

  async function stop() {
    // Sign in first, from the tap, if needed; then ask.
    let signing = null;
    if (!isSignedIn()) {
      if (!signInReady()) { setStatus(t('drive.loadingGoogle'), 'warn'); return; }
      try { signing = signIn(); } catch (e) { setStatus(driveErrorText(e), 'warn'); return; } }
    const ok = await confirmDialog({ title: t('drive.stopTitle'), body: t('drive.stopBody'), ok: t('drive.deleteFromDrive'), cancel: t('drive.keepSharing'), danger: true });
    if (!ok) return;
    try {
      if (signing) await signing;
      await deleteDriveFile(pub.fileId);
      await savePublication(key, null);
      toast(t('drive.deleted'), 4000);
      renderDrive(kind, id);
    } catch (e) {
      setStatus(driveErrorText(e), 'warn');
    }
  }

  /** "Update a link I already sent": paste the link, then upload straight from that tap. */
  function askExistingLink() {
    let close;
    const invalid = h('p', { class: 'small warn', hidden: true }, t('drive.reuseInvalid'));
    const go = h('button', { class: 'btn', type: 'button', disabled: true }, t('drive.reuseUpload'));
    const input = h('input', {
      class: 'field', type: 'url', dir: 'ltr', placeholder: 'https://…', autocomplete: 'off', autocapitalize: 'off', spellcheck: false,
      oninput: () => {
        const ok = !!driveFileIdFrom(input.value);
        go.disabled = !ok;
        invalid.hidden = ok || !input.value.trim();
      },
    });
    // Called from this tap, not after the sheet closes: Google's sign-in window needs the tap.
    go.addEventListener('click', () => {
      const fileId = driveFileIdFrom(input.value);
      if (!fileId) return;
      close();
      upload(fileId);
    });
    close = sheet(h('div', { class: 'dialog' },
      h('h2', {}, t('drive.reuseTitle')),
      h('p', {}, t('drive.reuseBody')),
      input, invalid,
      letKnowRow(),
      h('div', { class: 'dialog-actions' },
        h('button', { class: 'btn tonal', type: 'button', onclick: () => close() }, t('common.cancel')),
        go)));
    setTimeout(() => input.focus(), 50);
  }

  const accountLine = h('p', { class: 'small muted drive-account' });
  function drawAccount() {
    fill(accountLine, account && isSignedIn()
      ? [h('span', {}, t('drive.account', { account })), ' ', h('button', { class: 'text-btn', type: 'button', onclick: () => { signOut(); account = null; drawAccount(); } }, t('drive.signOut'))]
      : null);
  }

  const body = h('div');
  function draw() {
    const uploading = !!busy;
    const cancelBtn = uploading ? h('button', { class: 'btn tonal block', type: 'button', onclick: () => busy && busy.abort() }, t('common.cancel')) : null;
    if (!pub) {
      fill(body,
        h('div', { class: 'card' }, h('h2', { dir: 'auto' }, info.name), h('p', {}, t('drive.intro'))),
        h('div', { class: 'stack section' },
          h('button', { class: 'btn block', type: 'button', disabled: uploading, onclick: () => upload() }, icon('upload', 20), t('drive.upload')),
          uploading ? null : h('button', { class: 'text-btn', type: 'button', style: { justifySelf: 'center' }, onclick: askExistingLink }, icon('link', 18), t('drive.reuse')),
          cancelBtn),
        status, progress,
        uploading ? h('p', { class: 'small muted' }, t('drive.keepOpen')) : null);
      return;
    }
    const link = driveShareLink(pub.fileId);
    const qr = qrDataUrl(link);
    fill(body,
      h('div', { class: 'card' },
        h('h2', { dir: 'auto' }, info.name),
        h('p', { class: 'small muted' }, t('drive.meta', { size: formatBytes(pub.sizeBytes), when: new Date(pub.publishedAt).toLocaleString() })),
        h('input', { class: 'field drive-link', readonly: true, value: link, dir: 'ltr', onfocus: (e) => e.target.select() }),
        h('div', { class: 'stack', style: { marginTop: '10px' } },
          h('button', {
            class: 'btn block', type: 'button',
            onclick: async () => {
              if (navigator.share) { try { await navigator.share({ title: info.name, url: link }); return; } catch (e) { if (e && e.name === 'AbortError') return; } }
              try { await navigator.clipboard.writeText(link); toast(t('share.linkCopied')); } catch { toast(t('share.copyFailed')); }
            },
          }, icon('share', 20), t('qr.shareLink')),
          h('button', { class: 'btn tonal block', type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(link); toast(t('share.linkCopied')); } catch { toast(t('share.copyFailed')); } } }, icon('link', 20), t('qr.copyLink'))),
        qr ? h('img', { class: 'qr-img drive-qr', src: qr, alt: t('qr.a11y', { name: info.name }) }) : null,
        h('p', { class: 'small' }, t('drive.anyone'))),
      !found ? null : h('div', { class: 'card drive-changed' },
        h('h2', {}, t('drive.changed')), h('p', {}, t('drive.changedBody')),
        letKnowRow(),
        h('div', { class: 'stack' },
          h('button', { class: 'btn tonal block', type: 'button', disabled: uploading, onclick: () => upload() }, icon('upload', 20), t('drive.uploadLatest')),
          cancelBtn)),
      status, progress,
      uploading ? h('p', { class: 'small muted' }, t('drive.keepOpen')) : null,
      h('div', { class: 'card danger-card' },
        h('button', { class: 'btn danger', type: 'button', disabled: uploading, onclick: stop }, icon('trash', 20), t('drive.stop'))));
  }

  fill($main(), body, accountLine);
  draw();
  drawAccount();
  // Not started by itself: Google's sign-in window opens only straight from a tap on this page.
  if (action === 'upload') body.querySelector('.drive-changed')?.scrollIntoView({ block: 'center' });
}
