import { h, icon, iconButton, menu, confirmDialog, toast, fill } from '../dom.js';
import { t, tn } from '../i18n.js';
import {
  lib, mediaOf, deleteTechnique, deleteMedia, reorderMedia, setFavorite, setCover,
  leadsTo, comesFrom, relatedOf, validGroupId,
} from '../library.js';
import { chrome, $main, nav, routes, techniqueHead, techniqueSections, section, techniqueRow, formatDuration } from '../ui.js';
import { urlFor, mediaThumb, mediaThumbUrl, thumbNode, coverFromImage, firstVideoOf, retryImageFromMemory } from '../media.js';
import { getBlob } from '../db.js';
import { openPlayer } from '../player.js';
import { shareExport } from '../share.js';
import { pickMedia, storePicked, ADD_KINDS } from '../addmedia.js';
import { lockOfTechnique } from '../subscriptions.js';
import { syllabusBanner } from '../ui.js';
import { practiceSection } from './practice.js';

/** Arrange mode is per technique and survives the re-render after each change. */
let arranging = null;

export function renderTechnique(id) {
  const x = lib.techniques.get(id);
  if (!x) { nav('/', { replace: true }); return; }
  if (arranging !== id) arranging = null;
  const media = mediaOf(id);
  const rerender = () => renderTechnique(id);
  const locked = lockOfTechnique(id);
  if (locked) arranging = null;

  const favBtn = iconButton(x.isFavorite ? 'star' : 'starOutline', x.isFavorite ? t('technique.unfavorite') : t('technique.favorite'), async () => {
    await setFavorite(id, !x.isFavorite);
    rerender();
  }, x.isFavorite ? 'fav-on' : '');

  chrome({
    title: x.name,
    back: routes.group(validGroupId(x.groupId)),
    tab: 'library',
    crumbs: validGroupId(x.groupId),
    crumbLeaf: x.name,
    actions: [
      locked ? null : favBtn,
      locked ? null : iconButton('edit', t('common.edit'), () => nav(`/t/${id}/edit`)),
      iconButton('sparkle', t('ai.title'), () => nav(`/ai/t/${id}`)),
      iconButton('more', t('common.more'), () => techniqueMenu(x)),
    ],
  });

  const items = media.map((m) => ({ media: m, title: x.name }));
  const openAt = (m) => openPlayer(items, media.indexOf(m));

  const parts = [locked ? syllabusBanner(locked) : null, hero(x, openAt), techniqueHead(x)];

  // Media
  const arrangeBtn = !locked && (media.length > 1 || (arranging && media.length))
    ? h('button', { class: `text-btn${arranging ? ' on' : ''}`, type: 'button', onclick: () => { arranging = arranging ? null : id; rerender(); } },
        arranging ? t('media.done') : t('media.arrange'))
    : null;
  const head = h('div', { class: 'section-head' }, h('h2', {}, media.length ? t('media.titleCount', { n: media.length }) : t('media.title')), h('span', { class: 'spacer' }), arrangeBtn);
  // As in the app: take a photo, record a video, or pick from the gallery or files.
  const addRow = h('div', { class: 'add-row' }, ADD_KINDS.map(({ kind, icon: name, label, iconOnly }) =>
    h('button', {
      class: 'pl-chip add-chip', type: 'button', 'aria-label': iconOnly ? t(label) : null, title: iconOnly ? t(label) : null,
      onclick: () => addMedia(x, rerender, kind),
    }, icon(name, 18), iconOnly ? null : t(label))));
  const grid = media.length
    ? h('div', { class: `media-grid${arranging ? ' arranging' : ''}` }, media.map((m, i) => mediaTile(x, m, i, media, openAt, rerender)))
    : null;
  const ytBtn = media.some((m) => m.type === 'VIDEO')
    ? h('a', { class: 'text-btn yt-link', href: `#/youtube/${id}` }, icon('youtube', 18), t('yt.title'))
    : null;
  parts.push(h('section', { class: 'section' }, head, locked ? null : addRow, ytBtn, grid,
    locked && !media.length ? h('p', { class: 'small muted' }, t('subs.noMedia')) : null));

  // Open to syllabus techniques too: the log is the user's own (practice.js carries it over updates).
  parts.push(practiceSection(x, rerender));

  parts.push(...techniqueSections(x));

  const next = leadsTo(x);
  const prev = comesFrom(x.id);
  const rel = relatedOf(x.id);
  if (next.length) parts.push(section(t('technique.leadsTo'), h('div', { class: 'list' }, next.map(techniqueRow))));
  if (prev.length) parts.push(section(t('technique.comesFrom'), h('div', { class: 'list' }, prev.map(techniqueRow))));
  if (rel.length) parts.push(section(t('technique.related'), h('div', { class: 'list' }, rel.map(techniqueRow))));
  parts.push(h('div', { class: 'row section connections' },
    h('a', { class: 'btn tonal', href: `#/map/${id}` }, icon('map', 18), t('technique.showOnMap')),
    h('a', { class: 'btn tonal', href: `#/graph/${validGroupId(x.groupId) || 'all'}/${id}` }, icon('graph', 18), t('technique.openInGraph'))));

  if (!locked && !x.description && !(x.steps || []).length && !x.notes && !(x.links || []).length) {
    parts.push(h('p', { class: 'muted small section' }, t('technique.noText'), ' ',
      h('a', { href: `#/t/${id}/edit` }, t('technique.addText'))));
  }
  fill($main(), ...parts);
}

