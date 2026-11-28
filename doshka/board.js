import { getStroke } from './lib/freehand.mjs';
import { Room, PEER_PREFIX, loadRoomData, saveRoomData, blankRoom } from './room.js?v=3';

// =====================================================================
// Константи та стан
// =====================================================================
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const roomId = (new URLSearchParams(location.search).get('r') || '').toLowerCase();
if (!/^[a-z0-9]{4,16}$/.test(roomId)) location.replace('./');
const BOARD_URL = location.origin + location.pathname + '?r=' + roomId;
const GRID = 32;          // розмір клітинки у світових пікселях
const UNIT = GRID;        // одиниця на координатній площині
const EX = 0.45;          // 1ex у частках розміру шрифту (для MathJax)
const MIN_Z = 0.1, MAX_Z = 8;
const COLORS = ['#1e1e1e', '#1971c2', '#e03131', '#2f9e44', '#f08c00', '#7048e8'];
const SIZES = {
  pen: [2.5, 4.5, 8],
  marker: [14, 22, 34],
  shape: [2, 3.5, 6],
  text: [20, 30, 46],
  eraser: [8, 18, 40], // радіус у пікселях екрана
};
const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};

// ключ вчителя: з посилання (#k=...) або збережений раніше
let teacherKey = null;
{
  const m = location.hash.match(/k=([a-f0-9]+)/);
  if (m) {
    teacherKey = m[1];
    store.set('mb-key-' + roomId, teacherKey);
    history.replaceState(null, '', location.pathname + location.search);
  } else teacherKey = store.get('mb-key-' + roomId);
  try {
    const list = JSON.parse(store.get('mb-recent') || '[]').filter((x) => x !== roomId);
    list.unshift(roomId);
    store.set('mb-recent', JSON.stringify(list.slice(0, 8)));
  } catch {}
}

const S = {
  name: store.get('mb-name') || '',
  cid: null,
  teacher: false,
  locked: false,
  ready: false,
  users: [],
  objects: new Map(),   // id -> об'єкт
  pages: [],
  page: null,
  cam: { x: 0, y: 0, z: 1 },
  cams: {},             // камера для кожної сторінки
  tool: 'pen',
  shape: 'line',
  color: COLORS[0],
  sizeIdx: 1,
  selection: new Set(),
  follow: true,
  fingerMode: store.get('mb-finger') || 'auto', // auto | on | off
  holdShapes: store.get('mb-hold') !== 'off',     // утримання стилуса → рівна фігура
  scribbleErase: store.get('mb-scribble') !== 'off', // закреслення → стирання
  penSeen: false,
  drafts: new Map(),    // живі штрихи інших учасників
  lasers: new Map(),    // лазерні сліди
  draft: null,          // мій поточний об'єкт, що малюється
  lastTeacherView: null,
};

const canEdit = () => S.teacher || !S.locked;
const uid = () => S.cid + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const r1 = (v) => Math.round(v * 10) / 10;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// =====================================================================
// Полотно і камера
// =====================================================================
const canvas = $('#board');
const ctx = canvas.getContext('2d');
let W = 0, H = 0, DPR = 1;

function resize() {
  DPR = Math.min(window.devicePixelRatio || 1, 3);
  W = window.innerWidth; H = window.innerHeight;
  canvas.width = Math.round(W * DPR);
  canvas.height = Math.round(H * DPR);
  requestRender();
}
window.addEventListener('resize', resize);

const toWorld = (sx, sy) => ({ x: sx / S.cam.z + S.cam.x, y: sy / S.cam.z + S.cam.y });
const toScreen = (wx, wy) => ({ x: (wx - S.cam.x) * S.cam.z, y: (wy - S.cam.y) * S.cam.z });

function defaultCam() {
  return { x: -W / 2, y: -H / 2.6, z: 1 };
}

function zoomAt(sx, sy, nz) {
  nz = clamp(nz, MIN_Z, MAX_Z);
  const w = toWorld(sx, sy);
  S.cam.z = nz;
  S.cam.x = w.x - sx / nz;
  S.cam.y = w.y - sy / nz;
  camChanged();
}

function camChanged(byUser = true) {
  if (byUser && !S.teacher && S.follow && S.lastTeacherView) setFollow(false);
  $('#zoomLabel').textContent = Math.round(S.cam.z * 100) + '%';
  if (S.teacher) sendViewThrottled();
  positionSelMenu();
  requestRender();
}

// =====================================================================
// Математика: MathJax → SVG → зображення
// =====================================================================
let mathReady = !!(window.MathJax && window.MathJax.tex2svg);
window.addEventListener('mathjax-ready', () => {
  mathReady = true;
  mathCache.clear();
  requestRender();
  if (modalView === 'formula') updateMathPreview();
});
const mathCache = new Map();

function getMath(latex, color) {
  const key = latex + '\u0000' + color;
  let m = mathCache.get(key);
  if (m) return m;
  if (!mathReady) return null;
  m = { ready: false, w: 4, h: 2, img: new Image() };
  try {
    const node = window.MathJax.tex2svg(latex || '\\square', { display: true });
    const svg = node.querySelector('svg');
    m.w = parseFloat(svg.getAttribute('width')) || 4;   // в ex
    m.h = parseFloat(svg.getAttribute('height')) || 2;
    svg.setAttribute('width', m.w * 12 + 'px');
    svg.setAttribute('height', m.h * 12 + 'px');
    svg.setAttribute('style', 'color:' + color);
    svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    const str = new XMLSerializer().serializeToString(svg);
    m.img.onload = () => { m.ready = true; requestRender(); positionSelMenu(); };
    m.img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(str);
  } catch (e) {
    console.warn('MathJax', e);
  }
  mathCache.set(key, m);
  return m;
}

// =====================================================================
// Графіки функцій: безпечний розбір виразу
// =====================================================================
const FN = {
  sin: 'Math.sin', cos: 'Math.cos', tan: 'Math.tan', tg: 'Math.tan', ctg: 'F.ctg', cot: 'F.ctg',
  asin: 'Math.asin', acos: 'Math.acos', atan: 'Math.atan', arcsin: 'Math.asin', arccos: 'Math.acos',
  arctg: 'Math.atan', arctan: 'Math.atan', sqrt: 'Math.sqrt', cbrt: 'Math.cbrt', abs: 'Math.abs',
  ln: 'Math.log', lg: 'Math.log10', log: 'Math.log10', exp: 'Math.exp', floor: 'Math.floor',
  ceil: 'Math.ceil', round: 'Math.round', sign: 'Math.sign', sgn: 'Math.sign',
};
const CONST = { pi: 'Math.PI', e: 'Math.E', x: 'x' };
const NAMES = [...Object.keys(FN), ...Object.keys(CONST)].sort((a, b) => b.length - a.length);
const F_HELPERS = { ctg: (v) => 1 / Math.tan(v) };

function compileExpr(src) {
  let s = String(src).toLowerCase()
    .replace(/^\s*(y|f\s*\(\s*x\s*\))\s*=/, '')
    .replace(/[·×∙⋅]/g, '*').replace(/[:÷]/g, '/').replace(/[−–]/g, '-')
    .replace(/√/g, 'sqrt').replace(/π/g, 'pi').replace(/²/g, '^2').replace(/³/g, '^3')
    .replace(/,/g, '.').replace(/\*\*/g, '^').replace(/\s+/g, '');
  // |x| → abs(x)
  let open = false;
  s = s.replace(/\|/g, () => ((open = !open) ? 'abs(' : ')'));
  if (open) throw new Error('Незакритий модуль |…|');
  if (!s) throw new Error('Введіть вираз');
  if (!/^[0-9a-z+\-*/^().]*$/.test(s)) throw new Error('Недопустимі символи');

  // токенізація
  const toks = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/[0-9.]/.test(c)) {
      let j = i; while (j < s.length && /[0-9.]/.test(s[j])) j++;
      const num = s.slice(i, j);
      if (!/^(\d+\.?\d*|\.\d+)$/.test(num)) throw new Error('Невірне число: ' + num);
      toks.push({ k: 'num', v: num }); i = j;
    } else if (/[a-z]/.test(c)) {
      const name = NAMES.find((n) => s.startsWith(n, i));
      if (!name) throw new Error('Невідоме позначення біля «' + s.slice(i, i + 4) + '»');
      toks.push(FN[name] ? { k: 'fn', v: FN[name] } : { k: 'atom', v: CONST[name] });
      i += name.length;
    } else {
      toks.push({ k: c === '(' ? 'lp' : c === ')' ? 'rp' : 'op', v: c }); i++;
    }
  }
  // збирання JS з неявним множенням
  let out = '';
  let prev = null;
  let depth = 0;
  for (let t = 0; t < toks.length; t++) {
    const tk = toks[t];
    const valueEnd = prev && (prev.k === 'num' || prev.k === 'atom' || prev.k === 'rp');
    if (valueEnd && (tk.k === 'num' || tk.k === 'atom' || tk.k === 'fn' || tk.k === 'lp')) out += '*';
    if (tk.k === 'op') {
      if (tk.v === '^') out += '**';
      else if (tk.v === '-' && (!prev || prev.k === 'op' || prev.k === 'lp')) {
        out += prev && prev.v === '^' ? '-' : '-1*';
      } else if (tk.v === '+' && (!prev || prev.k === 'op' || prev.k === 'lp')) { /* унарний плюс */ }
      else out += tk.v;
    } else if (tk.k === 'fn') {
      const nx = toks[t + 1];
      if (nx && (nx.k === 'num' || nx.k === 'atom')) { // sin x → sin(x)
        out += tk.v + '(' + nx.v + ')'; t++; prev = { k: 'rp' }; continue;
      }
      out += tk.v;
    } else {
      if (tk.k === 'lp') depth++;
      if (tk.k === 'rp') { depth--; if (depth < 0) throw new Error('Зайва дужка «)»'); }
      out += tk.v;
    }
    prev = tk;
  }
  if (depth > 0) throw new Error('Не вистачає дужки «)»');
  let fn;
  try { fn = new Function('x', 'F', '"use strict";return (' + out + ');'); } catch { throw new Error('Помилка у виразі'); }
  const f = (x) => { try { return fn(x, F_HELPERS); } catch { return NaN; } };
  const test = f(1.2345);
  if (typeof test !== 'number') throw new Error('Помилка у виразі');
  return f;
}
const graphCache = new Map();
function graphFn(expr) {
  if (!graphCache.has(expr)) {
    let f = null;
    try { f = compileExpr(expr); } catch {}
    graphCache.set(expr, f);
  }
  return graphCache.get(expr);
}

// =====================================================================
// Геометрія об'єктів
// =====================================================================
const pathCache = new WeakMap();
const bboxCache = new WeakMap();
const measureCtx = document.createElement('canvas').getContext('2d');

function strokeOptions(o, last = true) {
  if (o.tool === 'marker') return { size: o.width, thinning: 0, smoothing: 0.5, streamline: 0.5, simulatePressure: false, last };
  return { size: o.width, thinning: o.pr ? 0.65 : 0.55, smoothing: 0.55, streamline: 0.4, simulatePressure: !o.pr, last,
    start: { taper: 0, cap: true }, end: { taper: 0, cap: true } };
}

function outlineToPath(pts) {
  const p = new Path2D();
  if (!pts.length) return p;
  p.moveTo(pts[0][0], pts[0][1]);
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    p.quadraticCurveTo(a[0], a[1], (a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
  }
  p.closePath();
  return p;
}

function strokePath(o, final = true) {
  if (final && pathCache.has(o)) return pathCache.get(o);
  const pts = o.tool === 'marker' ? o.points.map((p) => [p[0], p[1], 0.5]) : o.points;
  const path = outlineToPath(getStroke(pts, strokeOptions(o, final)));
  if (final) pathCache.set(o, path);
  return path;
}

function textLines(o) { return String(o.text || '').split('\n'); }

function bbox(o) {
  if (o.type === 'graph') return null;
  if (o.type === 'math') {
    const m = getMath(o.latex, o.color);
    const w = (m ? m.w : Math.max(4, o.latex.length * 1.1)) * EX * o.size;
    const h = (m ? m.h : 2.4) * EX * o.size;
    return { x: o.x, y: o.y, w, h };
  }
  if (bboxCache.has(o)) return bboxCache.get(o);
  let b;
  switch (o.type) {
    case 'stroke': {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const p of o.points) { if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; }
      const r = o.width / 2 + 1;
      b = { x: x0 - r, y: y0 - r, w: x1 - x0 + 2 * r, h: y1 - y0 + 2 * r };
      break;
    }
    case 'polygon': {
      const xs = o.pts.map((q) => q[0]), ys = o.pts.map((q) => q[1]);
      const r = o.width / 2 + 1, x0 = Math.min(...xs), y0 = Math.min(...ys);
      b = { x: x0 - r, y: y0 - r, w: Math.max(...xs) - x0 + 2 * r, h: Math.max(...ys) - y0 + 2 * r };
      break;
    }
    case 'line': case 'arrow': case 'rect': case 'ellipse': case 'triangle': {
      const r = o.width / 2 + (o.type === 'arrow' ? Math.max(10, o.width * 4) : 1);
      const x0 = Math.min(o.x1, o.x2), y0 = Math.min(o.y1, o.y2);
      b = { x: x0 - r, y: y0 - r, w: Math.abs(o.x2 - o.x1) + 2 * r, h: Math.abs(o.y2 - o.y1) + 2 * r };
      break;
    }
    case 'text': {
      measureCtx.font = `${o.size}px ${FONT}`;
      const lines = textLines(o);
      const w = Math.max(o.size * 0.5, ...lines.map((l) => measureCtx.measureText(l).width));
      b = { x: o.x, y: o.y, w, h: lines.length * o.size * 1.3 };
      break;
    }
    case 'image':
      b = { x: o.x, y: o.y, w: o.w, h: o.h };
      break;
    default:
      b = { x: 0, y: 0, w: 0, h: 0 };
  }
  bboxCache.set(o, b);
  return b;
}

