/**
 * The emblem unwinding into thin strands, as in the Android app (EmblemSpiral.tsx, SpiralFabMenu.tsx,
 * LaunchOverlay.tsx): one continuous deformation of the logo itself, drawn with WebGL. Progress 1 is
 * the intact emblem, SPIRAL_OPEN the strands held around an open menu, 0 the outermost strands the
 * launch starts from. Without WebGL, or with reduced motion, the menu and the launch just fade.
 */
import { h, icon } from './dom.js';

/** Lengths inside the shader are in units: the emblem's texture box is this many wide. */
const EMBLEM_UNITS = 70;
const SPIRAL_OPEN = 0.34;
/** How far from the centre the strands reach at SPIRAL_OPEN, in units. */
const SPIRAL_OPEN_REACH = 254;

const VERTEX = 'attribute vec2 a; void main() { gl_Position = vec4(a, 0.0, 1.0); }';
const FRAGMENT = `
precision highp float;
uniform sampler2D logo;
uniform vec2 center;
uniform float height;
uniform float unit;
uniform float t;

float ease(float x) { x = clamp(x, 0.0, 1.0); return x * x * (3.0 - 2.0 * x); }

void main() {
  vec2 d = (vec2(gl_FragCoord.x, height - gl_FragCoord.y) - center) / unit;
  float r = length(d);
  float w = 1.0 - ease(t);
  float spread = 202.0 * w * w * w;
  float scale = 1.0 + 5.5 * w;
  float rr = (r - spread) / scale;
  if (rr <= 0.0 || rr > 33.0) { gl_FragColor = vec4(0.0); return; }

  float b = atan(d.y, d.x) - 12.56 * w;
  float ang = b - 0.365 * w * (rr - 9.0) - 0.13 * w * sin(0.62 * rr + 3.0 * b + 5.0 * w);

  float threads = 1.0 - ease((t - 0.33) / 0.57);
  float strand = ang * 12.0 + 1.1 * sin(ang * 3.0 + 0.55 * rr + 3.0 * w);
  float fine = 0.5 + 0.5 * cos(strand);
  float fiber = 1.0 - threads + threads * (0.028 + 0.972 * pow(fine, 6.0));
  fiber *= smoothstep(0.045, 0.075, fiber);

  vec2 uv = 0.5 + rr / 70.0 * vec2(cos(ang), sin(ang));
  float fade = ease(rr / (0.001 + 4.0 * w)) * ease((33.0 - rr) / 3.0);
  gl_FragColor = texture2D(logo, uv) * (fade * fiber * ease(t / 0.12));
}`;

const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const clamp01 = (x) => Math.max(0, Math.min(1, x));

const images = {};
/** size: 'large' (the launch) or 'small' (the button). */
function emblemImage(size) {
  images[size] ||= (async () => {
    const img = new Image();
    img.src = `icons/emblem-${size}.webp`;
    await img.decode();
    return img;
  })().catch((e) => { delete images[size]; throw e; });
  return images[size];
}

/** A canvas that draws the spiral: { canvas, resize, draw, lost, dispose }, or null without WebGL. */
function createPainter(image, textureSize) {
  const canvas = h('canvas', { 'aria-hidden': 'true' });
  const gl = canvas.getContext('webgl', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false });
  if (!gl) return null;
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const a = gl.getAttribLocation(program, 'a');
  gl.enableVertexAttribArray(a);
  gl.vertexAttribPointer(a, 2, gl.FLOAT, false, 0, 0);

  // Smaller copies (mipmaps) keep the small emblem smooth; they need a power-of-two texture.
  const square = h('canvas', { width: textureSize, height: textureSize });
  square.getContext('2d').drawImage(image, 0, 0, textureSize, textureSize);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, square);
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const at = (name) => gl.getUniformLocation(program, name);
  const [uCenter, uHeight, uUnit, uT] = [at('center'), at('height'), at('unit'), at('t')];
  let ratio = 1;

  return {
    canvas,
    resize(width, height) {
      ratio = Math.min(3, window.devicePixelRatio || 1);
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      Object.assign(canvas.style, { width: `${width}px`, height: `${height}px` });
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform1f(uHeight, canvas.height);
    },
    /** cx, cy, boxSize in CSS pixels; `shrink` draws strands further out smaller, to fit the screen. */
    draw(progress, cx, cy, boxSize, shrink = 0) {
      const t = clamp01(progress);
      const w = 1 - t * t * (3 - 2 * t);
      gl.uniform2f(uCenter, cx * ratio, cy * ratio);
      gl.uniform1f(uUnit, (boxSize * ratio) / EMBLEM_UNITS / (1 + shrink * w));
      gl.uniform1f(uT, t);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    lost: () => gl.isContextLost(),
    dispose() {
      canvas.remove();
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    },
  };
}

// --- the floating button ------------------------------------------------------------------------

const FAB = 56;
const EDGE = 16;
const BOX = 54;
const OPEN_MS = 340;
const CLOSE_MS = 420;
const REACH = Math.ceil((SPIRAL_OPEN_REACH * BOX) / EMBLEM_UNITS);
const CANVAS = REACH + FAB / 2 + EDGE;

/** One painter for every button: browsers allow only a few WebGL contexts at a time. */
let painter = null;
let noPainter = false;
async function fabPainter() {
  if (painter && painter.lost()) { painter.dispose(); painter = null; }
  if (!painter && !noPainter) {
    const image = await emblemImage('small').catch(() => null);
    if (!image) return null; // offline before it was cached: tried again next time
    painter ||= createPainter(image, 256);
    if (!painter) noPainter = true;
  }
  return painter;
}