function hero(x, openAt) {
  if (x.coverKey) {
    const img = h('img', { class: 'cover', alt: '' });
    retryImageFromMemory(img, x.coverKey);
    urlFor(x.coverKey).then((u) => { if (u) img.src = u; else img.remove(); });
    return img;
  }
  const v = firstVideoOf(x);
  if (!v) return null;
  const btn = h('button', { class: 'cover hero-video', type: 'button', 'aria-label': t('player.play'), onclick: () => openAt(v) },
    h('span', { class: 'hero-play' }, icon('play', 36)));
  mediaThumb(v).then((r) => { const n = thumbNode(r); if (n) btn.prepend(n); });
  return btn;
}

function mediaTile(x, m, index, all, openAt, rerender) {
  const tile = h('button', {
    class: `tile ${m.type === 'VIDEO' ? 'video' : 'other'}`, type: 'button', 'aria-label': m.fileName,
    onclick: () => { if (!document.querySelector('.media-grid.arranging')) openAt(m); },
  });
  if (m.type === 'IMAGE') {
    urlFor(m.blobKey).then((u) => {
      if (!u) return;
      const img = h('img', { alt: '', loading: 'lazy', decoding: 'async' });
      retryImageFromMemory(img, m.blobKey);
      img.src = u;
      tile.prepend(img);
    });
  } else if (m.type === 'VIDEO') {
    tile.append(h('span', { class: 'tile-icon' }, icon('play', 32)));
    mediaThumb(m).then((r) => {
      const n = thumbNode(r);
      if (!n) return;
      tile.querySelector('.tile-icon')?.remove();
      tile.prepend(n);
    });
    tile.append(h('span', { class: 'badge' }, icon('play', 12), formatDuration(m.durationMs) || t('media.video')));
  } else {
    tile.append(h('span', { class: 'doc' }, icon('doc', 28), h('br'), m.fileName));
  }
  if (document.querySelector('.media-grid.arranging') || arranging) {
    const move = async (step) => {
      const ids = all.map((a) => a.id);
      const j = index + step;
      if (j < 0 || j >= ids.length) return;
      [ids[index], ids[j]] = [ids[j], ids[index]];
      await reorderMedia(ids);
      rerender();
    };
    const tools = h('span', { class: 'tile-tools' },
      index > 0 ? toolBtn('prev', t('media.earlier'), () => move(-1)) : null,
      index < all.length - 1 ? toolBtn('next', t('media.later'), () => move(1)) : null,
      m.type === 'IMAGE' || m.type === 'VIDEO' ? toolBtn('image', t('media.setCover'), () => useAsCover(x, m, rerender)) : null,
      toolBtn('trash', t('common.delete'), async () => {
        const ok = await confirmDialog({ title: t('media.deleteTitle'), body: m.fileName, ok: t('common.delete'), cancel: t('common.cancel'), danger: true });
        if (!ok) return;
        await deleteMedia(m.id);
        rerender();
      }));
    tile.append(tools);
  }
  return tile;
}

function toolBtn(name, label, fn) {
  return h('span', {
    class: 'tool', role: 'button', tabindex: '0', 'aria-label': label, title: label,
    onclick: (e) => { e.stopPropagation(); fn(); },
    onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); fn(); } },
  }, icon(name, 18));
}

async function useAsCover(x, m, rerender) {
  try {
    let blob;
    if (m.type === 'IMAGE') blob = await coverFromImage(await getBlob(m.blobKey));
    else {
      if (!m.thumbKey) await mediaThumbUrl(m);
      const fresh = lib.media.get(m.id);
      blob = fresh && fresh.thumbKey ? await getBlob(fresh.thumbKey) : null;
    }
    if (!blob) { toast(t('media.coverFailed')); return; }
    await setCover('technique', x.id, blob);
    toast(t('media.coverSet'));
    rerender();
  } catch {
    toast(t('media.coverFailed'));
  }
}

export async function addMedia(x, rerender, kind = 'gallery') {
  const picked = await pickMedia(kind);
  if (!picked.length) return;
  await storePicked(x.id, picked);
  rerender();
}

function techniqueMenu(x) {
  const hasVideo = mediaOf(x.id).some((m) => m.type === 'VIDEO');
  menu(x.name, [
    hasVideo ? {
      label: t('library.playAll'), icon: 'play',
      onSelect: () => openPlayer(mediaOf(x.id).filter((m) => m.type === 'VIDEO').map((m) => ({ media: m, title: x.name })), 0, { playlist: true }),
    } : null,
    { label: t('drive.menu'), icon: 'drive', onSelect: () => nav(`/drive/technique/${x.id}`) },
    { label: t('qr.menu'), icon: 'qr', onSelect: () => nav(`/qr/${x.id}`) },
    hasVideo ? { label: t('yt.title'), icon: 'youtube', onSelect: () => nav(`/youtube/${x.id}`) } : null,
    { label: t('share.packageMedia'), icon: 'share', onSelect: () => shareExport({ kind: 'technique', id: x.id }, true) },
    { label: t('share.packageText'), icon: 'share', onSelect: () => shareExport({ kind: 'technique', id: x.id }, false) },
    x.coverKey && !lockOfTechnique(x.id) ? { label: t('media.removeCover'), icon: 'image', onSelect: async () => { await setCover('technique', x.id, null); renderTechnique(x.id); } } : null,
    lockOfTechnique(x.id) ? null : {
      label: t('common.delete'), icon: 'trash', danger: true,
      onSelect: async () => {
        const n = mediaOf(x.id).length;
        const ok = await confirmDialog({
          title: t('technique.deleteTitle', { name: x.name }),
          body: n ? tn('technique.deleteBodyMedia', n) : t('technique.deleteBody'),
          ok: t('common.delete'), cancel: t('common.cancel'), danger: true,
        });
        if (!ok) return;
        await deleteTechnique(x.id);
        toast(t('library.deleted'));
        nav(routes.group(validGroupId(x.groupId)), { replace: true });
      },
    },
  ]);
}