const intersects = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
const inside = (p, b, pad = 0) => p.x >= b.x - pad && p.x <= b.x + b.w + pad && p.y >= b.y - pad && p.y <= b.y + b.h + pad;

function distSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = clamp(t, 0, 1);
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function trianglePts(o) {
  const x0 = Math.min(o.x1, o.x2), x1 = Math.max(o.x1, o.x2);
  const y0 = Math.min(o.y1, o.y2), y1 = Math.max(o.y1, o.y2);
  return [[(x0 + x1) / 2, y0], [x1, y1], [x0, y1]];
}

// точне влучання (для гумки та виділення тапом)
function hit(o, p, tol) {
  if (o.type === 'graph') {
    const f = graphFn(o.expr);
    if (!f) return false;
    for (let dx = -tol; dx <= tol; dx += tol / 4) {
      const x = p.x + dx;
      const y = -f(x / UNIT) * UNIT;
      if (isFinite(y) && Math.hypot(dx, y - p.y) <= tol + 2) return true;
    }
    return false;
  }
  const b = bbox(o);
  if (!inside(p, b, tol)) return false;
  switch (o.type) {
    case 'stroke': {
      const r = o.width / 2 + tol;
      const pts = o.points;
      if (pts.length === 1) return Math.hypot(p.x - pts[0][0], p.y - pts[0][1]) <= r;
      for (let i = 1; i < pts.length; i++) {
        if (distSeg(p.x, p.y, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) <= r) return true;
      }
      return false;
    }
    case 'polygon': {
      const q = o.pts, r = o.width / 2 + tol, n = q.length, m = o.closed ? n : n - 1;
      for (let i = 0; i < m; i++) { const u = q[i], v = q[(i + 1) % n]; if (distSeg(p.x, p.y, u[0], u[1], v[0], v[1]) <= r) return true; }
      return false;
    }
    case 'line': case 'arrow':
      return distSeg(p.x, p.y, o.x1, o.y1, o.x2, o.y2) <= o.width / 2 + tol;
    case 'rect': {
      const x0 = Math.min(o.x1, o.x2), x1 = Math.max(o.x1, o.x2), y0 = Math.min(o.y1, o.y2), y1 = Math.max(o.y1, o.y2);
      const r = o.width / 2 + tol;
      return distSeg(p.x, p.y, x0, y0, x1, y0) <= r || distSeg(p.x, p.y, x1, y0, x1, y1) <= r ||
        distSeg(p.x, p.y, x1, y1, x0, y1) <= r || distSeg(p.x, p.y, x0, y1, x0, y0) <= r;
    }
    case 'triangle': {
      const t = trianglePts(o), r = o.width / 2 + tol;
      return [0, 1, 2].some((i) => distSeg(p.x, p.y, t[i][0], t[i][1], t[(i + 1) % 3][0], t[(i + 1) % 3][1]) <= r);
    }
    case 'ellipse': {
      const cx = (o.x1 + o.x2) / 2, cy = (o.y1 + o.y2) / 2;
      const rx = Math.abs(o.x2 - o.x1) / 2, ry = Math.abs(o.y2 - o.y1) / 2;
      const a = Math.atan2((p.y - cy) * rx, (p.x - cx) * ry);
      return Math.hypot(p.x - (cx + rx * Math.cos(a)), p.y - (cy + ry * Math.sin(a))) <= o.width / 2 + tol;
    }
    default:
      return true; // текст, формула, зображення — за прямокутником
  }
}

// перетворення (зсув і масштаб відносно точки)
function xform(o, dx, dy, s = 1, ax = 0, ay = 0) {
  const X = (v) => r1(ax + (v - ax) * s + dx);
  const Y = (v) => r1(ay + (v - ay) * s + dy);
  switch (o.type) {
    case 'stroke': return { ...o, points: o.points.map((p) => [X(p[0]), Y(p[1]), p[2]]), width: r1(o.width * s) };
    case 'polygon': return { ...o, pts: o.pts.map((q) => [X(q[0]), Y(q[1])]) };
    case 'line': case 'arrow': case 'rect': case 'ellipse': case 'triangle':
      return { ...o, x1: X(o.x1), y1: Y(o.y1), x2: X(o.x2), y2: Y(o.y2) };
    case 'text': case 'math': return { ...o, x: X(o.x), y: Y(o.y), size: r1(o.size * s) };
    case 'image': return { ...o, x: X(o.x), y: Y(o.y), w: r1(o.w * s), h: r1(o.h * s) };
    default: return o;
  }
}

// =====================================================================
// Відмальовування
// =====================================================================
let rafId = 0;
function requestRender() { if (!rafId) rafId = requestAnimationFrame(frame); }
function frame() {
  rafId = 0;
  render(ctx, S.cam, W, H, DPR, true);
  if (S.lasers.size || (S.draft && S.draft.type === 'laser')) requestRender();
}

const imageCache = new Map();
function getImage(src) {
  let img = imageCache.get(src);
  if (!img) {
    img = new Image();
    img.onload = () => requestRender();
    img.src = src;
    imageCache.set(src, img);
  }
  return img;
}

function pageBg(pageId) {
  const pg = S.pages.find((p) => p.id === pageId);
  return pg ? pg.bg : 'grid';
}

function drawBackground(c, cam, w, h, bg) {
  c.fillStyle = '#ffffff';
  c.fillRect(0, 0, w, h);
  if (bg === 'blank') return;
  const z = cam.z;
  let step = GRID;
  while (step * z < 10) step *= 5;
  const sx = (wx) => (wx - cam.x) * z, sy = (wy) => (wy - cam.y) * z;
  const x0 = Math.floor(cam.x / step) * step, y0 = Math.floor(cam.y / step) * step;
  const x1 = cam.x + w / z, y1 = cam.y + h / z;

  if (bg === 'dots') {
    c.fillStyle = '#c3c9d1';
    const r = clamp(1.3 * Math.sqrt(z), 0.8, 2.2);
    for (let x = x0; x <= x1; x += step) for (let y = y0; y <= y1; y += step) {
      c.fillRect(sx(x) - r / 2, sy(y) - r / 2, r, r);
    }
    return;
  }
  if (bg === 'lines') {
    const ls = step === GRID ? GRID * 1.25 : step;
    c.strokeStyle = '#cfdcec'; c.lineWidth = 1;
    c.beginPath();
    for (let y = Math.floor(cam.y / ls) * ls; y <= y1; y += ls) { const yy = Math.round(sy(y)) + 0.5; c.moveTo(0, yy); c.lineTo(w, yy); }
    c.stroke();
    return;
  }
  // клітинка / координати
  c.lineWidth = 1;
  c.strokeStyle = bg === 'coords' ? '#e4e8ee' : '#d9e3ef';
  c.beginPath();
  for (let x = x0; x <= x1; x += step) { const xx = Math.round(sx(x)) + 0.5; c.moveTo(xx, 0); c.lineTo(xx, h); }
  for (let y = y0; y <= y1; y += step) { const yy = Math.round(sy(y)) + 0.5; c.moveTo(0, yy); c.lineTo(w, yy); }
  c.stroke();
  if (bg !== 'coords') return;

  // осі
  const ox = sx(0), oy = sy(0);
  c.strokeStyle = '#3b424a'; c.fillStyle = '#3b424a'; c.lineWidth = 1.5;
  c.beginPath();
  if (oy > -1 && oy < h + 1) { c.moveTo(0, oy); c.lineTo(w, oy); }
  if (ox > -1 && ox < w + 1) { c.moveTo(ox, 0); c.lineTo(ox, h); }
  c.stroke();
  // стрілки
  c.beginPath();
  if (oy > -1 && oy < h + 1) { c.moveTo(w - 2, oy); c.lineTo(w - 12, oy - 5); c.lineTo(w - 12, oy + 5); }
  if (ox > -1 && ox < w + 1) { c.moveTo(ox, 2); c.lineTo(ox - 5, 12); c.lineTo(ox + 5, 12); }
  c.fill();
  // підписи
  let lab = 1;
  while (lab * UNIT * z < 28) lab = lab === 1 ? 2 : lab === 2 ? 5 : lab * 2;
  c.font = `12px ${FONT}`;
  const ly = clamp(oy, 2, h - 18), lx = clamp(ox, 4, w - 4);
  c.textAlign = 'center'; c.textBaseline = 'top';
  for (let u = Math.ceil(cam.x / UNIT / lab) * lab; u <= x1 / UNIT; u += lab) {
    if (u === 0) continue;
    const X = sx(u * UNIT);
    c.fillRect(X - 0.5, oy - 3, 1, 6);
    c.fillText(String(u), X, ly + 5);
  }
  c.textAlign = 'right'; c.textBaseline = 'middle';
  for (let u = Math.ceil(-y1 / UNIT / lab) * lab; u <= -cam.y / UNIT; u += lab) {
    if (u === 0) continue;
    const Y = sy(-u * UNIT);
    c.fillRect(ox - 3, Y - 0.5, 6, 1);
    c.fillText(String(u), lx > 30 ? lx - 6 : lx + 26, Y);
  }
  c.textAlign = 'right'; c.textBaseline = 'top';
  if (ox > 0 && ox < w && oy > 0 && oy < h) c.fillText('0', ox - 5, oy + 4);
  c.font = `italic 15px "Times New Roman", serif`;
  if (oy > 0 && oy < h) { c.textAlign = 'right'; c.fillText('x', w - 6, oy + 8); }
  if (ox > 0 && ox < w) { c.textAlign = 'left'; c.textBaseline = 'top'; c.fillText('y', ox + 9, 4); }
}

function drawArrowHead(c, x1, y1, x2, y2, width) {
  const len = Math.max(10, width * 4);
  const a = Math.atan2(y2 - y1, x2 - x1);
  c.beginPath();
  c.moveTo(x2, y2);
  c.lineTo(x2 - len * Math.cos(a - 0.45), y2 - len * Math.sin(a - 0.45));
  c.moveTo(x2, y2);
  c.lineTo(x2 - len * Math.cos(a + 0.45), y2 - len * Math.sin(a + 0.45));
  c.stroke();
}