/**
 * The floating button of the Library and Nexus. Opening it unwinds the emblem into strands that stay
 * around the × while the actions show; closing winds them back. Put it last in #main.
 * rest: what the closed button shows, 'plus' or 'emblem'. actions: [{ label, icon, onSelect }].
 */
export function spiralFab({ rest, openLabel, closeLabel, actions }) {
  const plus = rest === 'plus';
  let expanded = false;
  let progress = 1;
  let run = 0; // the latest animation; an older one stops

  emblemImage('small').catch(() => {});
  const restLayer = h('span', { class: 'fab-layer' },
    plus ? icon('add', 26) : h('img', { src: 'icons/emblem-small.webp', alt: '', width: BOX, height: BOX }));
  const button = h('button', { class: 'fab-main', type: 'button', onclick: () => set(!expanded) },
    restLayer, h('span', { class: 'fab-layer fab-close' }, icon('close', 26)));
  const strands = h('div', { class: 'fab-strands', style: { width: `${CANVAS}px`, height: `${CANVAS}px` } });
  // Always there, invisible and out of reach while closed (as in the app).
  const pills = h('div', { class: 'fab-actions' }, actions.map((it) =>
    h('button', { class: 'fab-pill', type: 'button', onclick: () => { set(false); it.onSelect(); } }, icon(it.icon, 20), h('span', {}, it.label))));
  const root = h('div', { class: `spiral-fab ${plus ? 'plus' : 'emblem'}` },
    h('div', { class: 'fab-scrim', onclick: () => set(false) }), button, strands, pills);

  const label = () => {
    button.setAttribute('aria-expanded', String(expanded));
    button.setAttribute('aria-label', expanded ? closeLabel : openLabel);
    button.title = expanded ? closeLabel : openLabel;
    pills.inert = !expanded;
  };
  const onKey = (e) => {
    if (!root.isConnected) document.removeEventListener('keydown', onKey);
    else if (e.key === 'Escape') { set(false); button.focus(); }
  };

  /** The + turns into the emblem at the very start; the emblem button swaps its picture for the canvas. */
  const show = (drawing) => {
    const strandsOpacity = !drawing ? 0 : plus ? clamp01((1 - progress) / 0.14) : progress > 0.995 ? 0 : 1;
    strands.style.opacity = strandsOpacity;
    restLayer.style.opacity = drawing ? 1 - strandsOpacity : expanded ? 0 : 1;
  };

  function set(next) {
    if (next === expanded) return;
    expanded = next;
    root.classList.toggle('open', expanded);
    label();
    document.removeEventListener('keydown', onKey);
    if (expanded) document.addEventListener('keydown', onKey);
    animate();
  }

  async function animate() {
    const mine = ++run;
    const p = reducedMotion() ? null : await fabPainter();
    if (mine !== run || !root.isConnected) return;
    if (!p) { progress = expanded ? SPIRAL_OPEN : 1; show(false); return; }
    if (p.canvas.parentNode !== strands) { p.resize(CANVAS, CANVAS); strands.replaceChildren(p.canvas); }
    const cx = getComputedStyle(root).direction === 'rtl' ? CANVAS - REACH : REACH;
    const from = progress;
    const to = expanded ? SPIRAL_OPEN : 1;
    const ms = expanded ? OPEN_MS : CLOSE_MS;
    let start = null;
    const frame = (now) => {
      if (mine !== run || !root.isConnected) return;
      start ??= now;
      const k = clamp01((now - start) / ms);
      progress = from + (to - from) * k;
      p.draw(progress, cx, REACH, BOX);
      show(true);
      if (k < 1) requestAnimationFrame(frame);
      else if (!expanded) strands.replaceChildren();
    };
    requestAnimationFrame(frame);
  }

  label();
  return root;
}

// --- the launch ------------------------------------------------------------------------------------

/** 780 ms in all, as in the app: opening must stay quick. */
const START_MS = 130;
const SPIRAL_MS = 430;
const FADE_MS = 220;
/** A slow connection skips the animation instead of holding the page. */
const IMAGE_WAIT_MS = 700;

/** Over index.html's #launch cover: the strands wind in, become the emblem, and fade out. */
export async function playLaunch(cover) {
  const began = performance.now();
  const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  let p = null;
  if (!reducedMotion()) {
    const image = await Promise.race([emblemImage('large').catch(() => null), wait(IMAGE_WAIT_MS)]);
    if (image) p = createPainter(image, 1024);
  }
  if (p) {
    const width = window.innerWidth;
    const height = window.innerHeight;
    p.resize(width, height);
    cover.append(p.canvas);
    await wait(START_MS - (performance.now() - began));
    // The mark's width in the app, kept to a phone's size on a big screen.
    const box = Math.min(width, height, 480) * ((0.92 * 816) / 1024);
    await Promise.race([wait(SPIRAL_MS + 400), new Promise((resolve) => {
      let start = null;
      const frame = (now) => {
        start ??= now;
        const k = clamp01((now - start) / SPIRAL_MS);
        p.draw(k, width / 2, height / 2, box, 4.3);
        if (k < 1) requestAnimationFrame(frame); else resolve();
      };
      requestAnimationFrame(frame);
    })]);
  }
  cover.classList.add('done');
  await wait(FADE_MS + 20); // a timer, not transitionend: the cover must go whatever happens
  cover.remove();
  if (p) p.dispose();
}
