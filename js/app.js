/**
 * JutsuNexus web app — the library on any phone browser (iPhone first), stored on the device.
 *
 * Routes live in the URL fragment so the static host never sees them:
 *   #/  #/g/<id>  #/t/<id>  #/t/<id>/edit  #/g/<id>/edit  #/new/t/<group|root>  #/new/g/<group|root>
 *   #/nexus[/following|sharing]  #/send  #/drive/<group|technique|library>/<id|all>[/upload]
 *   #/import  #/import/<group|root>  #/link/<t1.token>  #/search  #/more
 *   #/graph/<group|all>[/<technique to show>]  #/map/<technique>  #/qr/<technique>  #/youtube/<technique>  #/profile
 *   #/practice  #/session/new[/<yyyy-mm-dd>]  #/session/<entry>  #/ai[/<group> | /t/<technique> | /m/<media> | /practice | /profile]  #/ai-review  #/check/<Drive file id> (a tapped update notification)
 * A technique link's own fragment (#t1.…) and ?open=<package link> are accepted on arrival too.
 */
import { load, videosToCheck, fixStoredVideoLevels } from './library.js';
import { forget } from './media.js';
import { loadSubscriptions } from './subscriptions.js';
import { applyDocumentLanguage, t } from './i18n.js';
import { $main, trackRoute, nav, previousHash, getLeaveGuard, setLeaveGuard } from './ui.js';
import { h, fill, toast, infoDialog, confirmDialog } from './dom.js';
import { warnAtStartup } from './diagnostics.js';
import { renderGroup, renderSearch } from './views/library.js';
import { renderTechnique } from './views/technique.js';
import { renderTechniqueEditor, renderGroupEditor } from './views/editors.js';
import { renderImport, renderLink, renderAppOnly, setPendingLink } from './views/import.js';
import { renderNexus, renderSend, setPendingCheck } from './views/nexus.js';
import { syncNotifications } from './notify.js';
import { renderMore, renderProfile } from './views/more.js';
import { renderQr, renderYouTube } from './views/sharescreens.js';
import { renderDrive } from './views/drivescreen.js';
import { renderMap } from './views/map.js';
import { renderPractice } from './views/practice.js';
import { renderSession } from './views/session.js';
import { renderAskAi, renderAiReview, setPendingAnswer } from './views/askai.js';
import { parseAiReply } from './ai/reply.js';
import { renderGraph, leaveGraph, libraryLayout, lastGraphScope } from './graph/view.js';

/** Changes screen, asking first when the one being left has unsaved text. */
let asking = false;
async function onHashChange() {
  const guard = getLeaveGuard();
  if (guard && location.hash === guard.hash) return; // still there
  if (guard && guard.isDirty()) {
    if (asking) return;
    asking = true;
    const discard = await confirmDialog({
      title: t('practice.discardTitle'), ok: t('practice.discard'), cancel: t('practice.keepEditing'), danger: true,
    });
    asking = false;
    if (!discard) {
      // The address already changed, the screen didn't: undo a step back or a step forward, so
      // that Back still leads where it did.
      if (location.hash === previousHash()) history.pushState(null, '', guard.hash);
      else if (location.hash !== guard.hash) history.back();
      return;
    }
  }
  setLeaveGuard(null);
  route();
}