function drawObject(c, o, cam, w, h, final = true) {
  switch (o.type) {
    case 'stroke': {
      c.fillStyle = o.color;
      if (o.tool === 'marker') { c.globalAlpha = 0.35; }
      c.fill(strokePath(o, final));
      c.globalAlpha = 1;
      break;
    }
    case 'polygon': {
      c.strokeStyle = o.color; c.lineWidth = o.width; c.lineCap = 'round'; c.lineJoin = 'round';
      c.beginPath();
      o.pts.forEach((q, i) => (i ? c.lineTo(q[0], q[1]) : c.moveTo(q[0], q[1])));
      if (o.closed) c.closePath();
      c.stroke();
      break;
    }
    case 'line': case 'arrow': case 'rect': case 'ellipse': case 'triangle': {
      c.strokeStyle = o.color; c.lineWidth = o.width; c.lineCap = 'round'; c.lineJoin = 'round';
      c.beginPath();
      if (o.type === 'line' || o.type === 'arrow') { c.moveTo(o.x1, o.y1); c.lineTo(o.x2, o.y2); }
      else if (o.type === 'rect') c.rect(Math.min(o.x1, o.x2), Math.min(o.y1, o.y2), Math.abs(o.x2 - o.x1), Math.abs(o.y2 - o.y1));
      else if (o.type === 'triangle') { const t = trianglePts(o); c.moveTo(...t[0]); c.lineTo(...t[1]); c.lineTo(...t[2]); c.closePath(); }
      else c.ellipse((o.x1 + o.x2) / 2, (o.y1 + o.y2) / 2, Math.abs(o.x2 - o.x1) / 2, Math.abs(o.y2 - o.y1) / 2, 0, 0, Math.PI * 2);
      c.stroke();
      if (o.type === 'arrow') drawArrowHead(c, o.x1, o.y1, o.x2, o.y2, o.width);
      break;
    }
    case 'text': {
      c.fillStyle = o.color; c.font = `${o.size}px ${FONT}`; c.textBaseline = 'top'; c.textAlign = 'left';
      textLines(o).forEach((l, i) => c.fillText(l, o.x, o.y + i * o.size * 1.3 + o.size * 0.1));
      break;
    }
    case 'math': {
      const m = getMath(o.latex, o.color);
      const b = bbox(o);
      if (m && m.ready) c.drawImage(m.img, b.x, b.y, b.w, b.h);
      else { c.fillStyle = '#9aa3ad'; c.font = `${o.size * 0.7}px monospace`; c.textBaseline = 'top'; c.fillText(o.latex, o.x, o.y); }
      break;
    }
    case 'image': {
      const img = getImage(o.src);
      if (img.complete && img.naturalWidth) c.drawImage(img, o.x, o.y, o.w, o.h);
      else { c.fillStyle = '#f1f3f5'; c.fillRect(o.x, o.y, o.w, o.h); }
      break;
    }
    case 'graph': {
      const f = graphFn(o.expr);
      if (!f) break;
      const z = cam.z;
      const xa = cam.x, xb = cam.x + w / z, ya = cam.y - h / z, yb = cam.y + 2 * h / z;
      const step = 1.5 / z;
      c.strokeStyle = o.color; c.lineWidth = 2.5 / z; c.lineJoin = 'round'; c.lineCap = 'round';
      c.beginPath();
      let pen = false, py = 0;
      for (let x = xa; x <= xb + step; x += step) {
        const y = -f(x / UNIT) * UNIT;
        if (!isFinite(y) || y < ya || y > yb || (pen && Math.abs(y - py) > h / z)) { pen = false; continue; }
        if (pen) c.lineTo(x, y); else c.moveTo(x, y);
        pen = true; py = y;
      }
      c.stroke();
      break;
    }
  }
}

function render(c, cam, w, h, dpr, ui) {
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawBackground(c, cam, w, h, pageBg(S.page));
  const z = cam.z;
  c.setTransform(dpr * z, 0, 0, dpr * z, -cam.x * z * dpr, -cam.y * z * dpr);
  const view = { x: cam.x, y: cam.y, w: w / z, h: h / z };

  for (const o of S.objects.values()) {
    if (o.page !== S.page) continue;
    if (moving && moving.ids.has(o.id)) continue;
    const b = bbox(o);
    if (b && !intersects(b, view)) continue;
    drawObject(c, o, cam, w, h);
  }
  if (moving) for (const o of moving.current) drawObject(c, o, cam, w, h);
  for (const d of S.drafts.values()) if (d.page === S.page && d.type !== 'laser') drawObject(c, d, cam, w, h, false);
  if (S.draft && S.draft.type !== 'laser' && S.draft.type !== 'eraser') drawObject(c, S.draft, cam, w, h, false);

  if (!ui) return;

  // лазер
  const now = performance.now();
  const trails = [...S.lasers.values()];
  if (S.draft && S.draft.type === 'laser') trails.push(S.draft);
  for (const tr of trails) {
    if (tr.page !== S.page) continue;
    tr.pts = tr.pts.filter((p) => now - p[2] < 900);
    for (let i = 1; i < tr.pts.length; i++) {
      const a = tr.pts[i - 1], b = tr.pts[i];
      const k = 1 - (now - b[2]) / 900;
      c.strokeStyle = `rgba(255,40,40,${0.85 * k})`;
      c.lineWidth = (3 + 4 * k) / z; c.lineCap = 'round';
      c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]); c.stroke();
    }
    const last = tr.pts[tr.pts.length - 1];
    if (last) {
      c.fillStyle = 'rgba(255,40,40,0.9)';
      c.beginPath(); c.arc(last[0], last[1], 5 / z, 0, Math.PI * 2); c.fill();
    }
  }
  for (const [k, tr] of S.lasers) if (!tr.pts.length && now - tr.t > 1000) S.lasers.delete(k);

  // виділення
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (S.selection.size) {
    const sb = selectionBBox();
    if (sb) {
      const a = toScreen(sb.x, sb.y);
      c.strokeStyle = '#2b4fd8'; c.lineWidth = 1.5; c.setLineDash([5, 4]);
      c.strokeRect(a.x - 4, a.y - 4, sb.w * z + 8, sb.h * z + 8);
      c.setLineDash([]);
      if (scalable()) {
        const hx = a.x + sb.w * z + 4, hy = a.y + sb.h * z + 4;
        c.fillStyle = '#fff'; c.strokeStyle = '#2b4fd8'; c.lineWidth = 2;
        c.beginPath(); c.arc(hx, hy, 8, 0, Math.PI * 2); c.fill(); c.stroke();
      }
    }
    for (const id of S.selection) {
      const o = S.objects.get(id);
      if (o && o.type === 'graph') {
        c.save();
        c.setTransform(dpr * z, 0, 0, dpr * z, -cam.x * z * dpr, -cam.y * z * dpr);
        c.globalAlpha = 0.25;
        drawObject(c, { ...o, color: '#2b4fd8' }, cam, w, h);
        c.restore();
      }
    }
  }
  if (rubber) {
    const a = toScreen(rubber.x, rubber.y);
    c.fillStyle = 'rgba(31,111,235,0.08)'; c.strokeStyle = '#2b4fd8'; c.lineWidth = 1;
    c.fillRect(a.x, a.y, rubber.w * z, rubber.h * z);
    c.strokeRect(a.x + 0.5, a.y + 0.5, rubber.w * z, rubber.h * z);
  }
  // курсор гумки
  if (eraserCursor && S.tool === 'eraser') {
    c.strokeStyle = 'rgba(0,0,0,0.45)'; c.lineWidth = 1.2; c.fillStyle = 'rgba(255,255,255,0.5)';
    c.beginPath(); c.arc(eraserCursor.x, eraserCursor.y, SIZES.eraser[S.sizeIdx], 0, Math.PI * 2); c.fill(); c.stroke();
  }
}

// =====================================================================
// Операції + скасування
// =====================================================================
const undoStack = [], redoStack = [];

function commit(a) {
  undoStack.push(a);
  if (undoStack.length > 300) undoStack.shift();
  redoStack.length = 0;
  updateUndoUI();
}
function updateUndoUI() {
  $('#undoBtn').disabled = !undoStack.length;
  $('#redoBtn').disabled = !redoStack.length;
}

function opAdd(objs, record = true) {
  objs = objs.filter((o) => !S.objects.has(o.id));
  if (!objs.length) return;
  for (const o of objs) S.objects.set(o.id, o);
  send({ t: 'add', objs });
  if (record) commit({ t: 'add', objs });
  requestRender();
}
function opUpdate(after, before, record = true) {
  after = after.filter((o) => S.objects.has(o.id));
  if (!after.length) return;
  for (const o of after) S.objects.set(o.id, o);
  send({ t: 'update', objs: after });
  if (record) commit({ t: 'update', before, after });
  requestRender();
  positionSelMenu();
}
function opRemove(ids, record = true) {
  const objs = ids.map((id) => S.objects.get(id)).filter(Boolean);
  if (!objs.length) return;
  for (const o of objs) { S.objects.delete(o.id); S.selection.delete(o.id); }
  send({ t: 'remove', ids: objs.map((o) => o.id) });
  if (record) commit({ t: 'remove', objs });
  selectionChanged();
  requestRender();
}

function undo() {
  const a = undoStack.pop();
  if (!a || !canEdit()) return;
  if (a.t === 'add') opRemove(a.objs.map((o) => o.id), false);
  else if (a.t === 'remove') opAdd(a.objs, false);
  else if (a.t === 'update') opUpdate(a.before, a.after, false);
  redoStack.push(a);
  updateUndoUI();
}
function redo() {
  const a = redoStack.pop();
  if (!a || !canEdit()) return;
  if (a.t === 'add') opAdd(a.objs, false);
  else if (a.t === 'remove') opRemove(a.objs.map((o) => o.id), false);
  else if (a.t === 'update') opUpdate(a.after, a.before, false);
  undoStack.push(a);
  updateUndoUI();
}

// =====================================================================
// Мережа
// =====================================================================
// Дошка працює без сервера: пристрій учителя, на якому збережена дошка, стає її «господарем»,
// а всі інші (учні, інші пристрої вчителя) підключаються до нього напряму через WebRTC.
let outbox = [];
let transportSend = null;       // функція надсилання поточного з'єднання
let hostRoom = null;            // якщо цей пристрій — господар
let peer = null;
let attempt = 0;

const PeerCtor = window.Peer || (window.peerjs && window.peerjs.Peer);
function peerOptions() {
  const b = new URLSearchParams(location.search).get('broker'); // лише для тестів
  if (b && /^(localhost|127\.0\.0\.1):\d+$/.test(b)) { const [host, port] = b.split(':'); return { host, port: +port, path: '/', secure: false, debug: 1 }; }
  return { debug: 1 };
}
const hostPeerId = () => PEER_PREFIX + roomId;

function setConn(text, showStart = false) {
  const el = $('#conn');
  if (!text) { el.hidden = true; return; }
  el.hidden = false;
  el.querySelector('.conn-text').textContent = text;
  el.querySelector('.conn-start').hidden = !showStart;
}

async function connect() {
  if (!PeerCtor) { setConn('Не вдалося завантажити модуль зв’язку. Оновіть сторінку.'); return; }
  const data = await loadRoomData(roomId);
  if (data && teacherKey && data.adminKey === teacherKey) startHost(data);
  else startClient();
}

// ---------- господар (вчитель) ----------
function startHost(data) {
  setConn('Відкриваємо дошку…');
  hostRoom = new Room(data);
  hostRoom.onSaveError = () => toast('Не вдалося зберегти дошку на цьому пристрої');
  // локальний «клієнт» — сам учитель
  const local = { local: true, send: (str) => queueMicrotask(() => onMessage(JSON.parse(str))) };
  hostRoom.attach(local);
  transportSend = (m) => hostRoom.handle(local, m);
  hostRoom.handle(local, { t: 'hello', name: S.name });
  flushOutbox();
  openHostPeer();
  window.addEventListener('beforeunload', (e) => {
    hostRoom.save(true);
    if (hostRoom.clients.size > 1) { e.preventDefault(); e.returnValue = ''; }
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) hostRoom.save(true); });
  window.addEventListener('pagehide', () => { hostRoom.save(true); if (peer) peer.destroy(); });
}

function openHostPeer() {
  if (peer) peer.destroy();
  peer = new PeerCtor(hostPeerId(), peerOptions());
  peer.on('open', () => { S.online = true; updateOnlineUI(); });
  peer.on('connection', (conn) => {
    const client = { send: (str) => { if (conn.open) conn.send(str); } };
    hostRoom.attach(client);
    conn.on('data', (d) => { let m; try { m = typeof d === 'string' ? JSON.parse(d) : d; } catch { return; } hostRoom.handle(client, m); });
    conn.on('close', () => hostRoom.detach(client));
    conn.on('error', () => hostRoom.detach(client));
  });
  peer.on('disconnected', () => {
    S.online = false; updateOnlineUI();
    setTimeout(() => { if (peer && !peer.destroyed) peer.reconnect(); }, 2000);
  });
  peer.on('error', (err) => {
    if (err.type === 'unavailable-id') {
      // дошка вже відкрита як господар в іншій вкладці / на іншому пристрої
      S.online = false; updateOnlineUI();
      toast('Ця дошка вже відкрита в іншій вкладці');
      return;
    }
    S.online = false; updateOnlineUI();
    if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(err.type)) {
      setTimeout(openHostPeer, 4000);
    }
  });
}

function updateOnlineUI() {
  const b = $('#onlineDot');
  if (!b) return;
  b.classList.toggle('off', !S.online);
  b.title = S.online ? 'Дошка доступна учням' : 'Немає зв’язку з інтернетом — учні не можуть підключитися';
}

// ---------- учасник ----------
function startClient() {
  setConn('Підключення до дошки…');
  if (peer) peer.destroy();
  peer = new PeerCtor(undefined, peerOptions());
  peer.on('open', () => tryConnect());
  peer.on('error', (err) => {
    if (err.type === 'peer-unavailable') waitForHost();
    else if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(err.type)) {
      setConn('Немає з’єднання — перепідключення…');
      setTimeout(startClient, 4000);
    }
  });
  peer.on('disconnected', () => { setTimeout(() => { if (peer && !peer.destroyed) peer.reconnect(); }, 2000); });
}

