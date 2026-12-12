/**
 * Full-screen media viewer with the app's study tools: speed (1× → 0.5× → 0.25×), mirror, an
 * A-B loop (tap once for the start, again for the end, again to clear) and markers: moments on a
 * video with a note, shown as dots on the seek bar and as chips (tap = jump there); a marker's
 * note shows over the picture for a moment as the clip passes it. Same data as the app's markers
 * (media row `markers`, packages' media `markers`). A subscribed syllabus's markers are read-only.
 *
 * The controls are our own rather than the browser's: mirroring flips only the picture, and the
 * native controls would be flipped with it (the app hit the same thing — MirroredControls).
 * Speed and mirror carry over between clips; a loop belongs to the clip it was set on.
 */
import { h, icon, iconButton, sheet, fill } from './dom.js';
import { t, isRtl } from './i18n.js';
import { urlFor, pin, unpin, withPlayFallback, retryImageFromMemory } from './media.js';
import { lib, commit, uuid } from './library.js';
import { lockOfTechnique } from './subscriptions.js';
import { cleanMarkers, MARKER_NOTE_MAX } from './markers.js';
import { recordPlayError, storageHealth, healthWarning } from './diagnostics.js';

const SPEEDS = [1, 0.5, 0.25];

function fmt(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const s = Math.floor(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

let current = null;

/**
 * items: [{ media, title? }]. options.playlist: advance to the next clip when one ends.
 */
export function openPlayer(items, startIndex = 0, options = {}) {
  if (current) current.close(true);
  if (!items.length) return;

  const state = { index: Math.max(0, Math.min(startIndex, items.length - 1)), speed: 1, mirrored: false, loop: null };
  const pinnedKeys = new Set();

  const caption = h('span', { class: 'pl-caption', dir: 'auto' });
  // Ask AI about the item on screen ("this video"). The player's own history entry becomes the
  // Ask AI page, so Back from there returns to where the player was opened.
  const askAiBtn = iconButton('sparkle', t('ai.title'), () => {
    const id = liveMedia().id;
    close(true);
    location.replace(`#/ai/m/${encodeURIComponent(id)}`);
  });
  const prevBtn = iconButton('prev', t('player.previous'), () => go(-1));
  const nextBtn = iconButton('next', t('player.next'), () => go(1));
  const stage = h('div', { class: 'pl-stage' });

  const playBtn = h('button', { class: 'icon-btn', type: 'button', 'aria-label': t('player.play'), onclick: () => togglePlay() }, icon('play'));
  const timeNow = h('span', { class: 'pl-time' }, '0:00');
  const timeEnd = h('span', { class: 'pl-time' }, '0:00');
  const seek = h('input', { type: 'range', class: 'pl-seek', min: 0, max: 1000, value: 0, step: 1, 'aria-label': t('player.seek') });
  const loopMarks = h('div', { class: 'pl-loopmarks' });
  const seekWrap = h('div', { class: 'pl-seekwrap' }, loopMarks, seek);
  const speedBtn = h('button', { class: 'pl-chip', type: 'button', onclick: () => cycleSpeed() }, '1×');
  const mirrorBtn = h('button', { class: 'pl-chip', type: 'button', 'aria-pressed': 'false', onclick: () => toggleMirror() }, icon('mirror', 18), t('player.mirror'));
  const loopBtn = h('button', { class: 'pl-chip', type: 'button', onclick: () => tapLoop() }, icon('loop', 18), h('span', {}, t('player.loop')));
  const markersBtn = h('button', { class: 'pl-chip', type: 'button', 'aria-label': t('player.markers'), onclick: () => { markersOpen = !markersShown(); drawMarkers(); } });
  const markerDots = h('div', { class: 'pl-markerdots' });
  seekWrap.append(markerDots);
  const markerRow = h('div', { class: 'pl-row pl-markers' });
  const noteBubble = h('div', { class: 'pl-note', hidden: true });
  const videoBar = h('div', { class: 'pl-controls' },
    h('div', { class: 'pl-row' }, playBtn, timeNow, seekWrap, timeEnd),
    h('div', { class: 'pl-row pl-study' }, speedBtn, mirrorBtn, loopBtn, markersBtn),
    markerRow);

  const root = h('div', { class: 'player', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('player.title') },
    h('div', { class: 'pl-bar' }, iconButton('close', t('common.close'), () => close()), caption, h('span', { class: 'spacer' }), askAiBtn, prevBtn, nextBtn),
    h('div', { class: 'pl-stagewrap' }, stage, noteBubble),
    videoBar);
  document.body.append(root);
  document.body.classList.add('no-scroll');

  let video = null;
  let raf = 0;
  let seeking = false;
  // Markers strip: null = follow the clip (open when it has markers), else what the user chose.
  let markersOpen = null;

  // --- markers ---------------------------------------------------------------------------------
  /** The live row of the item on screen (items may hold a copy from before an edit). */
  const liveMedia = () => { const m = items[state.index].media; return lib.media.get(m.id) || m; };
  const markersNow = () => (liveMedia().type === 'VIDEO' ? cleanMarkers(liveMedia().markers) : []);
  const canEditMarkers = () => { const m = liveMedia(); return lib.media.has(m.id) && !lockOfTechnique(m.techniqueId); };
  const markersShown = () => (markersOpen == null ? markersNow().length > 0 : markersOpen);

  async function saveMarkers(list) {
    const row = lib.media.get(liveMedia().id);
    if (!row) return;
    await commit({ media: [{ ...row, markers: cleanMarkers(list) }] });
    drawMarkers();
  }

  function seekTo(ms) {
    if (!video) return;
    video.currentTime = ms / 1000;
    tickLoop();
  }

  function drawMarkers() {
    const list = markersNow();
    fill(markersBtn, icon(list.length ? 'bookmark' : 'bookmarkOutline', 18), list.length ? h('span', {}, String(list.length)) : null);
    const open = markersShown();
    markersBtn.classList.toggle('on', open);
    markersBtn.setAttribute('aria-expanded', String(open));
    markerDots.replaceChildren();
    const d = video && video.duration;
    if (d) {
      for (const m of list) {
        markerDots.append(h('button', {
          class: 'pl-dot', type: 'button', style: { left: `${Math.min(100, (m.timeMs / 1000 / d) * 100)}%` },
          'aria-label': t('player.markerJump', { time: fmt(m.timeMs / 1000) }), onclick: () => seekTo(m.timeMs),
        }));
      }
    }
    markerRow.hidden = !open;
    updateNote();
    if (!open) return;
    const editable = canEditMarkers();
    fill(markerRow,
      editable ? h('button', { class: 'pl-chip on', type: 'button', onclick: addMarker }, icon('add', 18), t('player.markerAdd')) : null,
      list.length === 0 ? h('span', { class: 'pl-hint' }, editable ? t('player.markersEmpty') : t('player.markersNone')) : null,
      ...list.map((m) => h('span', { class: 'pl-chip pl-mchip' },
        h('button', { class: 'pl-mjump', type: 'button', onclick: () => seekTo(m.timeMs) },
          h('b', {}, fmt(m.timeMs / 1000)), m.note ? h('span', { dir: 'auto' }, m.note.length > 28 ? `${m.note.slice(0, 27)}…` : m.note) : null),
        h('button', { class: 'pl-mmore', type: 'button', 'aria-label': t('player.markerOptions'), onclick: () => editMarker(m, false) }, icon('more', 16)))));
  }

  /** The note of the marker just passed, for ~3 s of clip time (less when slowed down). */
  function updateNote() {
    const list = markersNow();
    if (!video || !list.length) { noteBubble.hidden = true; return; }
    const now = video.currentTime * 1000;
    const windowMs = Math.max(800, 3000 * state.speed);
    let found = null;
    for (const m of list) { if (m.timeMs <= now + 50) found = m; else break; }
    const show = !!(found && found.note && now - found.timeMs <= windowMs);
    if (show && noteBubble.dataset.id !== found.id) {
      noteBubble.replaceChildren(icon('bookmark', 16), h('span', { dir: 'auto' }, found.note));
      noteBubble.dataset.id = found.id;
    }
    if (!show) noteBubble.dataset.id = '';
    noteBubble.hidden = !show;
  }

  function addMarker() {
    if (!video) return;
    video.pause();
    editMarker({ id: uuid(), timeMs: Math.round(video.currentTime * 1000), note: '' }, true);
  }

  function editMarker(marker, isNew) {
    const editable = canEditMarkers();
    let timeMs = marker.timeMs;
    let close;
    const title = h('h2', {}, t('player.markerAt', { time: fmt(timeMs / 1000) }));
    const note = editable
      ? h('textarea', { class: 'field', rows: 3, maxlength: MARKER_NOTE_MAX, dir: 'auto', placeholder: t('player.markerNoteHint'), 'aria-label': t('player.markerNote') })
      : h('p', { dir: 'auto' }, marker.note || t('player.markerNoNote'));
    if (editable) note.value = marker.note;
    const list = markersNow();
    const loopFrom = isNew ? null : h('button', { class: 'btn tonal', type: 'button', onclick: () => {
      const next = list.find((x) => x.timeMs > marker.timeMs + 200);
      const end = next ? next.timeMs / 1000 : video && video.duration ? video.duration : null;
      close();
      if (!video || end == null || end - marker.timeMs / 1000 < 0.3) return;
      state.loop = { start: marker.timeMs / 1000, end };
      video.currentTime = state.loop.start;
      video.play().catch(() => {});
      applyStudy();
    } }, icon('loop', 18), t('player.markerLoop'));
    const nowMs = video ? Math.round(video.currentTime * 1000) : timeMs;
    const moveBtn = !isNew && editable && Math.abs(nowMs - timeMs) >= 100
      ? h('button', { class: 'text-btn', type: 'button', onclick: () => {
        timeMs = nowMs;
        title.textContent = t('player.markerAt', { time: fmt(timeMs / 1000) });
        moveBtn.remove();
      } }, t('player.markerMoveHere', { time: fmt(nowMs / 1000) }))
      : null;
    const actions = editable
      ? [
        isNew ? null : h('button', { class: 'btn tonal', type: 'button', onclick: async () => { close(); await saveMarkers(markersNow().filter((x) => x.id !== marker.id)); } }, t('common.delete')),
        h('button', { class: 'btn tonal', type: 'button', onclick: () => close() }, t('common.cancel')),
        h('button', { class: 'btn', type: 'button', onclick: async () => {
          close();
          await saveMarkers([...markersNow().filter((x) => x.id !== marker.id), { id: marker.id, timeMs, note: note.value.trim() }]);
        } }, t('common.save'))]
      : [h('button', { class: 'btn tonal', type: 'button', onclick: () => close() }, t('common.close'))];
    const content = h('div', { class: 'dialog' }, title, note,
      loopFrom || moveBtn ? h('div', { class: 'stack', style: { marginTop: '10px' } }, loopFrom, moveBtn) : null,
      h('div', { class: 'dialog-actions' }, ...actions));
    close = sheet(content);
    // The player covers the page's dialog layer; lift this one above it.
    const wrap = content.closest('.sheet-wrap');
    if (wrap) wrap.style.zIndex = '76';
    if (editable && isNew) setTimeout(() => note.focus(), 50);
  }

  function setPlayIcon() {
    const playing = video && !video.paused && !video.ended;
    playBtn.replaceChildren(icon(playing ? 'pause' : 'play'));
    playBtn.setAttribute('aria-label', playing ? t('player.pause') : t('player.play'));
  }

  function togglePlay() {
    if (!video) return;
    if (video.paused || video.ended) video.play().catch(() => {});
    else video.pause();
  }

  function cycleSpeed() {
    state.speed = SPEEDS[(SPEEDS.indexOf(state.speed) + 1) % SPEEDS.length];
    applyStudy();
  }

  function toggleMirror() {
    state.mirrored = !state.mirrored;
    applyStudy();
  }

  function tapLoop() {
    if (!video) return;
    const now = video.currentTime;
    if (state.loop == null) state.loop = { start: now, end: null };
    else if (state.loop.end == null) {
      if (Math.abs(now - state.loop.start) < 0.3) return; // same moment twice: wait for a real end
      state.loop = { start: Math.min(now, state.loop.start), end: Math.max(now, state.loop.start) };
      video.currentTime = state.loop.start;
      video.play().catch(() => {});
    } else state.loop = null;
    applyStudy();
  }

  function applyStudy() {
    speedBtn.textContent = `${state.speed}×`;
    speedBtn.classList.toggle('on', state.speed !== 1);
    mirrorBtn.classList.toggle('on', state.mirrored);
    mirrorBtn.setAttribute('aria-pressed', String(state.mirrored));
    const label = state.loop == null ? t('player.loop') : state.loop.end == null ? t('player.loopEnd') : t('player.loopClear');
    loopBtn.lastChild.textContent = label;
    loopBtn.classList.toggle('on', state.loop != null);
    if (video) {
      video.playbackRate = state.speed;
      video.defaultPlaybackRate = state.speed;
      video.style.transform = state.mirrored ? 'scaleX(-1)' : '';
    }
    drawLoopMarks();
    drawMarkers();
  }

  function drawLoopMarks() {
    loopMarks.replaceChildren();
    if (!video || !state.loop || !video.duration) return;
    const d = video.duration;
    const a = (state.loop.start / d) * 100;
    if (state.loop.end == null) {
      loopMarks.append(h('i', { class: 'pl-mark', style: { left: `${a}%` } }));
    } else {
      const b = (state.loop.end / d) * 100;
      loopMarks.append(h('i', { class: 'pl-range', style: { left: `${a}%`, width: `${Math.max(0.5, b - a)}%` } }));
    }
  }

  function tickLoop() {
    raf = 0;
    if (!video) return;
    if (state.loop && state.loop.end != null && video.currentTime >= state.loop.end) {
      video.currentTime = state.loop.start;
    }
    if (!seeking && video.duration) seek.value = String(Math.round((video.currentTime / video.duration) * 1000));
    timeNow.textContent = fmt(video.currentTime);
    updateNote();
    if (!video.paused) raf = requestAnimationFrame(tickLoop);
  }

  seek.addEventListener('input', () => {
    seeking = true;
    if (video && video.duration) {
      video.currentTime = (Number(seek.value) / 1000) * video.duration;
      timeNow.textContent = fmt(video.currentTime);
    }
  });
  seek.addEventListener('change', () => { seeking = false; });

  async function show() {
    const item = items[state.index];
    const m = item.media;
    state.loop = null;
    caption.textContent = `${state.index + 1}/${items.length} · ${item.title || m.fileName}`;
    prevBtn.hidden = items.length < 2;
    nextBtn.hidden = items.length < 2;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    if (video) { video.pause(); video.removeAttribute('src'); video.replaceChildren(); video.load(); }
    video = null;
    stage.replaceChildren(h('p', { class: 'pl-msg' }, t('common.loading')));
    videoBar.hidden = m.type !== 'VIDEO';
    noteBubble.hidden = true;
    noteBubble.dataset.id = '';

    pin(m.blobKey);
    pinnedKeys.add(m.blobKey);
    const url = await urlFor(m.blobKey);
    if (items[state.index] !== item || !root.isConnected) return;
    if (!url) { stage.replaceChildren(h('p', { class: 'pl-msg' }, t('player.missing'))); return; }

    if (m.type === 'VIDEO') {
      video = h('video', { playsinline: true, autoplay: true, preload: 'auto' });
      video.setAttribute('playsinline', '');
      video.setAttribute('webkit-playsinline', '');
      video.addEventListener('loadedmetadata', () => {
        timeEnd.textContent = fmt(video.duration);
        applyStudy();
      });
      video.addEventListener('play', () => { setPlayIcon(); if (!raf) raf = requestAnimationFrame(tickLoop); });
      video.addEventListener('pause', setPlayIcon);
      video.addEventListener('timeupdate', () => { if (!raf) tickLoop(); });
      video.addEventListener('ended', () => {
        setPlayIcon();
        if (options.playlist && state.index < items.length - 1) go(1);
      });
      const v = video;
      const cantPlay = (tried, firstError) => {
        if (video !== v) return;
        const code = recordPlayError(m, firstError || v.error, tried);
        const msg = h('div', { class: 'pl-msg' },
          h('p', {}, t('player.cantPlay')),
          h('p', { class: 'small muted', dir: 'ltr' }, t('diag.errorCode', { code })));
        stage.replaceChildren(msg);
        storageHealth().then(({ problem }) => { if (problem) msg.append(healthWarning(problem, { compact: true })); }).catch(() => {});
      };
      video.addEventListener('click', togglePlay);
      stage.replaceChildren(video);
      // The stored file's own URL first; if this browser won't load it, the other ways (media.js).
      const found = await withPlayFallback(video, m.blobKey, m.mimeType, { onGiveUp: cantPlay });
      if (video !== v) return;
      if (!found) { stage.replaceChildren(h('p', { class: 'pl-msg' }, t('player.missing'))); return; }
      applyStudy();
      setPlayIcon();
      // iOS refuses autoplay with sound once the tap that opened us is "used up": stay paused.
      video.play().catch(() => setPlayIcon());
    } else if (m.type === 'IMAGE') {
      const img = h('img', { alt: m.fileName });
      retryImageFromMemory(img, m.blobKey);
      img.src = url;
      stage.replaceChildren(img);
    } else {
      stage.replaceChildren(h('div', { class: 'pl-doc' },
        icon('doc', 48),
        h('p', {}, m.fileName),
        h('a', { class: 'btn', href: url, download: m.fileName, target: '_blank', rel: 'noopener' }, t('player.openFile'))));
    }
  }

  function go(step) {
    if (items.length < 2) return;
    state.index = (state.index + step + items.length) % items.length;
    show();
  }

  // Swipe between items (outside the seek bar).
  let touch = null;
  stage.addEventListener('touchstart', (e) => {
    if (e.touches.length === 1) touch = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  }, { passive: true });
  stage.addEventListener('touchend', (e) => {
    if (!touch) return;
    const dx = e.changedTouches[0].clientX - touch.x;
    const dy = e.changedTouches[0].clientY - touch.y;
    touch = null;
    // Swiping toward the start of the line brings the next item (from the right in Hebrew).
    if (Math.abs(dx) > 70 && Math.abs(dx) > Math.abs(dy) * 1.5) go((dx < 0) !== isRtl ? 1 : -1);
  });

  const onKey = (e) => {
    // Keys typed into a marker's note (or any dialog over the player) are not player shortcuts.
    if (e.target instanceof Element && e.target.closest('.sheet-wrap, input, textarea')) return;
    if (document.querySelector('#overlay .sheet-wrap')) return;
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowLeft') go(isRtl ? 1 : -1);
    else if (e.key === 'ArrowRight') go(isRtl ? -1 : 1);
    else if (e.key === ' ' && video) { e.preventDefault(); togglePlay(); }
  };
  document.addEventListener('keydown', onKey);

  // The back gesture / button closes the player instead of leaving the page.
  history.pushState({ player: true }, '');
  const onPop = () => close(true);
  window.addEventListener('popstate', onPop);

  function close(fromHistory) {
    if (!root.isConnected) return;
    if (raf) cancelAnimationFrame(raf);
    if (video) { video.pause(); video.removeAttribute('src'); video.replaceChildren(); video.load(); }
    root.remove();
    document.body.classList.remove('no-scroll');
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('popstate', onPop);
    for (const k of pinnedKeys) unpin(k);
    current = null;
    if (!fromHistory && history.state && history.state.player) history.back();
  }

  current = { close };
  show();
  return current;
}