function route() {
  const hash = location.hash || '#/';

  // Links made by the app, arriving here directly.
  const token = /^#(t1\.[A-Za-z0-9_-]+)/.exec(hash);
  if (token) { nav(`/link/${token[1]}`, { replace: true }); return; }
  if (/^#s1\./.test(hash)) { renderAppOnly('send'); return; }
  if (/^#d1\./.test(hash)) { setPendingLink(location.href); nav('/import', { replace: true }); return; }

  trackRoute();
  leaveGraph();
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  window.scrollTo(0, 0);
  const [a, b, c, d] = parts;
  try {
    // The Library tab opens the way it was last looked at: list or graph.
    if (!a) return libraryLayout() === 'GRAPH' ? renderGraph(lastGraphScope() || 'all') : renderGroup(null);
    if (a === 'graph') return renderGraph(b || 'all', c || null);
    if (a === 'map' && b) return renderMap(b);
    if (a === 'g' && b && c === 'edit') return renderGroupEditor({ id: b });
    if (a === 'g' && b) return renderGroup(b);
    if (a === 't' && b && c === 'edit') return renderTechniqueEditor({ id: b });
    if (a === 't' && b) return renderTechnique(b);
    if (a === 'new' && b === 't') return renderTechniqueEditor({ inGroup: c || 'root' });
    if (a === 'new' && b === 'g') return renderGroupEditor({ inGroup: c || 'root' });
    if (a === 'import') return renderImport(b || null);
    if (a === 'nexus') return renderNexus(b || null);
    if (a === 'send') return renderSend();
    if (a === 'check' && b) { setPendingCheck(b); return nav('/nexus', { replace: true }); }
    if (a === 'link' && b) return renderLink(b);
    if (a === 'search') return renderSearch();
    if (a === 'more') return renderMore();
    if (a === 'profile') return renderProfile();
    if (a === 'practice') return renderPractice();
    if (a === 'session' && b === 'new') return renderSession({ day: c || null });
    if (a === 'session' && b) return renderSession({ id: b });
    if (a === 'ai') return renderAskAi(b || null, c || null);
    if (a === 'ai-review') return renderAiReview();
    if (a === 'qr' && b) return renderQr(b);
    if (a === 'drive' && b) return renderDrive(b, c || null, d || null);
    if (a === 'youtube' && b) return renderYouTube(b);
    return nav('/', { replace: true });
  } catch (e) {
    console.error(e);
    fill($main(), h('div', { class: 'card error-box' }, h('p', {}, (e && e.message) || String(e))));
  }
}

async function boot() {
  applyDocumentLanguage();
  try {
    await load();
    await loadSubscriptions();
  } catch (e) {
    fill($main(), h('div', { class: 'card error-box' },
      h('h2', {}, t('boot.noStorageTitle')),
      h('p', {}, t('boot.noStorageBody')),
      h('p', { class: 'small muted' }, (e && e.message) || String(e))));
    return;
  }

  // Once, before anything shows a video: relabel stored videos whose H.264 level iPhones refuse.
  if (videosToCheck().length) {
    const note = h('p', { class: 'loading' });
    fill($main(), note);
    const { fixed, failed } = await fixStoredVideoLevels((done, total) => { note.textContent = t('boot.checkingVideos', { done, total }); })
      .catch(() => ({ fixed: [], failed: [] }));
    const all = [...fixed, ...failed];
    if (all.length) {
      forget(all.map((m) => m.oldBlobKey));
      try {
        localStorage.setItem('jn.levelFix', JSON.stringify({
          at: new Date().toISOString(), count: all.length, from: all[0].from, to: all[0].to,
          stored: fixed.length, stillWrong: failed.length, storedLevel: all[0].stored,
        }));
      } catch { /* private mode */ }
    }
  }

  // ?open=<package link>: hand it to the import screen and drop it from the address.
  const params = new URLSearchParams(location.search);
  const open = params.get('open');
  if (open) {
    setPendingLink(open);
    history.replaceState(null, '', `${location.pathname}#/import`);
  }

  // An AI's answer shared to the installed web app (Android: manifest share_target).
  const shared = ['title', 'text', 'url'].map((k) => params.get(k)).filter(Boolean).join('\n');
  if (!open && shared) {
    const found = parseAiReply(shared);
    if (found) setPendingAnswer(shared);
    history.replaceState(null, '', `${location.pathname}${found ? '#/ai-review' : '#/'}`);
    if (!found) setTimeout(() => toast(t('ai.nothingFound'), 4500), 300);
  }

  window.addEventListener('hashchange', onHashChange);
  route();
  registerServiceWorker();
  syncNotifications();
  warnAtStartup((warning) => {
    const close = infoDialog(warning,
      h('div', { class: 'dialog-actions' },
        h('button', { class: 'btn tonal', type: 'button', onclick: () => { close(); nav('/more'); } }, t('diag.details')),
        h('button', { class: 'btn', type: 'button', onclick: () => close() }, t('common.close'))));
  }).catch(() => { /* a bonus, never in the way */ });
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || location.protocol === 'file:') return;
  navigator.serviceWorker.register('sw.js').then((reg) => {
    reg.addEventListener('updatefound', () => {
      const worker = reg.installing;
      if (!worker) return;
      worker.addEventListener('statechange', () => {
        // A new version finished installing while an old one controls the page.
        if (worker.state === 'installed' && navigator.serviceWorker.controller) {
          const bar = document.getElementById('update');
          bar.hidden = false;
          bar.replaceChildren(
            h('span', {}, t('boot.updateReady')),
            h('button', { class: 'text-btn', type: 'button', onclick: () => worker.postMessage('skipWaiting') }, t('boot.updateNow')));
        }
      });
    });
  }).catch(() => { /* offline support is a bonus */ });
  // A tapped update notification while the app is already open (sw.js focuses this window).
  navigator.serviceWorker.addEventListener('message', (e) => {
    const d = e.data;
    if (d && d.type === 'syllabus-check' && typeof d.fileId === 'string') nav(`/check/${encodeURIComponent(d.fileId)}`);
  });
  // Reload only when a NEW version takes over, not when the first one starts controlling the page.
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloading || !hadController) return;
    reloading = true;
    location.reload();
  });
}

window.addEventListener('unhandledrejection', (e) => {
  console.error(e.reason);
  toast(String((e.reason && e.reason.message) || e.reason), 6000);
});

boot();