function tryConnect() {
  const my = ++attempt;
  const conn = peer.connect(hostPeerId(), { reliable: true });
  let opened = false;
  conn.on('open', () => {
    opened = true;
    transportSend = (m) => { if (conn.open) conn.send(JSON.stringify(m)); };
    conn.send(JSON.stringify({ t: 'hello', name: S.name, key: teacherKey }));
  });
  conn.on('data', (d) => { let m; try { m = typeof d === 'string' ? JSON.parse(d) : d; } catch { return; } onMessage(m); });
  conn.on('close', () => {
    if (my !== attempt) return;
    transportSend = null; S.ready = false;
    setConn('Зв’язок з учителем втрачено — перепідключення…');
    setTimeout(() => { if (my === attempt) tryConnect(); }, 2500);
  });
  setTimeout(() => { if (!opened && my === attempt) { try { conn.close(); } catch {} waitForHost(); } }, 12000);
}

let waitTimer = 0;
function waitForHost() {
  attempt++;
  transportSend = null; S.ready = false;
  setConn(teacherKey ? 'Дошка зараз ніде не відкрита як основна.' : 'Чекаємо на вчителя — дошка відкриється, щойно вчитель її запустить…', !!teacherKey);
  clearTimeout(waitTimer);
  waitTimer = setTimeout(() => { if (peer && !peer.destroyed && !hostRoom) tryConnect(); }, 3000);
}

// вчитель з ключем на новому пристрої: почати дошку тут
document.addEventListener('click', async (e) => {
  if (!e.target.closest('.conn-start')) return;
  clearTimeout(waitTimer); attempt++;
  if (peer) { peer.destroy(); peer = null; }
  const existing = await loadRoomData(roomId);
  const data = existing && existing.adminKey === teacherKey ? existing : blankRoom(roomId, teacherKey);
  await saveRoomData(data);
  startHost(data);
});

function flushOutbox() {
  const pending = outbox; outbox = [];
  for (const m of pending) send(m);
}

function send(m) {
  if (transportSend && S.ready) transportSend(m);
  else if (transportSend && (m.t === 'hello')) transportSend(m);
  else if (m.t === 'add' || m.t === 'update' || m.t === 'remove') outbox.push(m);
}

function onMessage(m) {
  switch (m.t) {
    case 'init': {
      S.ready = true;
      setConn(null);
      S.host = !!m.host;
      document.body.classList.toggle('host', S.host);
      updateOnlineUI();
      S.cid = m.cid; S.teacher = m.teacher; S.locked = m.locked; S.pages = m.pages; S.users = m.users;
      S.objects = new Map(m.objects.map((o) => [o.id, o]));
      S.drafts.clear();
      if (!S.pages.some((p) => p.id === S.page)) setPage(S.pages[0].id, false);
      // повторно надсилаємо зміни, зроблені без зв'язку
      const pending = outbox; outbox = [];
      for (const p of pending) {
        if (p.t === 'remove') p.ids.forEach((id) => S.objects.delete(id));
        else p.objs.forEach((o) => S.objects.set(o.id, o));
        send(p);
      }
      if (m.view && !S.teacher) { S.lastTeacherView = m.view; if (S.follow) applyView(m.view); }
      updatePermsUI(); updateUsersUI(); updatePagesUI();
      if (S.teacher) sendView();
      requestRender();
      break;
    }
    case 'add': case 'update':
      for (const o of m.objs) { S.objects.set(o.id, o); S.drafts.delete(o.id); }
      if (m.t === 'update') positionSelMenu();
      requestRender();
      break;
    case 'remove':
      for (const id of m.ids) { S.objects.delete(id); S.selection.delete(id); }
      selectionChanged();
      requestRender();
      break;
    case 'progress': {
      let d = S.drafts.get(m.id);
      if (m.obj) { // фігура — цілий об'єкт
        S.drafts.set(m.id, { ...m.obj, _t: Date.now() });
      } else {
        if (!d) { d = { ...m.base, id: m.id, page: m.page, type: 'stroke', points: [] }; S.drafts.set(m.id, d); }
        d.points.push(...m.pts);
        d._t = Date.now();
      }
      requestRender();
      break;
    }
    case 'progress-end':
      S.drafts.delete(m.id);
      requestRender();
      break;
    case 'laser': {
      let tr = S.lasers.get(m.from);
      if (!tr) { tr = { page: m.page, pts: [], t: 0 }; S.lasers.set(m.from, tr); }
      tr.page = m.page; tr.t = performance.now();
      for (const p of m.pts) tr.pts.push([p[0], p[1], performance.now()]);
      requestRender();
      break;
    }
    case 'view':
      S.lastTeacherView = m;
      if (!S.teacher && S.follow) applyView(m);
      if (!S.teacher) $('#followBtn').hidden = S.follow;
      break;
    case 'pages': {
      S.pages = m.pages;
      if (m.from === S.cid && m.added) setPage(m.added);
      else if (!S.pages.some((p) => p.id === S.page)) setPage(S.pages[0].id, false);
      updatePagesUI();
      requestRender();
      break;
    }
    case 'lock':
      S.locked = m.locked;
      updatePermsUI();
      if (!S.teacher && !m.locked) toast('Тепер можна писати на дошці');
      break;
    case 'users':
      S.users = m.users;
      updateUsersUI();
      break;
  }
}

// прибираємо «завислі» чернетки
setInterval(() => {
  const now = Date.now();
  let ch = false;
  for (const [id, d] of S.drafts) if (now - d._t > 8000) { S.drafts.delete(id); ch = true; }
  if (ch) requestRender();
}, 3000);

// трансляція огляду вчителя
let viewTimer = 0, viewPending = false;
function sendViewThrottled() {
  if (viewTimer) { viewPending = true; return; }
  sendView();
  viewTimer = setTimeout(() => { viewTimer = 0; if (viewPending) { viewPending = false; sendViewThrottled(); } }, 120);
}
function sendView() {
  if (!S.teacher || !S.ready) return;
  send({ t: 'view', page: S.page, x: r1(S.cam.x), y: r1(S.cam.y), w: r1(W / S.cam.z), h: r1(H / S.cam.z) });
}
function applyView(v) {
  if (v.page !== S.page && S.pages.some((p) => p.id === v.page)) setPage(v.page, false);
  const z = clamp(Math.min(W / v.w, H / v.h), MIN_Z, MAX_Z);
  S.cam = { z, x: v.x + v.w / 2 - W / z / 2, y: v.y + v.h / 2 - H / z / 2 };
  camChanged(false);
}
function setFollow(on) {
  S.follow = on;
  $('#followBtn').hidden = S.teacher || on || !S.lastTeacherView;
  if (on && S.lastTeacherView) applyView(S.lastTeacherView);
}

// =====================================================================
// Сторінки
// =====================================================================
function setPage(id, byUser = true) {
  if (S.page) S.cams[S.page] = { ...S.cam };
  S.page = id;
  S.cam = S.cams[id] ? { ...S.cams[id] } : defaultCam();
  S.selection.clear(); selectionChanged();
  undoStack.length = 0; redoStack.length = 0; updateUndoUI();
  updatePagesUI();
  camChanged(false);
  if (byUser && !S.teacher && S.follow && S.lastTeacherView && S.lastTeacherView.page !== id) setFollow(false);
}
function pageIndex() { return Math.max(0, S.pages.findIndex((p) => p.id === S.page)); }
function updatePagesUI() {
  const i = pageIndex();
  $('#pgLabel').textContent = `${i + 1} / ${S.pages.length || 1}`;
  $('#pgPrev').disabled = i <= 0;
  $('#pgNext').disabled = i >= S.pages.length - 1;
  $('#bgSelect').value = pageBg(S.page);
  $('#bgSelect2').value = pageBg(S.page);
}
$('#pgPrev').onclick = () => { const i = pageIndex(); if (i > 0) setPage(S.pages[i - 1].id); };
$('#pgNext').onclick = () => { const i = pageIndex(); if (i < S.pages.length - 1) setPage(S.pages[i + 1].id); };
$('#pgAdd').onclick = () => send({ t: 'page-add', after: pageIndex(), bg: pageBg(S.page) });
$('#bgSelect').onchange = $('#bgSelect2').onchange = (e) => send({ t: 'page-bg', page: S.page, bg: e.target.value });

// =====================================================================
// Інтерфейс: інструменти, кольори, розміри
// =====================================================================
function setTool(t) {
  if (!canEdit() && t !== 'hand') return;
  S.tool = t;
  $$('#toolbar [data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === t));
  if (t !== 'select') { S.selection.clear(); selectionChanged(); }
  if (t !== 'shape') $('#shapeMenu').hidden = true;
  canvas.style.cursor = { select: 'default', hand: 'grab', text: 'text', formula: 'copy', eraser: 'none', laser: 'crosshair' }[t] || 'crosshair';
  eraserCursor = null;
  requestRender();
}
function setShape(s) {
  S.shape = s;
  $('#shapeBtn use').setAttribute('href', '#i-' + s);
  $$('#shapeMenu [data-shape]').forEach((b) => b.classList.toggle('active', b.dataset.shape === s));
}

$('#toolbar').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.tool) {
    if (b.dataset.tool === 'shape') {
      const menu = $('#shapeMenu');
      if (S.tool === 'shape' && !menu.hidden) { menu.hidden = true; return; }
      setTool('shape');
      const r = b.getBoundingClientRect();
      menu.hidden = false;
      const vertical = getComputedStyle($('#toolbar')).flexDirection === 'column';
      if (vertical) { menu.style.left = r.right + 8 + 'px'; menu.style.top = r.top + 'px'; menu.style.bottom = 'auto'; }
      else { menu.style.left = clamp(r.left - 80, 8, W - 250) + 'px'; menu.style.top = 'auto'; menu.style.bottom = H - r.top + 8 + 'px'; }
    } else setTool(b.dataset.tool);
  } else if (b.dataset.action === 'undo') undo();
  else if (b.dataset.action === 'redo') redo();
  else if (b.dataset.action === 'graph') openGraph();
  else if (b.dataset.action === 'image') $('#fileInput').click();
});
$('#shapeMenu').addEventListener('click', (e) => {
  const b = e.target.closest('[data-shape]');
  if (!b) return;
  setShape(b.dataset.shape);
  $('#shapeMenu').hidden = true;
});

function buildColors() {
  const box = $('#colors');
  box.innerHTML = '';
  for (const c of COLORS) {
    const b = document.createElement('button');
    b.className = 'swatch'; b.style.setProperty('--c', c); b.dataset.color = c; b.title = c;
    b.innerHTML = '<i></i>';
    box.appendChild(b);
  }
  const custom = document.createElement('label');
  custom.className = 'swatch custom'; custom.title = 'Інший колір';
  custom.innerHTML = '<i></i><input type="color" value="#000000">';
  box.appendChild(custom);
  custom.querySelector('input').addEventListener('input', (e) => setColor(e.target.value));
  box.addEventListener('click', (e) => { const b = e.target.closest('[data-color]'); if (b) setColor(b.dataset.color); });
}
function setColor(c) {
  S.color = c;
  $$('#colors .swatch').forEach((b) => b.classList.toggle('active', b.dataset.color === c));
  const custom = $('#colors .custom');
  if (!COLORS.includes(c)) { custom.style.setProperty('--c', c); custom.classList.add('active'); custom.querySelector('i').style.background = c; }
  // змінюємо колір виділених об'єктів
  if (S.selection.size && canEdit()) {
    const before = [], after = [];
    for (const id of S.selection) {
      const o = S.objects.get(id);
      if (!o || o.type === 'image') continue;
      before.push(o); after.push({ ...o, color: c });
    }
    if (after.length) opUpdate(after, before);
  }
}
function setSize(i) {
  S.sizeIdx = i;
  $$('#sizes button').forEach((b) => b.classList.toggle('active', +b.dataset.size === i));
  requestRender();
}
$('#sizes').addEventListener('click', (e) => { const b = e.target.closest('[data-size]'); if (b) setSize(+b.dataset.size); });

function updatePermsUI() {
  document.body.classList.toggle('teacher', S.teacher);
  document.body.classList.toggle('can-edit', canEdit());
  $('#viewOnly').hidden = canEdit();
  if (!canEdit()) { S.draft = null; S.selection.clear(); selectionChanged(); }
  $('#lockToggle').checked = S.locked;
  $('#followBtn').hidden = S.teacher || S.follow || !S.lastTeacherView;
  updateUndoUI();
}

function updateUsersUI() {
  $('#usersCount').textContent = S.users.length;
  const p = $('#usersPanel');
  p.innerHTML = '<h3>На дошці зараз</h3>' + S.users.map((u) =>
    `<div class="user"><span class="dot"></span><span>${esc(u.name)}${u.cid === S.cid ? ' (ви)' : ''}</span>${u.teacher ? '<span class="badge">вчитель</span>' : ''}</div>`).join('');
}
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let toastTimer = 0;
function toast(msg, btnLabel, onBtn) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('has-btn', !!btnLabel);
  if (btnLabel) {
    const b = document.createElement('button');
    b.textContent = btnLabel;
    b.onclick = () => { t.classList.remove('show'); onBtn(); };
    t.appendChild(b);
  }
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), btnLabel ? 4500 : 2200);
}

// =====================================================================
// Виділення
// =====================================================================
let moving = null;   // {ids, originals, current, ...}
let rubber = null;   // прямокутник виділення
let eraserCursor = null;

function selectedObjs() { return [...S.selection].map((id) => S.objects.get(id)).filter(Boolean); }
function selectionBBox(objs = moving ? moving.current : selectedObjs()) {
  let b = null;
  for (const o of objs) {
    const ob = bbox(o);
    if (!ob) continue;
    if (!b) b = { ...ob };
    else {
      const x1 = Math.max(b.x + b.w, ob.x + ob.w), y1 = Math.max(b.y + b.h, ob.y + ob.h);
      b.x = Math.min(b.x, ob.x); b.y = Math.min(b.y, ob.y); b.w = x1 - b.x; b.h = y1 - b.y;
    }
  }
  return b;
}
const scalable = () => selectedObjs().some((o) => o.type !== 'graph');

function selectionChanged() {
  if (S.selection.size === 1) {
    const o = selectedObjs()[0];
    if (o && ['text', 'math', 'graph'].includes(o.type)) $('[data-sel="edit"]').hidden = false;
    else $('[data-sel="edit"]').hidden = true;
  }
  positionSelMenu();
  requestRender();
}

function positionSelMenu() {
  const menu = $('#selMenu');
  if (!S.selection.size || moving || !canEdit()) { menu.hidden = true; return; }
  if (S.selection.size !== 1) $('[data-sel="edit"]').hidden = true;
  menu.hidden = false;
  const sb = selectionBBox();
  let x = W / 2, y = 80;
  if (sb) {
    const a = toScreen(sb.x, sb.y);
    x = a.x + (sb.w * S.cam.z) / 2;
    y = a.y - 62;
    if (y < 64) y = a.y + sb.h * S.cam.z + 16;
  } else {
    // лише графік — меню біля верхнього краю
    y = 70;
  }
  const mw = menu.offsetWidth || 150;
  menu.style.left = clamp(x - mw / 2, 8, W - mw - 8) + 'px';
  menu.style.top = clamp(y, 60, H - 140) + 'px';
}

$('#selMenu').addEventListener('click', (e) => {
  const b = e.target.closest('[data-sel]');
  if (!b) return;
  const objs = selectedObjs();
  if (b.dataset.sel === 'delete') opRemove(objs.map((o) => o.id));
  else if (b.dataset.sel === 'copy') {
    const copies = objs.map((o) => ({ ...xform(o, 24, 24), id: uid() }));
    opAdd(copies);
    S.selection = new Set(copies.map((o) => o.id));
    selectionChanged();
  } else if (b.dataset.sel === 'edit' && objs[0]) editObject(objs[0]);
});

function editObject(o) {
  if (o.type === 'text') openText({ x: o.x, y: o.y }, o);
  else if (o.type === 'math') openFormula({ x: o.x, y: o.y }, o);
  else if (o.type === 'graph') openGraph(o);
}

// =====================================================================
// Ввід: перо, миша, дотики
// =====================================================================
const pointers = new Map(); // активні дотики (для жестів)
const ignoredTouches = new Set(); // дотики долонею
let lastPenUp = -1e9;
let action = null;          // поточна дія
let spaceDown = false;
let lastTap = { t: 0, x: 0, y: 0 };

const fingerDraws = () => S.fingerMode === 'on' || (S.fingerMode === 'auto' && !S.penSeen);

function pointFromEvent(e) {
  const r = canvas.getBoundingClientRect();
  return { sx: e.clientX - r.left, sy: e.clientY - r.top };
}

canvas.addEventListener('contextmenu', (e) => e.preventDefault());

canvas.addEventListener('pointerdown', (e) => {
  hideMenus();
  if (e.pointerType === 'pen' && !S.penSeen) { S.penSeen = true; updateFingerItem(); }
  const { sx, sy } = pointFromEvent(e);
  try { canvas.setPointerCapture(e.pointerId); } catch {}

  if (e.pointerType === 'touch') {
    // долоня торкається екрана одразу після штриха стилусом — не вважаємо це жестом
    if (S.penSeen && S.fingerMode !== 'on' && !pointers.size && performance.now() - lastPenUp < 700) {
      ignoredTouches.add(e.pointerId);
      return;
    }
    pointers.set(e.pointerId, { sx, sy });
    // перо активне → пальці лише рухають дошку (захист від долоні)
    if (action && action.pointerType === 'pen') return;
    if (pointers.size >= 2 || !fingerDraws() || S.tool === 'hand' || !canEdit()) {
      if (action && action.kind !== 'gesture') cancelAction();
      startGesture();
      return;
    }
  }
  if (e.pointerType === 'pen' && action && action.viaTouch) return;
  if (e.pointerType === 'pen') stylusPending = null;
  if (e.pointerType === 'pen' && action) {
    if (action.pointerType !== 'pen') {
      // стилус важливіший за палець/долоню: скасовуємо жест і повертаємо дошку на місце
      if (action.kind === 'gesture') { S.cam = { ...action.cam }; camChanged(false); action = null; }
      else cancelAction();
    } else {
      // попередній штрих не отримав pointerup (буває на iPad) — завершуємо його
      endTool({ pointerType: 'pen', type: 'pointerup' });
    }
  }
  if (action) return;

  const panButton = e.button === 1 || (e.pointerType === 'mouse' && e.button === 2) || spaceDown;
  if (panButton || S.tool === 'hand' || !canEdit()) {
    action = { kind: 'pan', id: e.pointerId, pointerType: e.pointerType, sx, sy, cam: { ...S.cam } };
    canvas.style.cursor = 'grabbing';
    return;
  }
  if (e.button !== 0 && e.pointerType === 'mouse') return;
  startTool(e, sx, sy);
});

canvas.addEventListener('pointermove', (e) => {
  if (ignoredTouches.has(e.pointerId)) return;
  const { sx, sy } = pointFromEvent(e);
  if (e.pointerType === 'touch' && pointers.has(e.pointerId)) {
    pointers.set(e.pointerId, { sx, sy });
    if (action && action.kind === 'gesture') { moveGesture(); return; }
  }
  if (S.tool === 'eraser' && e.pointerType !== 'touch') {
    eraserCursor = { sx, sy, x: sx, y: sy };
    requestRender();
  }
  if (!action || action.id !== e.pointerId) return;
  if (action.kind === 'pan') {
    S.cam.x = action.cam.x - (sx - action.sx) / S.cam.z;
    S.cam.y = action.cam.y - (sy - action.sy) / S.cam.z;
    camChanged();
    return;
  }
  const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
  moveTool(evs.length ? evs : [e]);
});

function endPointer(e) {
  if (e.pointerType === 'pen') lastPenUp = performance.now();
  if (ignoredTouches.delete(e.pointerId)) return;
  if (e.pointerType === 'touch') {
    pointers.delete(e.pointerId);
    if (action && action.kind === 'gesture') {
      if (pointers.size === 0) action = null;
      else startGesture();
      return;
    }
  }
  if (!action || action.id !== e.pointerId) return;
  if (action.kind === 'pan') { action = null; setTool(S.tool); return; }
  const penDrawing = action.pointerType === 'pen' && (action.kind === 'draw' || action.kind === 'shape' || action.kind === 'snapped');
  if (e.type === 'pointercancel' && penDrawing) {
    // Safari на iPad іноді «забирає» швидкий штрих собі (pointercancel).
    // Не викидаємо його: продовжуємо за touch-подіями стилуса, а якщо їх нема — зберігаємо як є.
    const a = action;
    a.cancelled = true;
    setTimeout(() => { if (action === a && !a.touchSeen) endTool({ pointerType: 'pen', type: 'pointerup' }); }, 350);
    return;
  }
  if (e.type === 'pointercancel') cancelAction();
  else endTool(e);
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);

// ---- Safari/iPad: touch-події стилуса ----
// preventDefault не дає Safari сприйняти швидкі дотики стилуса як власний жест
// (подвійний дотик тощо), через який раніше губився кожен другий штрих.
// Якщо pointer-події все ж не прийшли — малюємо за touch-подіями стилуса.
let stylusPending = null;
function stylusEvent(t) {
  return { clientX: t.clientX, clientY: t.clientY, pressure: clamp(t.force || 0.5, 0.05, 1), shiftKey: false,
    pointerType: 'pen', pointerId: 'st' + t.identifier, button: 0, type: 'touch' };
}
function handleStylusTouches(kind, list) {
  for (const t of list) {
    if (t.touchType !== 'stylus') continue;
    const ev = stylusEvent(t);
    if (kind === 'start') {
      stylusPending = ev;
      if (!S.penSeen) { S.penSeen = true; updateFingerItem(); }
      continue;
    }
    if (kind === 'move') {
      if (!action && stylusPending && canEdit() && S.tool !== 'hand' && $('#modal').hidden) {
        const st = stylusPending; stylusPending = null;
        const { sx, sy } = pointFromEvent(st);
        startTool(st, sx, sy);
        if (action) action.viaTouch = true;
      }
      if (action && (action.viaTouch || action.cancelled)) { action.touchSeen = true; moveTool([ev]); }
    } else {
      stylusPending = null;
      if (action && (action.viaTouch || action.cancelled)) { lastPenUp = performance.now(); endTool(ev); }
    }
  }
}
for (const [type, kind] of [['touchstart', 'start'], ['touchmove', 'move'], ['touchend', 'end'], ['touchcancel', 'end']]) {
  canvas.addEventListener(type, (e) => { e.preventDefault(); handleStylusTouches(kind, e.changedTouches); }, { passive: false });
}
canvas.addEventListener('pointerleave', (e) => { if (e.pointerType !== 'touch' && !action) { eraserCursor = null; requestRender(); } });

// ---- жести двома пальцями ----
function startGesture() {
  const pts = [...pointers.values()];
  const c = centroid(pts);
  action = { kind: 'gesture', pointerType: 'touch', c, d: spread(pts), cam: { ...S.cam }, n: pts.length };
}
function moveGesture() {
  const pts = [...pointers.values()];
  if (pts.length !== action.n) { startGesture(); return; }
  const c = centroid(pts);
  let z = action.cam.z;
  if (pts.length >= 2 && action.d > 10) z = clamp(action.cam.z * (spread(pts) / action.d), MIN_Z, MAX_Z);
  const wx = action.c.sx / action.cam.z + action.cam.x;
  const wy = action.c.sy / action.cam.z + action.cam.y;
  S.cam = { z, x: wx - c.sx / z, y: wy - c.sy / z };
  camChanged();
}
const centroid = (pts) => ({ sx: pts.reduce((a, p) => a + p.sx, 0) / pts.length, sy: pts.reduce((a, p) => a + p.sy, 0) / pts.length });
const spread = (pts) => pts.length < 2 ? 0 : Math.hypot(pts[0].sx - pts[1].sx, pts[0].sy - pts[1].sy);

// ---- інструменти ----
let progressTimer = 0, progressSent = 0, laserBuf = [];

function startTool(e, sx, sy) {
  const p = toWorld(sx, sy);
  const base = { id: e.pointerId, pointerType: e.pointerType, sx, sy, start: p, moved: false };
  const tool = S.tool;

  if (tool === 'pen' || tool === 'marker') {
    const pr = e.pointerType === 'pen';
    S.draft = {
      id: uid(), page: S.page, type: 'stroke', tool, color: S.color, pr,
      width: SIZES[tool][S.sizeIdx], points: [[r1(p.x), r1(p.y), pr ? +(e.pressure || 0.5).toFixed(2) : 0.5]],
    };
    progressSent = 0;
    action = { ...base, kind: 'draw' };
    if (tool === 'pen' && S.holdShapes) armHold(sx, sy);
    scheduleProgress();
  } else if (tool === 'shape') {
    S.draft = { id: uid(), page: S.page, type: S.shape, color: S.color, width: SIZES.shape[S.sizeIdx], x1: r1(p.x), y1: r1(p.y), x2: r1(p.x), y2: r1(p.y) };
    action = { ...base, kind: 'shape' };
  } else if (tool === 'eraser') {
    action = { ...base, kind: 'erase', removed: [] };
    eraseAt(sx, sy);
  } else if (tool === 'laser') {
    S.draft = { type: 'laser', page: S.page, pts: [[p.x, p.y, performance.now()]] };
    laserBuf = [[r1(p.x), r1(p.y)]];
    action = { ...base, kind: 'laser' };
    scheduleProgress();
  } else if (tool === 'text' || tool === 'formula') {
    action = { ...base, kind: 'place' };
  } else if (tool === 'select') {
    startSelect(base, p, sx, sy, e);
  }
  requestRender();
}

function moveTool(evs) {
  const a = action;
  for (const e of evs) {
    const { sx, sy } = pointFromEvent(e);
    if (Math.hypot(sx - a.sx, sy - a.sy) > 4) a.moved = true;
    const p = toWorld(sx, sy);
    if (a.kind === 'draw') {
      const pts = S.draft.points;
      const last = pts[pts.length - 1];
      if (a.hold && Math.hypot(sx - a.hold.sx, sy - a.hold.sy) > 6) armHold(sx, sy);
      if (Math.hypot(p.x - last[0], p.y - last[1]) * S.cam.z < 0.8) continue;
      pts.push([r1(p.x), r1(p.y), S.draft.pr ? +(e.pressure || 0.5).toFixed(2) : 0.5]);
    } else if (a.kind === 'shape') {
      let { x, y } = p;
      const d = S.draft;
      if (d.type === 'line' || d.type === 'arrow') {
        // прилипання до горизонталі/вертикалі/45°
        const ang = Math.atan2(y - d.y1, x - d.x1), len = Math.hypot(x - d.x1, y - d.y1);
        const snap = Math.round(ang / (Math.PI / 4)) * (Math.PI / 4);
        if (Math.abs(ang - snap) < 0.06) { x = d.x1 + len * Math.cos(snap); y = d.y1 + len * Math.sin(snap); }
      } else if (e.shiftKey) {
        const s = Math.max(Math.abs(x - d.x1), Math.abs(y - d.y1));
        x = d.x1 + Math.sign(x - d.x1 || 1) * s; y = d.y1 + Math.sign(y - d.y1 || 1) * s;
      }
      d.x2 = r1(x); d.y2 = r1(y);
      scheduleProgress();
    } else if (a.kind === 'erase') {
      eraseAt(sx, sy);
    } else if (a.kind === 'laser') {
      S.draft.pts.push([p.x, p.y, performance.now()]);
      laserBuf.push([r1(p.x), r1(p.y)]);
    } else if (a.kind === 'move' || a.kind === 'scale' || a.kind === 'rubber') {
      moveSelect(a, p, e);
    }
  }
  if (a.kind === 'erase') { eraserCursor = { x: a.lastSx, y: a.lastSy }; }
  if (a.kind === 'draw' || a.kind === 'laser') scheduleProgress();
  requestRender();
}

function endTool(e) {
  const a = action;
  action = null;
  if (a.kind === 'draw') {
    const d = S.draft; S.draft = null;
    flushProgress(true, d);
    const erased = d.tool === 'pen' && S.scribbleErase ? scribbleTargets(d) : null;
    if (erased) {
      send({ t: 'progress-end', id: d.id });
      opRemove(erased);
      toast('Стерто закресленням', 'Скасувати', undo);
    } else opAdd([d]);
  } else if (a.kind === 'shape') {
    const d = S.draft; S.draft = null;
    if (Math.hypot(d.x2 - d.x1, d.y2 - d.y1) * S.cam.z < 4) { send({ t: 'progress-end', id: d.id }); }
    else opAdd([d]);
  } else if (a.kind === 'snapped') {
    const d = S.draft; S.draft = null;
    opAdd([d]);
  } else if (a.kind === 'erase') {
    if (a.removed.length) commit({ t: 'remove', objs: a.removed });
    if (e.pointerType === 'touch') eraserCursor = null;
  } else if (a.kind === 'laser') {
    flushProgress(true);
    S.lasers.set('me', { page: S.page, pts: S.draft.pts, t: performance.now() });
    S.draft = null;
  } else if (a.kind === 'place') {
    if (!a.moved) {
      // тап по існуючому тексту/формулі — редагуємо
      const p = a.start;
      const tol = 6 / S.cam.z;
      const target = topHit(p, tol, (o) => (S.tool === 'text' ? o.type === 'text' : o.type === 'math'));
      if (target) editObject(target);
      else if (S.tool === 'text') openText(p);
      else openFormula(p);
    }
  } else if (a.kind === 'move' || a.kind === 'scale' || a.kind === 'rubber') {
    endSelect(a, e);
  }
  requestRender();
}

function cancelAction() {
  if (!action) return;
  if (action.kind === 'draw' || action.kind === 'shape' || action.kind === 'snapped') {
    if (S.draft) send({ t: 'progress-end', id: S.draft.id });
  }
  if (action.kind === 'erase' && action.removed.length) commit({ t: 'remove', objs: action.removed });
  if (moving) { moving = null; positionSelMenu(); }
  rubber = null;
  S.draft = null;
  action = null;
  requestRender();
}

// живе транслювання штриха іншим
function scheduleProgress() {
  if (progressTimer) return;
  progressTimer = setTimeout(() => { progressTimer = 0; flushProgress(false); }, 45);
}
function flushProgress(final, d = S.draft) {
  if (!d) return;
  if (d.type === 'stroke') {
    if (final) return; // фінальний об'єкт прийде через add
    const pts = d.points.slice(progressSent);
    if (!pts.length) return;
    const msg = { t: 'progress', id: d.id, page: d.page, pts };
    if (progressSent === 0) msg.base = { tool: d.tool, color: d.color, width: d.width, pr: d.pr };
    progressSent = d.points.length;
    send(msg);
  } else if (d.type === 'laser') {
    if (laserBuf.length) { send({ t: 'laser', page: d.page, pts: laserBuf }); laserBuf = []; }
  } else if (!final) {
    send({ t: 'progress', id: d.id, obj: d });
  }
}

// ---- утримання стилуса: перетворення штриха на рівну фігуру ----
let holdTimer = 0;
function armHold(sx, sy) {
  clearTimeout(holdTimer);
  const a = action;
  a.hold = { sx, sy };
  holdTimer = setTimeout(() => onHold(a), 550);
}
function onHold(a) {
  if (action !== a || a.kind !== 'draw' || !S.draft || S.draft.type !== 'stroke') return;
  const d = S.draft;
  const shape = recognizeShape(d.points, S.cam.z);
  if (!shape) return;
  const obj = { id: d.id, page: d.page, color: d.color, width: r1(Math.max(1.5, d.width * 0.75)), ...shape };
  S.draft = obj;
  // відрізок можна далі тягнути за кінець, інші фігури фіксуються
  a.kind = shape.type === 'line' ? 'shape' : 'snapped';
  a.hold = null;
  send({ t: 'progress', id: obj.id, obj });
  requestRender();
}

const dist2 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
function rdp(pts, eps) {
  if (pts.length < 3) return pts.slice();
  const a = pts[0], b = pts[pts.length - 1];
  let idx = -1, max = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const d = distSeg(pts[i][0], pts[i][1], a[0], a[1], b[0], b[1]);
    if (d > max) { max = d; idx = i; }
  }
  if (max <= eps) return [a, b];
  const l = rdp(pts.slice(0, idx + 1), eps), r = rdp(pts.slice(idx), eps);
  return l.slice(0, -1).concat(r);
}
function cornerAngle(prev, cur, next) {
  const a1 = Math.atan2(prev[1] - cur[1], prev[0] - cur[0]), a2 = Math.atan2(next[1] - cur[1], next[0] - cur[0]);
  let d = Math.abs(a1 - a2); if (d > Math.PI) d = 2 * Math.PI - d;
  return d; // π = пряма, 0 = гострий розворот
}
function snapAngle(x1, y1, x2, y2) {
  const ang = Math.atan2(y2 - y1, x2 - x1), len = Math.hypot(x2 - x1, y2 - y1);
  const snap = Math.round(ang / (Math.PI / 4)) * (Math.PI / 4);
  if (Math.abs(ang - snap) < 0.08) return [x1 + len * Math.cos(snap), y1 + len * Math.sin(snap)];
  return [x2, y2];
}

function recognizeShape(raw, z) {
  // прибираємо «тремтіння» в кінці, поки стилус утримують
  let pts = raw.map((q) => [q[0], q[1]]);
  const endP = pts[pts.length - 1];
  while (pts.length > 2 && dist2(pts[pts.length - 2], endP) < 5 / z) pts.splice(pts.length - 2, 1);
  if (pts.length < 3) return null;
  let len = 0;
  for (let i = 1; i < pts.length; i++) len += dist2(pts[i - 1], pts[i]);
  if (len * z < 28) return null;
  const xs = pts.map((q) => q[0]), ys = pts.map((q) => q[1]);
  const bx0 = Math.min(...xs), bx1 = Math.max(...xs), by0 = Math.min(...ys), by1 = Math.max(...ys);
  const diag = Math.hypot(bx1 - bx0, by1 - by0);
  const a = pts[0], b = pts[pts.length - 1], chord = dist2(a, b);

  // 1) відрізок
  let maxDev = 0;
  for (const q of pts) maxDev = Math.max(maxDev, distSeg(q[0], q[1], a[0], a[1], b[0], b[1]));
  if (chord > 0 && maxDev < Math.max(0.08 * chord, 5 / z)) {
    const [x2, y2] = snapAngle(a[0], a[1], b[0], b[1]);
    return { type: 'line', x1: r1(a[0]), y1: r1(a[1]), x2: r1(x2), y2: r1(y2) };
  }

  const closed = chord < Math.max(0.25 * diag, 14 / z);
  if (closed) {
    // еліпс / коло
    const cx = (bx0 + bx1) / 2, cy = (by0 + by1) / 2, rx = (bx1 - bx0) / 2, ry = (by1 - by0) / 2;
    let err = 0;
    for (const q of pts) err += Math.abs(Math.hypot((q[0] - cx) / (rx || 1), (q[1] - cy) / (ry || 1)) - 1);
    err /= pts.length;
    // кути багатокутника
    const ring = pts.slice();
    let far = 0, fd = 0;
    ring.forEach((q, i) => { const d = dist2(q, ring[0]); if (d > fd) { fd = d; far = i; } });
    const eps = 0.08 * diag;
    let poly = rdp(ring.slice(0, far + 1), eps).slice(0, -1).concat(rdp(ring.slice(far), eps));
    poly.pop(); // кінцева точка ≈ початкова
    // прибираємо майже прямі «кути» та злиплі вершини
    let changed = true;
    while (changed && poly.length > 3) {
      changed = false;
      for (let i = 0; i < poly.length; i++) {
        const prev = poly[(i - 1 + poly.length) % poly.length], next = poly[(i + 1) % poly.length];
        if (cornerAngle(prev, poly[i], next) > 2.6 || dist2(prev, poly[i]) < 0.12 * diag) { poly.splice(i, 1); changed = true; break; }
      }
    }
    const isPoly = poly.length === 3 || poly.length === 4;
    if (err < 0.1 || (!isPoly && err < 0.16)) {
      let rX = rx, rY = ry;
      if (rx / ry > 0.82 && rx / ry < 1.22) rX = rY = (rx + ry) / 2; // майже коло → коло
      return { type: 'ellipse', x1: r1(cx - rX), y1: r1(cy - rY), x2: r1(cx + rX), y2: r1(cy + rY) };
    }
    if (poly.length === 4) {
      const axis = poly.every((q, i) => {
        const n = poly[(i + 1) % 4];
        const ang = Math.abs(Math.atan2(n[1] - q[1], n[0] - q[0])) % (Math.PI / 2);
        return ang < 0.22 || ang > Math.PI / 2 - 0.22;
      });
      if (axis) {
        const px = poly.map((q) => q[0]), py = poly.map((q) => q[1]);
        return { type: 'rect', x1: r1(Math.min(...px)), y1: r1(Math.min(...py)), x2: r1(Math.max(...px)), y2: r1(Math.max(...py)) };
      }
    }
    if (isPoly) return { type: 'polygon', closed: true, pts: poly.map((q) => [r1(q[0]), r1(q[1])]) };
    return null;
  }
  // 2) ламана з 2–3 ланок (кут, «зигзаг»)
  const poly = rdp(pts, Math.max(0.06 * diag, 4 / z));
  if (poly.length === 3 || poly.length === 4) {
    return { type: 'polygon', closed: false, pts: poly.map((q) => [r1(q[0]), r1(q[1])]) };
  }
  return null;
}

// ---- закреслення: густий зигзаг поверх об'єктів стирає їх ----
function scribbleTargets(d) {
  const pts = d.points, z = S.cam.z;
  if (pts.length < 12) return null;
  const xs = pts.map((q) => q[0]), ys = pts.map((q) => q[1]);
  const b = { x: Math.min(...xs), y: Math.min(...ys) };
  b.w = Math.max(...xs) - b.x; b.h = Math.max(...ys) - b.y;
  const maxDim = Math.max(b.w, b.h);
  if (maxDim * z < 12) return null;
  let len = 0;
  for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  if (len < 3 * maxDim) return null;
  // кількість розворотів (з гістерезисом) уздовж x та y
  const th = Math.max(0.12 * maxDim, 5 / z);
  const reversals = (k) => {
    let dir = 0, lo = pts[0][k], hi = lo, ext = lo, n = 0;
    for (const q of pts) {
      const v = q[k];
      if (dir === 0) {
        lo = Math.min(lo, v); hi = Math.max(hi, v);
        if (v - lo > th) { dir = 1; ext = v; } else if (hi - v > th) { dir = -1; ext = v; }
      } else if (dir === 1) {
        if (v > ext) ext = v; else if (ext - v > th) { n++; dir = -1; ext = v; }
      } else if (v < ext) ext = v;
      else if (v - ext > th) { n++; dir = 1; ext = v; }
    }
    return n;
  };
  if (Math.max(reversals(0), reversals(1)) < 5) return null; // «ш» чи «m» мають лише 4
  const pad = 6 / z;
  const sb = { x: b.x - pad, y: b.y - pad, w: b.w + 2 * pad, h: b.h + 2 * pad };
  const tol = d.width / 2 + 2 / z;
  // рівномірні точки вздовж усього закреслення (швидкий рух дає рідкі вершини)
  const step = 3 / z, samples = [];
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
    const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / step));
    for (let k = 0; k < n; k++) samples.push({ x: x0 + (x1 - x0) * k / n, y: y0 + (y1 - y0) * k / n });
  }
  const ids = [];
  for (const o of S.objects.values()) {
    if (o.page !== S.page || o.type === 'graph' || o.type === 'image') continue;
    const ob = bbox(o);
    if (!ob || !intersects(ob, sb)) continue;
    // об'єкт має бути здебільшого всередині закреслення
    const pb = { x: ob.x - pad, y: ob.y - pad, w: ob.w + 2 * pad, h: ob.h + 2 * pad };
    const ix = Math.max(0, Math.min(pb.x + pb.w, sb.x + sb.w) - Math.max(pb.x, sb.x));
    const iy = Math.max(0, Math.min(pb.y + pb.h, sb.y + sb.h) - Math.max(pb.y, sb.y));
    if (ix * iy < 0.5 * pb.w * pb.h) continue;
    let hits = 0;
    for (const q of samples) if (hit(o, q, tol) && ++hits >= 2) break;
    if (hits >= 2) ids.push(o.id);
  }
  return ids.length ? ids : null;
}

function topHit(p, tol, filter = () => true) {
  const list = [...S.objects.values()].filter((o) => o.page === S.page && filter(o));
  for (let i = list.length - 1; i >= 0; i--) if (hit(list[i], p, tol)) return list[i];
  return null;
}

function eraseAt(sx, sy) {
  const r = SIZES.eraser[S.sizeIdx];
  action.lastSx = sx; action.lastSy = sy;
  eraserCursor = { x: sx, y: sy };
  const p = toWorld(sx, sy);
  const tol = r / S.cam.z;
  const ids = [];
  for (const o of S.objects.values()) {
    if (o.page !== S.page) continue;
    if (o.type === 'image' || o.type === 'math' || o.type === 'text') {
      // великі об'єкти гумкою не стираємо випадково — тільки при влученні в центральну частину
      const b = bbox(o);
      if (!inside(p, { x: b.x + b.w * 0.2, y: b.y + b.h * 0.2, w: b.w * 0.6, h: b.h * 0.6 })) continue;
      if (o.type === 'image') continue;
    }
    if (hit(o, p, tol)) ids.push(o.id);
  }
  if (!ids.length) return;
  const objs = ids.map((id) => S.objects.get(id));
  for (const id of ids) S.objects.delete(id);
  action.removed.push(...objs);
  send({ t: 'remove', ids });
}

// ---- виділення та переміщення ----
function startSelect(base, p, sx, sy, e) {
  const tol = 8 / S.cam.z;
  // ручка масштабування
  const sb = S.selection.size ? selectionBBox() : null;
  if (sb && scalable()) {
    const hs = toScreen(sb.x + sb.w, sb.y + sb.h);
    if (Math.hypot(sx - (hs.x + 4), sy - (hs.y + 4)) < 18) {
      beginMove({ ...base, kind: 'scale', anchor: { x: sb.x, y: sb.y }, sb });
      return;
    }
  }
  const now = performance.now();
  const dbl = now - lastTap.t < 350 && Math.hypot(sx - lastTap.x, sy - lastTap.y) < 20;
  lastTap = { t: now, x: sx, y: sy };

  if (sb && inside(p, sb, tol) && !e.shiftKey) {
    if (dbl && S.selection.size === 1) { editObject(selectedObjs()[0]); return; }
    beginMove({ ...base, kind: 'move' });
    return;
  }
  const target = topHit(p, tol);
  if (target) {
    if (e.shiftKey) { S.selection.has(target.id) ? S.selection.delete(target.id) : S.selection.add(target.id); }
    else S.selection = new Set([target.id]);
    selectionChanged();
    if (dbl) { editObject(target); return; }
    beginMove({ ...base, kind: 'move' });
    return;
  }
  if (!e.shiftKey) { S.selection.clear(); selectionChanged(); }
  rubber = { x: p.x, y: p.y, w: 0, h: 0 };
  action = { ...base, kind: 'rubber' };
}

function beginMove(a) {
  const objs = selectedObjs().filter((o) => o.type !== 'graph');
  if (!objs.length) { action = null; return; }
  moving = { ids: new Set(objs.map((o) => o.id)), originals: objs, current: objs };
  action = a;
  $('#selMenu').hidden = true;
}

function moveSelect(a, p, e) {
  if (a.kind === 'rubber') {
    rubber = { x: Math.min(a.start.x, p.x), y: Math.min(a.start.y, p.y), w: Math.abs(p.x - a.start.x), h: Math.abs(p.y - a.start.y) };
    return;
  }
  if (a.kind === 'move') {
    const dx = p.x - a.start.x, dy = p.y - a.start.y;
    moving.current = moving.originals.map((o) => xform(o, dx, dy));
  } else if (a.kind === 'scale') {
    const { anchor, sb } = a;
    const s = clamp(Math.max((p.x - anchor.x) / sb.w, (p.y - anchor.y) / sb.h), 0.05, 50);
    moving.current = moving.originals.map((o) => xform(o, 0, 0, s, anchor.x, anchor.y));
  }
}

function endSelect(a) {
  if (a.kind === 'rubber') {
    const r = rubber; rubber = null;
    if (r && (r.w > 2 / S.cam.z || r.h > 2 / S.cam.z)) {
      for (const o of S.objects.values()) {
        if (o.page !== S.page) continue;
        const b = bbox(o);
        if (b && b.x >= r.x && b.y >= r.y && b.x + b.w <= r.x + r.w && b.y + b.h <= r.y + r.h) S.selection.add(o.id);
      }
    }
    selectionChanged();
    return;
  }
  const m = moving; moving = null;
  if (m && a.moved) opUpdate(m.current, m.originals);
  positionSelMenu();
}

// ---- колесо миші / тачпад ----
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const { sx, sy } = pointFromEvent(e);
  if (e.ctrlKey || e.metaKey) zoomAt(sx, sy, S.cam.z * Math.exp(-e.deltaY * 0.01));
  else {
    S.cam.x += (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) / S.cam.z;
    S.cam.y += (e.shiftKey && !e.deltaX ? 0 : e.deltaY) / S.cam.z;
    camChanged();
  }
}, { passive: false });
// Safari: жест масштабування тачпадом
document.addEventListener('gesturestart', (e) => e.preventDefault());
document.addEventListener('gesturechange', (e) => e.preventDefault());

$('#zoomIn').onclick = () => zoomAt(W / 2, H / 2, S.cam.z * 1.25);
$('#zoomOut').onclick = () => zoomAt(W / 2, H / 2, S.cam.z / 1.25);
$('#zoomLabel').onclick = () => zoomAt(W / 2, H / 2, 1);

// ---- клавіатура ----
const KEYS = { v: 'select', h: 'hand', p: 'pen', m: 'marker', e: 'eraser', s: 'shape', t: 'text', f: 'formula', l: 'laser' };
document.addEventListener('keydown', (e) => {
  if (e.target.closest('input, textarea, select') || !$('#modal').hidden) return;
  const k = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && (k === 'z' || k === 'я')) { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if ((e.ctrlKey || e.metaKey) && (k === 'y' || k === 'н')) { e.preventDefault(); redo(); return; }
  if (e.key === ' ') { spaceDown = true; canvas.style.cursor = 'grab'; return; }
  if ((e.key === 'Delete' || e.key === 'Backspace') && S.selection.size && canEdit()) { opRemove([...S.selection]); return; }
  if (e.key === 'Escape') { S.selection.clear(); selectionChanged(); hideMenus(); return; }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (KEYS[k]) setTool(KEYS[k]);
  else if (k === 'g') openGraph();
  else if (k >= '1' && k <= '3') setSize(+k - 1);
});
document.addEventListener('keyup', (e) => { if (e.key === ' ') { spaceDown = false; setTool(S.tool); } });

// =====================================================================
// Модальні вікна
// =====================================================================
let modalView = null, modalOk = null;

function openModal(view, onOk, focusSel) {
  modalView = view; modalOk = onOk;
  $$('#modal section').forEach((s) => s.classList.toggle('on', s.dataset.view === view));
  $('#modal').hidden = false;
  if (focusSel) { const el = $(focusSel); el.focus(); if (el.tagName === 'INPUT') el.select(); }
}
function closeModal() { $('#modal').hidden = true; modalView = null; modalOk = null; }
$('#modal').addEventListener('click', (e) => {
  if (e.target.id === 'modal' && modalView !== 'name') closeModal();
  if (e.target.closest('[data-cancel]')) closeModal();
  if (e.target.closest('[data-ok]') && modalOk) { if (modalOk() !== false) closeModal(); }
  const cp = e.target.closest('[data-copy]');
  if (cp) {
    const inp = $('#' + cp.dataset.copy);
    inp.select();
    (navigator.clipboard ? navigator.clipboard.writeText(inp.value) : Promise.reject()).catch(() => document.execCommand('copy'));
    cp.textContent = 'Скопійовано ✓';
    setTimeout(() => (cp.textContent = 'Копіювати'), 1500);
  }
});
$('#modal').addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && modalView !== 'name') closeModal();
  if (e.key === 'Enter' && (e.target.tagName === 'INPUT' || ((e.ctrlKey || e.metaKey) && e.target.tagName === 'TEXTAREA'))) {
    e.preventDefault();
    if (modalOk && modalOk() !== false) closeModal();
  }
});

// ---- ім'я ----
function askName(first) {
  $('#nameInput').value = S.name;
  openModal('name', () => {
    const v = $('#nameInput').value.trim();
    if (!v) { $('#nameInput').focus(); return false; }
    S.name = v.slice(0, 32);
    store.set('mb-name', S.name);
    if (first) connect(); else send({ t: 'rename', name: S.name });
  }, '#nameInput');
}

// ---- текст ----
function openText(p, existing) {
  $('#textInput').value = existing ? existing.text : '';
  $('#modal [data-view=text] [data-ok]').textContent = existing ? 'Зберегти' : 'Додати';
  openModal('text', () => {
    const text = $('#textInput').value.replace(/\s+$/, '');
    if (existing) {
      if (!text) opRemove([existing.id]);
      else opUpdate([{ ...existing, text }], [existing]);
      return;
    }
    if (!text) return;
    opAdd([{ id: uid(), page: S.page, type: 'text', x: r1(p.x), y: r1(p.y), text, color: S.color, size: SIZES.text[S.sizeIdx] }]);
  }, '#textInput');
}

// ---- формула ----
const PALETTE = [
  ['x²', '^{2}'], ['xⁿ', '^{|}'], ['x₁', '_{|}'], ['a/b', '\\frac{|}{}'], ['√', '\\sqrt{|}'], ['ⁿ√', '\\sqrt[|]{}'],
  ['( )', '\\left( | \\right)'], ['|x|', '\\left| | \\right|'], ['{', '\\begin{cases} | \\\\  \\end{cases}'],
  ['π', '\\pi'], ['±', '\\pm'], ['·', '\\cdot'], ['×', '\\times'], ['÷', '\\div'], ['≠', '\\ne'], ['≈', '\\approx'],
  ['≤', '\\le'], ['≥', '\\ge'], ['∞', '\\infty'], ['°', '^{\\circ}'], ['∠', '\\angle'], ['△', '\\triangle'], ['⊥', '\\perp'], ['∥', '\\parallel'],
  ['α', '\\alpha'], ['β', '\\beta'], ['γ', '\\gamma'], ['Δ', '\\Delta'], ['φ', '\\varphi'], ['θ', '\\theta'],
  ['∈', '\\in'], ['ℝ', '\\mathbb{R}'], ['∅', '\\varnothing'], ['∪', '\\cup'], ['∩', '\\cap'], ['⇒', '\\Rightarrow'], ['⇔', '\\Leftrightarrow'],
  ['→', '\\to'], ['vec', '\\vec{|}'], ['AB̄', '\\overline{|}'], ['sin', '\\sin '], ['cos', '\\cos '], ['tg', '\\operatorname{tg} '], ['ctg', '\\operatorname{ctg} '],
  ['log', '\\log_{|}'], ['ln', '\\ln '], ['lim', '\\lim_{x \\to |}'], ['Σ', '\\sum_{i=1}^{n}'], ['∫', '\\int_{|}^{}'], ['f′', "f'(x)"],
];
function buildPalette() {
  const box = $('#palette');
  for (const [label, tex] of PALETTE) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = label; b.title = tex.replace('|', '');
    b.onclick = () => insertTex(tex);
    box.appendChild(b);
  }
}
function insertTex(tex) {
  const ta = $('#mathInput');
  const s = ta.selectionStart ?? ta.value.length, e = ta.selectionEnd ?? ta.value.length;
  const caret = tex.indexOf('|');
  const clean = tex.replace('|', '');
  ta.value = ta.value.slice(0, s) + clean + ta.value.slice(e);
  const pos = s + (caret >= 0 ? caret : clean.length);
  ta.focus();
  ta.setSelectionRange(pos, pos);
  updateMathPreview();
}
let previewTimer = 0;
function updateMathPreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => {
    const box = $('#mathPreview');
    const v = $('#mathInput').value.trim();
    if (!mathReady) { box.innerHTML = '<span class="muted">Завантаження формул…</span>'; return; }
    if (!v) { box.innerHTML = '<span class="muted">Попередній перегляд</span>'; return; }
    try { box.innerHTML = ''; box.appendChild(window.MathJax.tex2svg(v, { display: true })); }
    catch { box.innerHTML = '<span class="muted">Помилка у формулі</span>'; }
  }, 120);
}
$('#mathInput').addEventListener('input', updateMathPreview);

function openFormula(p, existing) {
  $('#mathInput').value = existing ? existing.latex : '';
  $('#modal [data-view=formula] [data-ok]').textContent = existing ? 'Зберегти' : 'Додати';
  updateMathPreview();
  openModal('formula', () => {
    const latex = $('#mathInput').value.trim();
    if (existing) {
      if (!latex) opRemove([existing.id]);
      else opUpdate([{ ...existing, latex }], [existing]);
      return;
    }
    if (!latex) return;
    opAdd([{ id: uid(), page: S.page, type: 'math', x: r1(p.x), y: r1(p.y), latex, color: S.color, size: SIZES.text[S.sizeIdx] }]);
  }, '#mathInput');
}

// ---- графік ----
const GRAPH_EXAMPLES = ['x^2', '2x+1', '-x^2+4', 'sin(x)', '1/x', 'sqrt(x)', '|x|', '(x-1)^3'];
function buildGraphChips() {
  const box = $('#graphChips');
  for (const ex of GRAPH_EXAMPLES) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = ex;
    b.onclick = () => { $('#graphInput').value = ex; checkGraph(); $('#graphInput').focus(); };
    box.appendChild(b);
  }
}
function checkGraph() {
  try { compileExpr($('#graphInput').value); $('#graphErr').textContent = ''; return true; }
  catch (err) { $('#graphErr').textContent = $('#graphInput').value.trim() ? err.message : ''; return false; }
}
$('#graphInput').addEventListener('input', checkGraph);

function openGraph(existing) {
  if (!canEdit()) return;
  $('#graphInput').value = existing ? existing.expr : '';
  $('#graphErr').textContent = '';
  $('#modal [data-view=graph] [data-ok]').textContent = existing ? 'Зберегти' : 'Побудувати';
  openModal('graph', () => {
    const expr = $('#graphInput').value.trim();
    if (!expr || !checkGraph()) { if (!expr) $('#graphErr').textContent = 'Введіть функцію'; return false; }
    if (existing) { opUpdate([{ ...existing, expr }], [existing]); return; }
    opAdd([{ id: uid(), page: S.page, type: 'graph', expr, color: S.color === '#1e1e1e' ? '#1971c2' : S.color }]);
    if (pageBg(S.page) !== 'coords') {
      send({ t: 'page-bg', page: S.page, bg: 'coords' });
      toast('Фон змінено на координатну площину');
    }
    // показати початок координат, якщо його не видно
    const o = toScreen(0, 0);
    if (o.x < 0 || o.x > W || o.y < 0 || o.y > H) {
      S.cam.x = -W / 2 / S.cam.z; S.cam.y = -H / 2 / S.cam.z;
      camChanged();
    }
  }, '#graphInput');
}

// ---- зображення ----
$('#fileInput').addEventListener('change', (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (f) insertImageFile(f);
});
async function insertImageFile(file, at) {
  if (!canEdit()) return;
  try {
    const bmp = await loadImageEl(file);
    const max = 1600;
    const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const cw = Math.round(bmp.width * k), ch = Math.round(bmp.height * k);
    const cv = document.createElement('canvas');
    cv.width = cw; cv.height = ch;
    const c2 = cv.getContext('2d');
    c2.fillStyle = '#fff'; c2.fillRect(0, 0, cw, ch);
    c2.drawImage(bmp, 0, 0, cw, ch);
    const src = cv.toDataURL('image/jpeg', 0.85);
    const vw = W / S.cam.z, vh = H / S.cam.z;
    const sc = Math.min(1, (vw * 0.6) / cw, (vh * 0.6) / ch);
    const w = r1(cw * sc), h = r1(ch * sc);
    const c = at || toWorld(W / 2, H / 2);
    const o = { id: uid(), page: S.page, type: 'image', x: r1(c.x - w / 2), y: r1(c.y - h / 2), w, h, src };
    opAdd([o]);
    setTool('select');
    S.selection = new Set([o.id]); selectionChanged();
  } catch (err) {
    console.error(err);
    toast('Не вдалося вставити зображення');
  }
}
function loadImageEl(file) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); res(img); };
    img.onerror = rej;
    img.src = url;
  });
}
document.addEventListener('paste', (e) => {
  if (e.target.closest('input, textarea')) return;
  const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
  if (item) { e.preventDefault(); insertImageFile(item.getAsFile()); }
});
canvas.addEventListener('dragover', (e) => e.preventDefault());
canvas.addEventListener('drop', (e) => {
  e.preventDefault();
  const f = [...e.dataTransfer.files].find((x) => x.type.startsWith('image/'));
  if (f) { const { sx, sy } = pointFromEvent(e); insertImageFile(f, toWorld(sx, sy)); }
});

// ---- поділитися ----
$('#shareBtn').onclick = () => {
  hideMenus();
  const base = BOARD_URL;
  $('#studentLink').value = base;
  $('#roomCode').textContent = roomId;
  $('#teacherLink').value = teacherKey ? base + '#k=' + teacherKey : '';
  $('#lockToggle').checked = S.locked;
  $('#nativeShare').hidden = !navigator.share;
  openModal('share', null);
};
$('#nativeShare').onclick = () => navigator.share({ title: 'Математична дошка', text: 'Приєднуйтесь до дошки', url: BOARD_URL }).catch(() => {});
$('#lockToggle').onchange = (e) => send({ t: 'lock', locked: e.target.checked });

// ---- меню ----
function hideMenus() { $('#menu').hidden = true; $('#usersPanel').hidden = true; $('#shapeMenu').hidden = S.tool !== 'shape' || $('#shapeMenu').hidden; }
$('#menuBtn').onclick = (e) => { e.stopPropagation(); const m = $('#menu'); const was = m.hidden; hideMenus(); m.hidden = !was; };
$('#usersBtn').onclick = (e) => { e.stopPropagation(); const m = $('#usersPanel'); const was = m.hidden; hideMenus(); m.hidden = !was; };
document.addEventListener('pointerdown', (e) => {
  if (!e.target.closest('#menu, #menuBtn, #usersPanel, #usersBtn')) { $('#menu').hidden = true; $('#usersPanel').hidden = true; }
  if (!e.target.closest('#shapeMenu, #shapeBtn')) $('#shapeMenu').hidden = true;
});
$('#followBtn').onclick = () => setFollow(true);

function updateFingerItem() {
  const label = { auto: S.penSeen ? 'авто (стілус знайдено — пальцем рух)' : 'авто', on: 'так', off: 'ні (пальцем лише рух)' }[S.fingerMode];
  $('#fingerItem').textContent = 'Малювати пальцем: ' + label;
  $('#holdItem').textContent = 'Утримання стилуса → рівна фігура: ' + (S.holdShapes ? 'так' : 'ні');
  $('#scribbleItem').textContent = 'Стирати закресленням: ' + (S.scribbleErase ? 'так' : 'ні');
}
function confirmDlg(title, text, onYes) {
  $('#confirmTitle').textContent = title;
  $('#confirmText').textContent = text;
  openModal('confirm', onYes);
}
$('#menu').addEventListener('click', (e) => {
  const b = e.target.closest('[data-menu]');
  if (!b) return;
  const act = b.dataset.menu;
  if (act === 'hold' || act === 'scribble') {
    const k = act === 'hold' ? 'holdShapes' : 'scribbleErase';
    S[k] = !S[k];
    store.set(act === 'hold' ? 'mb-hold' : 'mb-scribble', S[k] ? 'on' : 'off');
    updateFingerItem();
    return;
  }
  if (act === 'finger') {
    S.fingerMode = { auto: 'on', on: 'off', off: 'auto' }[S.fingerMode];
    store.set('mb-finger', S.fingerMode);
    updateFingerItem();
    return;
  }
  $('#menu').hidden = true;
  if (act === 'export') exportPNG();
  else if (act === 'rename') askName(false);
  else if (act === 'clear') confirmDlg('Очистити сторінку?', 'Усе, що є на цій сторінці, буде видалено для всіх учасників.', () => {
    const objs = [...S.objects.values()].filter((o) => o.page === S.page);
    if (objs.length) opRemove(objs.map((o) => o.id));
  });
  else if (act === 'delpage') {
    if (S.pages.length <= 1) { toast('Це єдина сторінка'); return; }
    confirmDlg('Видалити сторінку?', 'Сторінку та все на ній буде видалено для всіх учасників.', () => send({ t: 'page-remove', page: S.page }));
  }
});

// ---- експорт ----
function exportPNG() {
  const objs = [...S.objects.values()].filter((o) => o.page === S.page);
  let b = selectionBBox(objs.filter((o) => o.type !== 'graph'));
  const view = { x: S.cam.x, y: S.cam.y, w: W / S.cam.z, h: H / S.cam.z };
  if (!b || objs.some((o) => o.type === 'graph')) {
    if (!b) b = view;
    else { const x1 = Math.max(b.x + b.w, view.x + view.w), y1 = Math.max(b.y + b.h, view.y + view.h); b = { x: Math.min(b.x, view.x), y: Math.min(b.y, view.y) }; b.w = x1 - b.x; b.h = y1 - b.y; }
  }
  const pad = 40;
  const scale = Math.min(2, 8000 / Math.max(b.w + pad * 2, b.h + pad * 2));
  const w = b.w + pad * 2, h = b.h + pad * 2;
  const cv = document.createElement('canvas');
  cv.width = Math.round(w * scale); cv.height = Math.round(h * scale);
  const cam = { x: b.x - pad, y: b.y - pad, z: 1 };
  const sel = S.selection; S.selection = new Set();
  render(cv.getContext('2d'), cam, w, h, scale, false);
  S.selection = sel;
  cv.toBlob((blob) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `doshka-${roomId}-${pageIndex() + 1}.png`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }, 'image/png');
}

// =====================================================================
// Старт
// =====================================================================
buildColors();
buildPalette();
buildGraphChips();
setColor(COLORS[0]);
setSize(1);
setShape('line');
setTool('pen');
updateFingerItem();
resize();
S.cam = defaultCam();
camChanged(false);
if (S.name) connect(); else askName(true);

// для автотестів
window.__board = { S, compileExpr, scribbleTargets, recognizeShape, handleStylusTouches };
