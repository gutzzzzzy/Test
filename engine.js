/**
 * core/engine.js — reusable Pear Folk 3D character + world engine (story-agnostic)
 *
 * • Canonical Pear Folk 3D rig (1.8 m, cel-shaded toon + inverted-hull ink), ported 1:1 from the
 *   builder: faces, coats, boots, hair, hats, heritage and body tables. Same seed + options → same person.
 * • Living layer: breathing, blinks, weight shift, head-look targets, distance-phased walk/sprint
 *   (no foot sliding), FK/IK blend (crouch · sit · cards · drive · pedal), painted expressions,
 *   hat pop, steam, dust, squash/stretch turns, hand sockets + equipProp (hold / hang / raw).
 * • Deterministic Verlet coat cloth (gravity, inertia, sway; collides with pelvis, legs, floor,
 *   seats and world solids). Pre-settled on placeAt() and setAction() cuts → shard-safe renders.
 * • WorldPhysics: per-set solids (box / cylinder / dynamic) and liquids (never support, wade drag, rings).
 * • resolveCamera: camera no-clip guard (solids, people, line of sight, moving hazards, floor/ceiling).
 *
 * three.js r160 (ES module, import map "three")
 *
 *   const puffs   = new PuffSystem(scene);
 *   const physics = new WorldPhysics({ groundY: 0 }).attach(scene);
 *   const cast    = new Cast(puffs);
 *   const ann     = cast.add(new PearFolk({ seed: 'ann', sex: 'female', bodyType: 'pear' }));
 *   scene.add(ann.root);
 *   ann.placeAt(0, 0, 0).walkTo({ x: 4, z: 2 }).setExpression('calm').setLookTarget(someObject);
 *   // per frame:
 *   cast.update(dt, t, physics, 'setA');  physics.update(dt);
 *   resolveCamera(camera, desiredPos, ann, { physics, cast, hazards: [movingWall], activeSet: 'setA' });
 *
 * Determinism: every update depends only on (seed, options, call sequence, dt, t). Feed a fixed dt
 * per frame and cut with placeAt()/setAction(..., { cut: true }) at shot starts.
 */
import * as THREE from 'three';

/* ═══════════════════════ 1. SMALL HELPERS ═══════════════════════ */
export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const lerp = (a, b, k) => a + (b - a) * k;
export const damp = (a, b, lambda, dt) => a + (b - a) * (1 - Math.exp(-lambda * dt));
export const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
export const easeOutBack = (u, s = 1.6) => 1 + (s + 1) * Math.pow(u - 1, 3) + s * Math.pow(u - 1, 2);
export function angleDiff(a, b) {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function isShown(o) { while (o) { if (!o.visible) return false; o = o.parent; } return true; }

/* Pear Folk builder's own RNG + hash (kept identical so seeds reproduce the same people) */
const pfRng = (e) => () => {
  e |= 0; e = (e + 1831565813) | 0;
  let t = Math.imul(e ^ (e >>> 15), 1 | e);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pfHash = (s) => { let t = 2166136261; for (const ch of String(s)) { t ^= ch.charCodeAt(0); t = Math.imul(t, 16777619); } return t >>> 0; };
const DEG = Math.PI / 180;
const INK = '#2b1a2a';
const mix = (a, b, k) => new THREE.Color(a).lerp(new THREE.Color(b), k).getStyle();
const sstep = (a, b, x) => { const s = clamp((x - a) / (b - a), 0, 1); return s * s * (3 - 2 * s); };

function popCurve(k) {   // anticipation → stretch → wobble settle
  if (k < 0.1) return 1 - 0.13 * smoothstep(0, 0.1, k);
  if (k < 0.26) return 0.87 + 0.25 * Math.sin(((k - 0.1) / 0.16) * Math.PI * 0.5);
  const u = k - 0.26;
  return 1 + 0.12 * Math.exp(-u * 9) * Math.cos(u * 22);
}
const _v = new THREE.Vector3(), _v2 = new THREE.Vector3();

/* ═══════════════════════ 2. RENDERER / FX ═══════════════════════ */
export function createRenderer({ canvas, width = 1080, height = 1920, exposure = 1.2, pixelRatio = 1 } = {}) {
  const r = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
  r.setPixelRatio(pixelRatio); r.setSize(width, height, false);
  r.outputColorSpace = THREE.SRGBColorSpace;
  r.toneMapping = THREE.ACESFilmicToneMapping; r.toneMappingExposure = exposure;
  r.shadowMap.enabled = true; r.shadowMap.type = THREE.PCFSoftShadowMap;
  return r;
}
const _tex = {};
export function softCircleTexture(kind = 'puff') {
  if (_tex[kind]) return _tex[kind];
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const g = c.getContext('2d'), grd = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  const stops = kind === 'shadow' ? [[0, 1], [0.45, 0.7], [1, 0]] : kind === 'glow' ? [[0, 1], [0.22, 0.55], [1, 0]] : [[0, 1], [0.55, 0.85], [1, 0]];
  for (const [p, a] of stops) grd.addColorStop(p, `rgba(255,255,255,${a})`);
  g.fillStyle = grd; g.fillRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  return (_tex[kind] = t);
}
export function makeContactShadow(radius = 0.4, opacity = 0.32, color = 0x1e2a4a) {
  const m = new THREE.Mesh(new THREE.PlaneGeometry(radius * 2, radius * 2), new THREE.MeshBasicMaterial({
    map: softCircleTexture('shadow'), color, transparent: true, opacity, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2, toneMapped: false,
  }));
  m.rotation.x = -Math.PI / 2; m.position.y = 0.01; m.renderOrder = 2; m.name = 'contactShadow'; m.raycast = () => {};
  return m;
}
export function makeGlowSprite(color = 0xffc46b, size = 1, opacity = 0.6) {
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: softCircleTexture('glow'), color, transparent: true, opacity, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false }));
  s.scale.setScalar(size); s.renderOrder = 4; return s;
}
export class PuffSystem {
  constructor(scene, max = 700, seed = 1919) {
    this.group = new THREE.Group(); this.group.name = 'puffs'; scene.add(this.group);
    this.items = []; this.cursor = 0; this.rnd = mulberry32(seed);
    const tex = softCircleTexture('puff');
    for (let i = 0; i < max; i++) {
      const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, opacity: 0 }));
      s.visible = false; s.renderOrder = 3; this.group.add(s);
      this.items.push({ s, age: 0, life: 1, vel: new THREE.Vector3(), s0: 0.1, s1: 0.4, op: 0.8, drag: 1, grav: 0, spin: 0 });
    }
  }
  emit(pos, o = {}) {
    const it = this.items[this.cursor]; this.cursor = (this.cursor + 1) % this.items.length;
    const r = this.rnd, j = o.jitter ?? 0.03, sp = o.spread ?? 0.1, v = o.vel || { x: 0, y: 0.5, z: 0 };
    it.s.position.set(pos.x + (r() - 0.5) * j, pos.y + (r() - 0.5) * j, pos.z + (r() - 0.5) * j);
    it.vel.set(v.x + (r() - 0.5) * sp, v.y + (r() - 0.5) * sp, v.z + (r() - 0.5) * sp);
    it.age = 0; it.life = (o.life ?? 1) * (0.85 + r() * 0.3);
    it.s0 = o.size0 ?? 0.1; it.s1 = (o.size1 ?? 0.4) * (0.85 + r() * 0.3);
    it.op = o.opacity ?? 0.8; it.drag = o.drag ?? 1.5; it.grav = o.gravity ?? 0; it.spin = (r() - 0.5) * 1.5;
    it.s.material.color.set(o.color ?? 0xffffff); it.s.material.rotation = r() * 6.28;
    it.s.scale.setScalar(it.s0); it.s.material.opacity = 0; it.s.visible = true;
  }
  update(dt) {
    for (const it of this.items) {
      if (!it.s.visible) continue;
      it.age += dt; const k = it.age / it.life;
      if (k >= 1) { it.s.visible = false; continue; }
      it.vel.multiplyScalar(Math.exp(-it.drag * dt)); it.vel.y += it.grav * dt;
      it.s.position.addScaledVector(it.vel, dt);
      it.s.scale.setScalar(lerp(it.s0, it.s1, 1 - (1 - k) * (1 - k)));
      it.s.material.opacity = it.op * smoothstep(0, 0.08, k) * (1 - k) * (1 - k * 0.5);
      it.s.material.rotation += it.spin * dt;
    }
  }
  clear() { for (const it of this.items) it.s.visible = false; }
}

/* ═══════════════════════ 3. PEAR FOLK TABLES (from the builder) ═══════════════════════ */
export const HERITAGE = Object.freeze({
  'south-asian': { skin: ['#bf865c', '#b07a52', '#c48f66'], hair: ['#14100e', '#1d1511', '#2b1b14'], eye: 0 },
  'middle-eastern': { skin: ['#cf9c70', '#c58f64', '#d8a77c'], hair: ['#14100e', '#2b1b14', '#472d1f'], eye: 0 },
  african: { skin: ['#53311f', '#6a4129', '#7b4d31'], hair: ['#0f0c0b', '#14100e', '#1d1511'], eye: 0 },
  'east-asian': { skin: ['#f1cba6', '#e9c19a', '#f7d2b0'], hair: ['#14100e', '#1a1a1a', '#221811'], eye: 1 },
  european: { skin: ['#fcdcc2', '#f3cfb1', '#eec4a4'], hair: ['#472d1f', '#78381b', '#c28b42', '#2b1b14', '#8a8a8a'], eye: 0 },
  'latin-american': { skin: ['#bd8057', '#c98f65', '#b2744d'], hair: ['#14100e', '#2b1b14', '#472d1f'], eye: 0 },
});
const HER_KEYS = Object.keys(HERITAGE);
export const BODY_TYPES = Object.freeze({
  default: { sx: 1, hip: 1, gir: 1, h: 1, limb: 1 },
  pear: { sx: 0.88, hip: 1.22, gir: 1.08, h: 0.98, limb: 1.04 },
  broad: { sx: 1.2, hip: 0.94, gir: 1, h: 1.02, limb: 1.1 },
  slim: { sx: 0.92, hip: 0.9, gir: 0.88, h: 1, limb: 0.88 },
  tall: { sx: 0.95, hip: 0.94, gir: 0.94, h: 1.07, limb: 0.94 },
  stocky: { sx: 1.1, hip: 1.1, gir: 1.16, h: 0.94, limb: 1.15 },
  round: { sx: 1.12, hip: 1.18, gir: 1.25, h: 0.96, limb: 1.12 },   // added: round/chubby
});
const TYPE_KEYS = ['default', 'pear', 'broad', 'slim', 'tall', 'stocky'];   // seed picks stay identical to the builder
export const HAIR_STYLES = ['short_part', 'swept_back', 'low_bun', 'bob', 'none'];
export const HEADWEAR = ['none', 'flat_cap', 'bowler_hat', 'top_hat', 'cloche_hat'];
export const FACIAL_HAIR = ['none', 'mustache', 'beard', 'sideburns', 'goatee'];
export const OUTFITS = ['overcoat', 'jacket', 'aline'];
const COAT = ['#3a3a40', '#5b3d28', '#5a5d33', '#26324f', '#6a5a46'];
const VEST = ['#7a6a4a', '#43505f', '#6b3a32', '#3f4a38', '#8a7a5a'];
const SHIRT = ['#efe6d2', '#e6dcc4', '#f3eddc'];
const PANTS = ['#2f2f35', '#4a3524', '#4a4d2c', '#202a44', '#6a5a44'];
const BOOTS = ['#2a1c14', '#3d2616', '#1f1a1a'];
const SCARF = ['#8c3b2e', '#3d5a4a', '#c9a24a', '#4a3b5c', '#d9ccae'];
const HAT_M = ['#3a3a40', '#5b3d28', '#5a5d33', '#26324f', '#6a5a46'];
const HAT_F = ['#6a4a52', '#2f4a45', '#8a6a4a', '#d9ccae', '#26324f'];

export const FACE_STYLES = Object.freeze({
  classic: { rx: 28, ry: 19, iris: 14.5, pup: 7.5, bw: 10, arch: 52, bt: 0, nose: 'curve', age: 0 },
  stern: { rx: 27, ry: 15, iris: 13.5, pup: 7.5, bw: 14, arch: 44, bt: -9, nose: 'long', age: 1 },
  young: { rx: 30, ry: 23, iris: 16, pup: 8, bw: 7, arch: 57, bt: 0, nose: 'dot', age: 0 },
  older: { rx: 27, ry: 16, iris: 13.5, pup: 7, bw: 12, arch: 49, bt: 4, nose: 'curve', age: 2 },
  wide_eyed: { rx: 32, ry: 25, iris: 17, pup: 6.5, bw: 7, arch: 66, bt: 5, nose: 'dot', age: 0 },
});
const FACE_STYLE_KEYS = Object.keys(FACE_STYLES);
/* builder expressions + new calm/focused/sad/confused */
export const FACE_EXPR = Object.freeze({
  neutral: { dy: 0, tilt: 0, eye: 1, pup: 1, lift: 0, mouth: 'smile', amt: 0.35 },
  calm: { dy: 0, tilt: -2, eye: 0.97, pup: 1, lift: 0.2, mouth: 'smile', amt: 0.45 },
  happy: { dy: -4, tilt: -3, eye: 0.95, pup: 1, lift: 0.55, mouth: 'open_smile', amt: 0.6 },
  worried: { dy: -6, tilt: 15, eye: 1.02, pup: 0.9, lift: 0, mouth: 'tense', amt: 0 },
  shocked: { dy: -17, tilt: 2, eye: 1.4, pup: 0.5, lift: 0, mouth: 'O', amt: 0 },
  panic: { dy: -12, tilt: 13, eye: 1.4, pup: 0.38, lift: 0, mouth: 'scream', amt: 0, sweat: 1 },
  angry: { dy: 3, tilt: -17, eye: 0.82, pup: 1, lift: 0, mouth: 'frown', amt: 0 },
  talking: { dy: -1, tilt: 0, eye: 1, pup: 1, lift: 0, mouth: 'talk', amt: 0.3 },
  focused: { dy: 5, tilt: -9, eye: 0.84, pup: 1.05, lift: 0, mouth: 'flat', amt: 0 },
  sad: { dy: -3, tilt: 19, eye: 0.92, pup: 1, lift: 0, mouth: 'frown', amt: 0, droop: 1 },
  confused: { dy: -2, tilt: 4, eye: 1.04, pup: 0.95, lift: 0, mouth: 'tense', amt: 0, asym: -14 },
});
export const EXPRESSIONS = Object.keys(FACE_EXPR);
const TALK_PHASES = [0, 1, 2, 1, 0, 2, 3, 1];

/** Character spec — identical seeded picks to the Pear Folk 3D builder. */
export function makeSpec(seed, t = {}) {
  const d = pfRng(pfHash(seed)), s = (a) => a[Math.floor(d() * a.length)];
  const sex = t.sex || s(['male', 'female']);
  const heritage = t.heritage || s(HER_KEYS), H = HERITAGE[heritage], fem = sex === 'female';
  const hairStyle = t.hair && HAIR_STYLES.includes(t.hair) ? t.hair : s(fem ? ['low_bun', 'bob', 'low_bun', 'bob', 'swept_back'] : ['short_part', 'short_part', 'swept_back', 'none']);
  const headwear = t.headwear && HEADWEAR.includes(t.headwear) ? t.headwear : s(fem ? ['cloche_hat', 'none', 'cloche_hat'] : ['flat_cap', 'bowler_hat', 'top_hat', 'none', 'flat_cap']);
  const outfit = t.outfit && OUTFITS.includes(t.outfit) ? t.outfit : s(fem ? ['aline', 'aline', 'jacket'] : ['overcoat', 'jacket', 'overcoat']);
  const h = {
    seed, sex, heritage, type: t.type || s(TYPE_KEYS), hairStyle, headwear, outfit,
    skin: s(H.skin), hairColor: t.hairColor || s(H.hair), eyeShape: H.eye, smile: 0.6 + d() * 0.5,
    facialHair: fem ? 'none' : t.facialHair || s(['none', 'none', 'mustache', 'beard', 'goatee', 'sideburns']),
    coat: s(COAT), vest: s(VEST), shirt: s(SHIRT), pants: s(PANTS), boots: s(BOOTS),
    scarf: d() < 0.55 ? s(SCARF) : null, hat: s(fem ? HAT_F : HAT_M),
  };
  if (h.vest === h.coat) h.vest = VEST[0];
  h.faceStyle = t.faceStyle && FACE_STYLES[t.faceStyle] ? t.faceStyle : s(FACE_STYLE_KEYS);
  for (const k of ['skin', 'coat', 'vest', 'shirt', 'pants', 'boots', 'scarf']) if (t[k] !== undefined) h[k] = t[k];
  if (t.hatColor) h.hat = t.hatColor;
  return h;
}

/* ═══════════════════════ 4. TOON MATERIALS + INK ═══════════════════════ */
const GRADIENT = (() => {
  const t = new THREE.DataTexture(new Uint8Array([158, 150, 168, 255, 255, 255, 255, 255]), 2, 1, THREE.RGBAFormat);
  t.minFilter = t.magFilter = THREE.NearestFilter; t.needsUpdate = true; return t;
})();
const toon = (color, map, side) => new THREE.MeshToonMaterial({ color: new THREE.Color(color), gradientMap: GRADIENT, map: map || null, side: side || THREE.FrontSide });
const INK_W = 0.0115;
const inkMat = new THREE.ShaderMaterial({
  side: THREE.BackSide, uniforms: { uW: { value: INK_W } },
  vertexShader: 'uniform float uW; void main(){ vec3 n = normalize(normalMatrix * normal); vec4 mv = modelViewMatrix * vec4(position, 1.0); mv.xyz += n * uW; gl_Position = projectionMatrix * mv; }',
  fragmentShader: 'void main(){ gl_FragColor = vec4(0.169, 0.102, 0.165, 1.0); }',
});
const inkMatHN = new THREE.ShaderMaterial({
  side: THREE.BackSide, uniforms: { uW: { value: INK_W } },
  vertexShader: 'uniform float uW; attribute vec3 hn; void main(){ vec3 n = normalize(normalMatrix * hn); vec4 mv = modelViewMatrix * vec4(position, 1.0); mv.xyz += n * uW; gl_Position = projectionMatrix * mv; }',
  fragmentShader: 'void main(){ gl_FragColor = vec4(0.169, 0.102, 0.165, 1.0); }',
});
function smoothHullNormals(geo) {
  const p = geo.attributes.position, n = geo.attributes.normal;
  const key = (i) => Math.round(p.getX(i) * 1e4) + ',' + Math.round(p.getY(i) * 1e4) + ',' + Math.round(p.getZ(i) * 1e4);
  const acc = new Map();
  for (let i = 0; i < p.count; i++) { const k = key(i); let a = acc.get(k); if (!a) acc.set(k, (a = [0, 0, 0])); a[0] += n.getX(i); a[1] += n.getY(i); a[2] += n.getZ(i); }
  const out = new Float32Array(p.count * 3);
  for (let i = 0; i < p.count; i++) { const a = acc.get(key(i)), l = Math.hypot(a[0], a[1], a[2]) || 1; out[3 * i] = a[0] / l; out[3 * i + 1] = a[1] / l; out[3 * i + 2] = a[2] / l; }
  geo.setAttribute('hn', new THREE.BufferAttribute(out, 3));
  return geo;
}
const M = (geo, mat, x = 0, y = 0, z = 0, o = {}) => {
  const m = new THREE.Mesh(geo, mat);
  m.position.set(x, y, z);
  if (o.s) m.scale.set(...o.s);
  if (o.r) m.rotation.set(...o.r);
  if (o.ink !== false) { const h = new THREE.Mesh(geo, geo.attributes.hn ? inkMatHN : inkMat); h.userData.hull = 1; m.add(h); }
  return m;
};
const SPH = (r, w = 32, h = 20, ps = 0, pl = Math.PI * 2, ts = 0, tl = Math.PI) => new THREE.SphereGeometry(r, w, h, ps, pl, ts, tl);
const HALF_PI = Math.PI / 2;
const capGeo = (r, t0, t1, phi, half) => SPH(r, 40, 18, phi - half, half * 2, t0 * DEG, (t1 - t0) * DEG);

/* ═══════════════════════ 5. PAINTED FACE ═══════════════════════ */
function drawFace(g, spec, style = 'classic', expr = 'neutral', phase = 0, closed = false) {
  const l = FACE_STYLES[style] || FACE_STYLES.classic, a = FACE_EXPR[expr] || FACE_EXPR.neutral;
  const fem = spec.sex === 'female', fh = fem ? 'none' : spec.facialHair, hc = spec.hairColor;
  const X = (c) => 512 + c * 163, Y = (c) => (c / 180) * 512;
  const pen = (w, col = INK) => { g.lineWidth = w; g.strokeStyle = col; g.lineCap = 'round'; g.lineJoin = 'round'; };
  const blob = (pts) => {
    const u = pts.map(([p, q]) => [X(p), Y(q)]), k = u.length, mid = (A, B) => [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2];
    g.beginPath(); g.moveTo(...mid(u[0], u[1]));
    for (let i = 1; i <= k; i++) { const z = u[i % k], U = mid(z, u[(i + 1) % k]); g.quadraticCurveTo(z[0], z[1], U[0], U[1]); }
    g.closePath();
  };
  const noseC = mix(spec.skin, INK, 0.28), my = Y(127), mw = (36 * (0.8 + spec.smile * 0.3)) / 0.8, mouthC = '#4a1824';
  g.globalAlpha = 1; g.fillStyle = spec.skin; g.fillRect(0, 0, 1024, 512);
  for (const c of [-1, 1]) {
    const gr = g.createRadialGradient(X(c * 0.52), Y(113), 4, X(c * 0.52), Y(113), 46);
    gr.addColorStop(0, 'rgba(214,96,100,.21)'); gr.addColorStop(1, 'rgba(214,96,100,0)');
    g.fillStyle = gr; g.fillRect(X(c * 0.52) - 50, Y(113) - 50, 100, 100);
  }
  g.fillStyle = hc;
  if (fh === 'sideburns' || fh === 'beard') for (const c of [-1, 1]) { blob([[c * 1, 80], [c * 1.28, 78], [c * 1.37, 102], [c * 1.24, 114], [c * 1.05, 104]]); g.fill(); }
  if (fh === 'beard') {
    blob([[1.04, 98], [1.38, 118], [1.3, 144], [0.9, 166], [0.4, 176], [0, 178], [-0.4, 176], [-0.9, 166], [-1.3, 144], [-1.38, 118], [-1.04, 98], [-0.9, 110], [-0.5, 116], [-0.22, 118.6], [0, 119.2], [0.22, 118.6], [0.5, 116], [0.9, 110]]); g.fill();
    g.fillStyle = spec.skin; g.beginPath(); g.ellipse(512, Y(127.4), 56, 25, 0, 0, Math.PI * 2); g.fill();
  }
  if (fh === 'goatee') { g.fillStyle = hc; blob([[-0.26, 140], [-0.2, 153], [0, 162], [0.2, 153], [0.26, 140], [0, 138]]); g.fill(); }
  if (l.nose === 'curve') { pen(5, noseC); g.beginPath(); g.moveTo(509, Y(97)); g.quadraticCurveTo(504, Y(104), 499, Y(107)); g.quadraticCurveTo(512, Y(110.5), 525, Y(107)); g.stroke(); }
  else if (l.nose === 'long') { pen(5, noseC); g.beginPath(); g.moveTo(508, Y(92)); g.quadraticCurveTo(503, Y(104), 497, Y(108)); g.quadraticCurveTo(512, Y(111.5), 527, Y(108)); g.stroke(); }
  else { g.fillStyle = noseC; g.beginPath(); g.ellipse(512, Y(107), 10, 6, 0, 0, Math.PI * 2); g.fill(); }
  if (l.age) {
    pen(3, noseC); g.globalAlpha = l.age > 1 ? 0.55 : 0.3;
    for (const c of [-1, 1]) { g.beginPath(); g.moveTo(X(c * 0.17), Y(109)); g.quadraticCurveTo(X(c * 0.33), Y(116), X(c * 0.37), Y(125)); g.stroke(); }
    g.globalAlpha = 1;
  }
  const G = l.ry * a.eye * (spec.eyeShape ? 0.8 : 1), I = l.rx * (a.eye > 1.2 ? 1.06 : 1);
  for (const c of [-1, 1]) {
    const u = X(c * 0.31), k = Y(95);
    if (closed) {
      pen(7); g.beginPath(); g.ellipse(u, k + 2, I * 0.95, G * 0.38, c * -0.06, Math.PI * 0.06, Math.PI * 0.94); g.stroke();
      pen(3.2); g.beginPath(); g.moveTo(u + c * (I - 2), k + 4); g.lineTo(u + c * (I + 7), k); g.stroke();
    } else {
      g.save(); g.beginPath(); g.ellipse(u, k, I, G, c * -0.06, 0, Math.PI * 2); g.clip();
      g.fillStyle = '#fbf6ec'; g.fillRect(u - 45, k - 36, 90, 72);
      g.fillStyle = '#3b2415'; g.beginPath(); g.arc(u - c * 2, k + 1, l.iris * (a.eye > 1.2 ? 0.92 : 1), 0, Math.PI * 2); g.fill();
      g.fillStyle = '#0d0810'; g.beginPath(); g.arc(u - c * 2, k + 1, l.pup * a.pup, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#fff'; g.beginPath(); g.arc(u - c * 2 - 5, k - 5, 4, 0, Math.PI * 2); g.fill();
      g.beginPath(); g.arc(u - c * 2 + 5, k + 6, 2, 0, Math.PI * 2); g.fill();
      if (a.eye < 1.2) { g.fillStyle = 'rgba(43,26,42,.28)'; g.fillRect(u - 45, k - 36, 90, a.droop ? 20 : 12); }
      g.restore();
      if (a.lift) {
        g.fillStyle = spec.skin; g.beginPath(); g.ellipse(u, k + G * (1.5 - 0.75 * a.lift), I * 1.12, G, 0, 0, Math.PI * 2); g.fill();
        pen(3, mix(spec.skin, INK, 0.55)); g.beginPath(); g.ellipse(u, k + G * (1.5 - 0.75 * a.lift), I * 1.12, G, 0, Math.PI * 1.12, Math.PI * 1.88); g.stroke();
      } else { pen(2.4, mix(spec.skin, INK, 0.6)); g.beginPath(); g.ellipse(u, k, I, G, c * -0.06, Math.PI * 0.08, Math.PI * 0.92); g.stroke(); }
      pen(a.eye > 1.2 ? 5.5 : 8); g.beginPath(); g.ellipse(u, k, I, G, c * -0.06, Math.PI * 1.04, Math.PI * 1.96); g.stroke();
      if (a.eye <= 1.2) { pen(3.2); g.beginPath(); g.moveTo(u + c * (I - 3), k - 5); g.lineTo(u + c * (I + 6), k - 11); g.stroke(); }
    }
    if (l.age) {
      pen(2.6, noseC); g.globalAlpha = 0.5;
      g.beginPath(); g.ellipse(u, k + G + 9, I * 0.75, 6, 0, Math.PI * 0.15, Math.PI * 0.85); g.stroke();
      if (l.age > 1) for (const U of [-8, 0, 8]) { g.beginPath(); g.moveTo(u + c * (I + 6), k + U * 0.7); g.lineTo(u + c * (I + 20), k + U * 1.5 - 2); g.stroke(); }
      g.globalAlpha = 1;
    }
    const browC = l.age > 1 ? mix(hc, '#c8c8c8', 0.45) : hc, P = (a.tilt + l.bt) * 0.7;
    const dy = a.dy + (a.asym && c === 1 ? a.asym : 0), z = k - 36 + dy;
    pen((fem ? 0.85 : 1) * l.bw, browC);
    g.beginPath(); g.moveTo(u - c * 30, z - P); g.quadraticCurveTo(u - c * 2, k - l.arch + dy, u + c * 32, z + 4 + P * 0.4); g.stroke();
  }
  if (a.sweat) for (const [c, u, k] of [[0.84, 90, 1], [-0.88, 95, 0.8]]) {   // cheeks/temples, below hat & hairline
    g.fillStyle = '#bfe3f5'; pen(3); g.beginPath();
    const B = X(c), P = Y(u);
    g.moveTo(B, P - 20 * k); g.quadraticCurveTo(B + 14 * k, P + 2 * k, B, P + 12 * k); g.quadraticCurveTo(B - 14 * k, P + 2 * k, B, P - 20 * k);
    g.fill(); g.stroke();
  }
  const open = (rx, ry, teeth, tongue) => {
    const P = my + ry * 0.4;
    g.beginPath(); g.ellipse(512, P, rx, ry, 0, 0, Math.PI * 2); g.fillStyle = mouthC; g.fill();
    g.save(); g.clip();
    if (teeth) { g.fillStyle = '#fbf6ec'; g.fillRect(512 - rx, P - ry, rx * 2, ry * 0.55); }
    if (tongue) { g.fillStyle = '#c0505a'; g.beginPath(); g.ellipse(512, P + ry * 0.9, rx * 0.6, ry * 0.5, 0, 0, Math.PI * 2); g.fill(); }
    g.restore(); pen(5); g.beginPath(); g.ellipse(512, P, rx, ry, 0, 0, Math.PI * 2); g.stroke();
  };
  const smile = (amt) => {
    if (fem) { g.fillStyle = '#b4414f'; g.beginPath(); g.ellipse(512, my + 4, mw * 0.7, 9, 0, 0, Math.PI * 2); g.fill(); }
    pen(6); g.beginPath(); g.moveTo(512 - mw, my - 2); g.quadraticCurveTo(512, my + 2 + amt * 30 * spec.smile, 512 + mw, my - 2); g.stroke();
    pen(3.5); for (const u of [-1, 1]) { g.beginPath(); g.moveTo(512 + u * mw, my - 2); g.lineTo(512 + u * (mw + 7), my - 8); g.stroke(); }
  };
  const mo = a.mouth;
  if (mo === 'smile') smile(a.amt);
  else if (mo === 'open_smile') {
    g.beginPath(); g.moveTo(512 - mw, my - 4); g.quadraticCurveTo(512, my + 6, 512 + mw, my - 4); g.quadraticCurveTo(512, my + 44, 512 - mw, my - 4); g.closePath();
    g.fillStyle = mouthC; g.fill(); g.save(); g.clip(); g.fillStyle = '#fbf6ec'; g.fillRect(512 - mw, my - 6, mw * 2, 11); g.restore(); pen(5); g.stroke();
  } else if (mo === 'tense') {
    pen(5); g.beginPath(); g.moveTo(512 - mw * 0.55, my + 6); g.lineTo(512 - mw * 0.28, my); g.lineTo(512, my + 3); g.lineTo(512 + mw * 0.28, my); g.lineTo(512 + mw * 0.55, my + 6); g.stroke();
  } else if (mo === 'O') open(13, 17, false, false);
  else if (mo === 'scream') open(mw * 0.92, 32, true, true);   // big enough to read at full-body distance, under a moustache
  else if (mo === 'frown') { pen(7); g.beginPath(); g.moveTo(512 - mw * 0.8, my + 8); g.quadraticCurveTo(512, my - 8, 512 + mw * 0.8, my + 8); g.stroke(); }
  else if (mo === 'flat') { pen(6); g.beginPath(); g.moveTo(512 - mw * 0.55, my + 1); g.lineTo(512 + mw * 0.55, my - 1); g.stroke(); }
  else if (mo === 'talk') { if (phase === 0) smile(0.2); else if (phase === 1) open(mw * 0.42, 7, false, false); else if (phase === 2) open(mw * 0.5, 15, false, true); else open(11, 12, false, false); }
  if (fh === 'mustache' || fh === 'beard') {
    g.fillStyle = hc;
    for (const c of [-1, 1]) { blob([[0, 117.2], [c * 0.22, 116.8], [c * 0.45, 118], [c * 0.66, 115.2], [c * 0.6, 118.4], [c * 0.42, 121.6], [c * 0.2, 122.8], [0, 122.4]]); g.fill(); }
  }
}
function makeFace(spec) {
  const c = document.createElement('canvas'); c.width = 1024; c.height = 512;
  const g = c.getContext('2d'), tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 8;
  const f = {
    style: spec.faceStyle || 'classic', expr: 'neutral', phase: 0, closed: false, tex, key: '',
    set(expr, phase = 0, closed = false) {
      const key = f.style + '|' + expr + '|' + phase + '|' + closed;
      if (key === f.key) return;
      f.key = key; f.expr = expr; f.phase = phase; f.closed = closed;
      drawFace(g, spec, f.style, expr, phase, closed); tex.needsUpdate = true;
    },
  };
  f.set('neutral');
  return f;
}

/* ═══════════════════════ 6. GEOMETRY + CLOTH TEXTURES ═══════════════════════ */
function bootGeo() {
  const t = new THREE.Shape();
  t.moveTo(-0.055, 0.01); t.lineTo(-0.03, 0.01);
  t.quadraticCurveTo(-0.012, 0.03, 0.03, 0.028); t.quadraticCurveTo(0.05, 0.026, 0.062, 0.01); t.lineTo(0.12, 0.01);
  t.bezierCurveTo(0.158, 0.01, 0.175, 0.022, 0.175, 0.04); t.bezierCurveTo(0.175, 0.056, 0.15, 0.064, 0.12, 0.068);
  t.quadraticCurveTo(0.07, 0.078, 0.034, 0.115); t.lineTo(0.032, 0.13); t.lineTo(-0.032, 0.13); t.lineTo(-0.034, 0.09);
  t.quadraticCurveTo(-0.055, 0.07, -0.055, 0.04); t.lineTo(-0.055, 0.01);
  const d = 0.06, g = new THREE.ExtrudeGeometry(t, { depth: d, bevelEnabled: true, bevelThickness: 0.01, bevelSize: 0.01, bevelSegments: 3, curveSegments: 14 });
  g.translate(0, -0.09, -d / 2); g.rotateY(-Math.PI / 2);
  return smoothHullNormals(g);
}
function visorGeo() {
  const e = new THREE.Shape();
  e.moveTo(-0.108, 0.12); e.bezierCurveTo(-0.118, 0.235, -0.065, 0.272, 0, 0.272); e.bezierCurveTo(0.065, 0.272, 0.118, 0.235, 0.108, 0.12); e.quadraticCurveTo(0, 0.19, -0.108, 0.12);
  const g = new THREE.ExtrudeGeometry(e, { depth: 0.01, bevelEnabled: true, bevelThickness: 0.002, bevelSize: 0.003, bevelSegments: 2, curveSegments: 18 });
  g.rotateX(Math.PI / 2); g.translate(0, 0.007, 0);
  return smoothHullNormals(g);
}
function hairGeo(r, t) {
  const geo = new THREE.SphereGeometry(r, 72, 48), pos = geo.attributes.position, nor = geo.attributes.normal, n = new THREE.Vector3();
  const lim = (deg) => { let a = t[0] + (t[1] - t[0]) * sstep(20, 90, deg); a += (t[2] - a) * sstep(90, 115, deg); a += (t[3] - a) * sstep(135, 170, deg); return a * DEG; };
  for (let i = 0; i < pos.count; i++) {
    n.fromBufferAttribute(pos, i);
    let th = Math.acos(clamp(n.y / r, -1, 1));
    const ph = Math.atan2(n.x, n.z), lm = lim(180 - Math.abs(ph) / DEG);
    if (th > lm) { th = lm; pos.setXYZ(i, r * Math.sin(th) * Math.sin(ph), r * Math.cos(th), r * Math.sin(th) * Math.cos(ph)); }
    n.fromBufferAttribute(pos, i).normalize(); nor.setXYZ(i, n.x, n.y, n.z);
  }
  return geo;
}
function vestTex(e) {
  const c = document.createElement('canvas'); c.width = 512; c.height = 256;
  const o = c.getContext('2d'), n = (a) => a * 512, r = (a) => a * 256;
  o.fillStyle = e.vest; o.fillRect(0, 0, 512, 256);
  o.fillStyle = e.shirt; o.beginPath(); o.moveTo(n(0.425), 0); o.lineTo(n(0.5), r(0.4)); o.lineTo(n(0.575), 0); o.closePath(); o.fill();
  o.strokeStyle = INK; o.lineWidth = 3; o.lineJoin = 'round'; o.beginPath(); o.moveTo(n(0.425), 0); o.lineTo(n(0.5), r(0.4)); o.lineTo(n(0.575), 0); o.stroke();
  o.fillStyle = e.shirt; o.strokeStyle = INK; o.lineWidth = 2.5;
  for (const a of [-1, 1]) { o.beginPath(); o.moveTo(n(0.5 + a * 0.012), r(0.01)); o.lineTo(n(0.5 + a * 0.085), r(0)); o.lineTo(n(0.5 + a * 0.05), r(0.17)); o.lineTo(n(0.5 + a * 0.008), r(0.09)); o.closePath(); o.fill(); o.stroke(); }
  if (!e.scarf) { o.fillStyle = '#6b2a2a'; o.beginPath(); o.moveTo(n(0.488), r(0.02)); o.lineTo(n(0.512), r(0.02)); o.lineTo(n(0.52), r(0.3)); o.lineTo(n(0.5), r(0.36)); o.lineTo(n(0.48), r(0.3)); o.closePath(); o.fill(); o.stroke(); }
  o.strokeStyle = mix(e.vest, INK, 0.45); o.lineWidth = 2;
  for (const a of [-1, 1]) { o.beginPath(); o.moveTo(n(0.5 + a * 0.045), r(0.18)); o.lineTo(n(0.5 + a * 0.05), r(0.9)); o.stroke(); }
  o.strokeStyle = INK; o.lineWidth = 2.5; o.beginPath(); o.moveTo(n(0.5), r(0.4)); o.lineTo(n(0.5), 256); o.stroke();
  for (const a of [0.5, 0.62, 0.74, 0.86]) { o.fillStyle = '#d9c28a'; o.strokeStyle = INK; o.lineWidth = 2; o.beginPath(); o.arc(n(0.5), r(a), 5.5, 0, Math.PI * 2); o.fill(); o.stroke(); }
  o.strokeStyle = INK; o.lineWidth = 3;
  for (const a of [-1, 1]) { o.beginPath(); o.moveTo(n(0.5 + a * 0.035), r(0.68)); o.lineTo(n(0.5 + a * 0.075), r(0.66)); o.stroke(); }
  o.strokeStyle = '#c9a24a'; o.lineWidth = 2.4; o.beginPath(); o.moveTo(n(0.5), r(0.5)); o.quadraticCurveTo(n(0.53), r(0.72), n(0.575), r(0.66)); o.stroke();
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8; return t;
}
function coatTex(e, buttons) {
  const c = document.createElement('canvas'); c.width = 512; c.height = 512;
  const n = c.getContext('2d'), r = (h) => h * 512;
  n.fillStyle = e.coat; n.fillRect(0, 0, 512, 512);
  const rr = pfRng(pfHash(e.seed + 'w'));
  for (let h = 0; h < 900; h++) { n.fillStyle = rr() < 0.5 ? 'rgba(255,255,255,.05)' : 'rgba(0,0,0,.07)'; n.fillRect(rr() * 512, rr() * 512, 2, 2); }
  const lap = mix(e.coat, '#000000', 0.2); n.lineJoin = 'round';
  for (const h of [0, 1]) {
    const f = h ? 512 : 0, v = h ? -1 : 1;
    n.fillStyle = lap; n.strokeStyle = INK; n.lineWidth = 3;
    n.beginPath(); n.moveTo(f, 0); n.lineTo(f + v * r(0.1), 0); n.lineTo(f + v * r(0.03), r(0.2)); n.lineTo(f + v * r(0.075), r(0.3)); n.lineTo(f, r(0.31)); n.closePath(); n.fill(); n.stroke();
    for (const w of buttons ? [0.42, 0.55] : [0.4, 0.58]) {
      n.fillStyle = '#2a1c14'; n.strokeStyle = INK; n.lineWidth = 2; n.beginPath(); n.arc(f + v * r(0.035), r(w), 7, 0, Math.PI * 2); n.fill(); n.stroke();
      n.fillStyle = 'rgba(255,255,255,.35)'; n.beginPath(); n.arc(f + v * r(0.035) - 2, r(w) - 2, 2, 0, Math.PI * 2); n.fill();
    }
    n.strokeStyle = 'rgba(43,26,42,.7)'; n.lineWidth = 3; n.strokeRect(r(h ? 0.82 : 0.1), r(buttons ? 0.6 : 0.64), r(0.08), r(0.045));
  }
  n.strokeStyle = INK; n.lineWidth = 3; n.beginPath(); n.moveTo(2, 0); n.lineTo(2, 512); n.moveTo(510, 0); n.lineTo(510, 512); n.stroke();
  n.beginPath(); n.moveTo(r(0.5), r(0.55)); n.lineTo(r(0.5), 512); n.stroke();
  n.fillStyle = 'rgba(0,0,0,.18)'; n.fillRect(0, r(0.965), 512, r(0.035));
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8; return t;
}

/* ═══════════════════════ 7. THE RIG (Pear Folk 3D, unchanged proportions) ═══════════════════════ */
export const BONES = ['pelvis', 'chest', 'neck', 'head', 'shoulderL', 'elbowL', 'wristL', 'shoulderR', 'elbowR', 'wristR', 'hipL', 'kneeL', 'ankleL', 'hipR', 'kneeR', 'ankleR'];
export const RIG = Object.freeze({ hipY: 0.88, thigh: 0.4, shin: 0.39, ankleGround: 0.09, height: 1.8, seatGap: 0.12 });
const SEAT_GAP = RIG.seatGap;   // pelvis centre above the seat top when seated (pants sphere rests on the seat)

export function buildRig(spec) {
  const fem = spec.sex === 'female', d = BODY_TYPES[spec.type] || BODY_TYPES.default;
  const s = { sx: d.sx * (fem ? 0.9 : 1), hip: d.hip * (fem ? 1.1 : 1), gir: d.gir, h: d.h, limb: d.limb * (fem ? 0.92 : 1) };
  for (const k in s) s[k] = clamp(s[k], 0.8, 1.3);
  const group = new THREE.Group(), n = new THREE.Group(); group.add(n); n.scale.setScalar(s.h);
  const bn = {};
  const bone = (name, parent, x, y, z) => { const o = new THREE.Object3D(); o.name = name; o.position.set(x, y, z); parent.add(o); bn[name] = o; return o; };
  const face = makeFace(spec);
  const m = {
    skin: toon(spec.skin), coat: toon('#ffffff', coatTex(spec, spec.outfit !== 'jacket'), THREE.DoubleSide), coatFlat: toon(spec.coat),
    vest: toon('#ffffff', vestTex(spec)), shirt: toon(spec.shirt), pants: toon(spec.pants), boot: toon(spec.boots), hair: toon(spec.hairColor),
    head: toon('#ffffff', face.tex), scarf: toon(spec.scarf || '#000000'), hat: toon(spec.hat, null, THREE.DoubleSide),
    visor: toon(mix(spec.hat, '#000000', 0.13), null, THREE.DoubleSide), hatBand: toon(mix(spec.hat, '#000000', 0.55)),
  };
  m.boot.onBeforeCompile = (p) => {
    p.vertexShader = 'varying float vBY;\n' + p.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\n vBY = position.y;');
    p.fragmentShader = 'varying float vBY;\n' + p.fragmentShader.replace('#include <color_fragment>', '#include <color_fragment>\n if (vBY < -0.0615) diffuseColor.rgb *= 0.55;');
  };
  const hipY = 0.88, top = 1.4, neckY = 1.48, wS = 1.18, dS = 0.8, torsoH = top - hipY + 0.04;
  const chestR = 0.15 * s.sx, hipR = 0.14 * s.hip * s.gir, gap = 0.022;
  const pelvis = bone('pelvis', n, 0, hipY, 0), chest = bone('chest', pelvis, 0, 0, 0);
  pelvis.add(M(SPH(1, 28, 16), m.pants, 0, -0.01, 0, { s: [hipR * wS * 1.04, 0.115, hipR * dS * 1.12], ink: false }));
  const torso = new THREE.Group(); torso.scale.set(wS, 1, dS); torso.position.y = (top + hipY) / 2 - hipY - 0.02;
  torso.add(M(new THREE.CylinderGeometry(chestR, hipR, torsoH, 48, 1, false, Math.PI), m.vest, 0, 0, 0, { ink: false }));
  torso.add(M(SPH(chestR, 40, 10, 0, Math.PI * 2, 0, Math.PI / 2), m.shirt, 0, torsoH / 2, 0, { s: [1, 0.38, 1], ink: false }));
  chest.add(torso);
  const neck = bone('neck', chest, 0, neckY - hipY, 0);
  chest.add(M(new THREE.CylinderGeometry(0.055, 0.06, 0.1, 20), m.skin, 0, top + 0.03 - hipY, 0, { ink: false }));
  if (spec.scarf) chest.add(M(new THREE.TorusGeometry(0.068, 0.024, 12, 36), m.scarf, 0, top + 0.058 - hipY, 0, { r: [Math.PI / 2, 0, 0] }));
  const coatBot = { overcoat: 0.56, jacket: 0.8, aline: 0.3 }[spec.outfit] ?? 0.56;
  const flare = { overcoat: 0.09, jacket: 0.04, aline: 0.12 }[spec.outfit] ?? 0.09;
  const opening = (spec.outfit === 'aline' ? 46 : 58) * DEG;
  const rTop = chestR + gap, rBot = hipR + flare + gap, span = top - coatBot + 0.005;
  const rAt = (y) => rTop + (rBot - rTop) * clamp((top - y) / span, 0, 1);
  const u0 = opening / 2, u1 = Math.PI * 2 - opening / 2, hemTop = hipY - 0.02;
  const coatPanel = (p0, p1, yt, yb, E = 1, rows = 1) => {
    const geo = new THREE.CylinderGeometry(rAt(yt) * E, rAt(yb) * E, yt - yb, 40, rows, true, p0, p1 - p0), uv = geo.attributes.uv;
    for (let i = 0; i < uv.count; i++) {
      const ux = uv.getX(i), uy = uv.getY(i);
      uv.setX(i, (p0 + ux * (p1 - p0) - u0) / (u1 - u0));
      uv.setY(i, 1 - (top - (yb + uy * (yt - yb))) / span);
    }
    geo.translate(0, (yt + yb) / 2, 0); return geo;
  };
  const coatGeo = coatPanel(u0, u1, top, coatBot, 1, 18);
  const coatGroup = new THREE.Group(); coatGroup.scale.set(wS, 1, dS); coatGroup.position.y = -hipY; coatGroup.add(M(coatGeo, m.coat)); chest.add(coatGroup);
  const coatYoke = M(SPH(rTop, 44, 10, HALF_PI + opening / 2, Math.PI * 2 - opening, 0, Math.PI / 2), m.coatFlat, 0, top - hipY, 0, { s: [wS, 0.38, dS] });
  chest.add(coatYoke);
  const cpos = coatGeo.attributes.position, cbase = cpos.array.slice(), hemSpan = hemTop - coatBot;
  /* coatPose(stride, sitK): stride flare while walking; when seated (sitK→1) the front hem folds forward
     onto the thighs and the sides/back drape ON the seat top — nothing goes below the seat.
     Geometry y is in standing rig units: hipY = pelvis level, hipY − SEAT_GAP = seat top. */
  /* poseInto: analytic fold, used as the cloth's seated initial guess and as the static LOD (cloth:false) */
  const poseInto = (arr, p, sitK = 0) => {
    const k = Math.min(p, 1.2) * (1 - sitK), push = hemSpan > 0.01 ? (hemSpan * 0.85 * k) / dS : 0;
    const frontY = hipY + 0.13, seatY = hipY - SEAT_GAP + 0.06;
    for (let i = 0; i < cpos.count; i++) {
      const x = cbase[3 * i], y = cbase[3 * i + 1], z = cbase[3 * i + 2], len = Math.hypot(x, z) || 1;
      let X = x, Y = y, Z = z;
      if (k > 0 && hemSpan > 0.01 && y < hemTop) {
        const q = clamp((hemTop - y) / hemSpan, 0, 1), K = q * q;
        X = x * (1 + 0.14 * k * K); Z = z + push * K * (z / len);
      }
      if (sitK > 0) {
        const ff = sstep(0.15, 0.75, z / len);                 // 1 = front panels, 0 = sides/back
        let fx = x, fy = y, fz = z;
        if (y < frontY) { const q2 = frontY - y; fy = frontY - q2 * 0.06; fz = z + q2 / dS; }          // lie along the thighs
        let bx = x, by = y, bz = z;
        if (y < seatY) { const q3 = seatY - y, sp = 1 + 0.9 * q3; by = seatY - q3 * 0.1; bx = x * sp; bz = z < 0 ? z * sp - (q3 * 0.35) / dS : z * sp; } // spread on the seat, tucked back
        X = lerp(X, lerp(bx, fx, ff), sitK); Y = lerp(Y, lerp(by, fy, ff), sitK); Z = lerp(Z, lerp(bz, fz, ff), sitK);
      }
      arr[3 * i] = X; arr[3 * i + 1] = Y; arr[3 * i + 2] = Z;
    }
  };
  let lastPose = '';
  const coatPose = (p, sitK = 0) => {
    const key = p.toFixed(3) + '|' + sitK.toFixed(3);
    if (key === lastPose) return; lastPose = key;
    poseInto(cpos.array, p, sitK);
    cpos.needsUpdate = true;
    coatGeo.computeVertexNormals();
    coatGeo.computeBoundingSphere();
  };
  const coatStretch = (p) => coatPose(p, 0);
  const collar = new THREE.TorusGeometry(0.078, 0.026, 10, 36, Math.PI * 2 - opening); collar.rotateZ(HALF_PI + opening / 2); collar.rotateX(Math.PI / 2);
  chest.add(M(collar, m.coatFlat, 0, top + 0.035 - hipY, 0));
  const head = bone('head', neck, 0, 0, 0);
  const R = new THREE.Group(); R.position.y = 0.148; R.scale.set(0.95, 1.05, 0.96); head.add(R);
  R.add(M(SPH(0.16, 56, 36, -Math.PI / 2), m.head));
  for (const p of [-1, 1]) R.add(M(SPH(0.034, 14, 10), m.skin, p * 0.158, -0.028, -0.01, { s: [0.5, 1, 0.8] }));
  const q = 0.16, hs = spec.hairStyle === 'none' && spec.headwear !== 'none' ? 'short_part' : spec.hairStyle;
  const hp = { short_part: [106, 88, 80, 62, 1.05], swept_back: [112, 90, 78, 50, 1.07], low_bun: [104, 88, 80, 60, 1.05], bob: [128, 120, 108, 62, 1.09] }[hs];
  if (hp) R.add(M(hairGeo(q * hp[4], hp), m.hair));
  if (hs === 'short_part' && spec.headwear === 'none') R.add(M(SPH(0.07, 20, 14), m.hair, -0.05, 0.118, 0.085, { s: [1.25, 0.6, 1], r: [0, 0, 0.35] }));
  if (hs === 'swept_back' && spec.headwear === 'none') R.add(M(SPH(0.09, 20, 14), m.hair, 0, 0.12, -0.04, { s: [1.3, 0.75, 1.4] }));
  if (hs === 'low_bun') R.add(M(SPH(0.062, 20, 14), m.hair, 0, -0.02, -0.165));
  const hatG = new THREE.Group(); hatG.name = 'hat'; R.add(hatG);
  const hw = spec.headwear;
  if (hw === 'flat_cap') {
    hatG.add(M(SPH(0.17, 48, 20, 0, Math.PI * 2, 0, Math.PI / 2), m.hat, 0, 0.04, 0.012, { s: [1.05, 0.78, 1.08], r: [-0.06, 0, 0.03] }));
    hatG.add(M(visorGeo(), m.visor, 0, 0.058, 0.012, { r: [0.06, 0, 0.03] }));
  } else if (hw === 'bowler_hat') {
    hatG.add(M(SPH(0.172, 44, 16, 0, Math.PI * 2, 0, Math.PI / 2), m.hat, 0, 0.055, 0));
    hatG.add(M(new THREE.CylinderGeometry(0.174, 0.176, 0.034, 40, 1, true), m.hatBand, 0, 0.07, 0, { s: [1, 1, 1.04], ink: false }));
    hatG.add(M(SPH(0.2, 40, 10), m.hat, 0, 0.056, 0.01, { s: [1.1, 0.07, 1.14] }));
  } else if (hw === 'top_hat') {
    hatG.add(M(new THREE.CylinderGeometry(q, q * 1.04, 0.27, 48), m.hat, 0, 0.18, 0, { s: [0.95, 1, 0.96] }));
    hatG.add(M(new THREE.CylinderGeometry(q * 1.04 + 0.002, q * 1.04 + 0.003, 0.05, 48, 1, true), m.hatBand, 0, 0.07, 0, { s: [0.95, 1, 0.96], ink: false }));
    hatG.add(M(SPH(0.2, 40, 10), m.hat, 0, 0.046, 0.008, { s: [1.05, 0.065, 1.08] }));
  } else if (hw === 'cloche_hat') {
    hatG.add(M(capGeo(q * 1.15, 0, 83, HALF_PI, Math.PI), m.hat));
    hatG.add(M(new THREE.TorusGeometry(q * 1.15 * Math.sin(83 * DEG) + 0.004, 0.012, 10, 44), m.hat, 0, q * 1.15 * Math.cos(83 * DEG), 0, { r: [Math.PI / 2, 0, 0] }));
    hatG.add(M(new THREE.TorusGeometry(q * 1.15 * Math.sin(66 * DEG) + 0.002, 0.011, 8, 44), m.hatBand, 0, q * 1.15 * Math.cos(66 * DEG), 0, { r: [Math.PI / 2, 0, 0], ink: false }));
  }
  const lim = s.limb, armR = 0.05 * lim, shX = rTop * wS * 0.9 + 0.012 + armR * 0.5;
  const sockets = {};
  for (const p of [-1, 1]) {
    const sd = p < 0 ? 'L' : 'R';
    const C = bone('shoulder' + sd, chest, p * shX, 1.355 - hipY, 0), L = bone('elbow' + sd, C, 0, -0.3, 0), E = bone('wrist' + sd, L, 0, -0.27, 0);
    const r1 = armR + 0.008, r2 = armR + 0.002;
    C.add(M(new THREE.CylinderGeometry(r1, r2, 0.3, 24), m.coatFlat, 0, -0.15, 0));
    C.add(M(SPH(r1, 24, 16), m.coatFlat));
    L.add(M(SPH(r2 + 5e-4, 24, 16), m.coatFlat));
    L.add(M(new THREE.CylinderGeometry(r2 + 5e-4, armR * 0.8, 0.27, 24), m.coatFlat, 0, -0.135, 0));
    E.add(M(new THREE.CylinderGeometry(armR * 0.8 + 0.006, armR * 0.8 + 0.006, 0.034, 20), m.shirt, 0, -0.004, 0, { ink: false }));
    E.add(M(SPH(0.041 * Math.sqrt(lim), 24, 16), m.skin, 0, -0.036, 0, { s: [0.88, 1.05, 0.64] }));
    const sock = new THREE.Object3D(); sock.name = sd === 'L' ? 'leftHand' : 'rightHand'; sock.position.set(0, -0.045, 0.03); E.add(sock); sockets[sd] = sock;
    C.rotation.z = p * (spec.outfit === 'aline' ? 0.24 : 0.14); L.rotation.x = -0.12;
  }
  const legR = 0.07 * lim, hipX = 0.075 + 0.02 * s.hip;
  for (const p of [-1, 1]) {
    const sd = p < 0 ? 'L' : 'R';
    const C = bone('hip' + sd, pelvis, p * hipX, 0, 0), L = bone('knee' + sd, C, 0, -0.4, 0), E = bone('ankle' + sd, L, 0, -0.39, 0);
    C.add(M(new THREE.CylinderGeometry(legR, legR * 0.86, 0.4, 24), m.pants, 0, -0.2, 0));
    L.add(M(SPH(legR * 0.87, 20, 14), m.pants, 0, 0, 0, { ink: false }));
    L.add(M(new THREE.CylinderGeometry(legR * 0.86, legR * 0.56, 0.39, 24), m.pants, 0, -0.195, 0));
    E.add(M(bootGeo(), m.boot));
  }
  group.traverse((o) => { if (o.isMesh && !o.userData.hull) { o.castShadow = true; o.receiveShadow = true; } });
  const rest = {}; for (const k of BONES) rest[k] = bn[k].rotation.clone();
  return {
    group, bn, rest, face, mats: m, spec, scaleH: s.h, height: 1.8 * s.h, hipX, skirt: spec.outfit === 'aline',
    headGroup: R, hatG, breathers: [torso, coatGroup, coatYoke], coatStretch, coatPose, sockets,
    clothInfo: { geo: coatGeo, group: coatGroup, cols: 41, rows: 19, base: cbase, hemTop, hemSpan, poseInto, legR, pantsR: [hipR * wS * 1.04, 0.115, hipR * dS * 1.12] },
    dispose() { group.traverse((o) => { if (o.geometry && !o.userData.hull) o.geometry.dispose(); }); Object.values(m).forEach((x) => { x.map && x.map.dispose(); x.dispose(); }); },
  };
}

/* ═══════════════════════ 7b. COAT CLOTH — deterministic Verlet ═══════════════════════
 * Rows of the coat panel at/above hemTop stay pinned to the chest; every row below the waist is a
 * Verlet particle (world space) with structural, shear and bend constraints, a soft shape memory
 * (wool keeps its cut), long-range tethers, gravity, air drag and gentle sway.
 * Colliders: pants ellipsoid, thigh + shin capsules, floor (support + 0.02), seat box + lap
 * (sit/cards/drive), WorldPhysics solids. Fixed sub-steps of ≤1/120 s → same dt sequence = same cloth.
 */
const CLOTH_H = 1 / 120;
const _cl1 = new THREE.Vector3(), _cl2 = new THREE.Vector3(), _cl3 = new THREE.Vector3(), _clM = new THREE.Matrix4();
const SEATED = new Set(['sit', 'cards', 'drive']);
class CoatCloth {
  constructor(folk, info) {
    this.f = folk; this.info = info;
    const B = info.base, n = (this.n = B.length / 3), C = info.cols, R = info.rows;
    this.P = new Float32Array(n * 3); this.Q = new Float32Array(n * 3);
    this.T = new Float32Array(n * 3); this.T0 = new Float32Array(n * 3); this.G = new Float32Array(n * 3);
    this.free = new Uint8Array(n); this.kShape = new Float32Array(n); this.row = new Uint8Array(n); this.col = new Uint8Array(n);
    let pinRow = -1;
    for (let i = 0; i < n; i++) {
      this.row[i] = Math.floor(i / C); this.col[i] = i % C;
      const y = B[3 * i + 1];
      if (y < info.hemTop) {
        this.free[i] = 1;
        const q = clamp((info.hemTop - y) / Math.max(info.hemSpan, 1e-3), 0, 1);
        this.kShape[i] = lerp(0.05, 0.006, Math.pow(q, 0.7));   // waist holds its cut, hem swings free
      } else pinRow = Math.max(pinRow, this.row[i]);
    }
    this.nFree = this.free.reduce((a, b) => a + b, 0);
    if (pinRow < 0) this.nFree = 0;
    const cons = [], add = (a, b, k) => { if (this.free[a] || this.free[b]) cons.push(a, b, k); };
    for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) {
      const i = r * C + c;
      if (c + 1 < C) add(i, i + 1, 1);
      if (r + 1 < R) add(i, i + C, 1);
      if (c + 1 < C && r + 1 < R) { add(i, i + C + 1, 0.5); add(i + 1, i + C, 0.5); }
      if (c + 2 < C) add(i, i + 2, 0.18);
      if (r + 2 < R) add(i, i + 2 * C, 0.18);
    }
    const m = cons.length / 3;
    this.ca = new Int32Array(m); this.cb = new Int32Array(m); this.ck = new Float32Array(m); this.cr = new Float32Array(m);
    for (let j = 0; j < m; j++) { this.ca[j] = cons[3 * j]; this.cb[j] = cons[3 * j + 1]; this.ck[j] = cons[3 * j + 2]; }
    this.anchor = new Int32Array(n); this.lr = new Float32Array(n);
    for (let i = 0; i < n; i++) this.anchor[i] = Math.max(pinRow, 0) * C + this.col[i];
    this.needs = 'cold'; this.lastRoot = new THREE.Vector3(); this.hasLast = false; this.forceUp = false;
    this.cols = { caps: [], boxes: [], solids: [], pel: new Float32Array(16), pelInv: new Float32Array(16) };
  }
  /* kinematic coat (rest shape riding the chest) → out (world) */
  _targets(out, src = this.info.base) {
    const e = this.info.group.matrixWorld.elements;
    for (let i = 0; i < this.n; i++) {
      const x = src[3 * i], y = src[3 * i + 1], z = src[3 * i + 2];
      out[3 * i] = e[0] * x + e[4] * y + e[8] * z + e[12];
      out[3 * i + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
      out[3 * i + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
    }
  }
  _restLengths() {
    const T = this.T, d = (a, b) => Math.hypot(T[3 * a] - T[3 * b], T[3 * a + 1] - T[3 * b + 1], T[3 * a + 2] - T[3 * b + 2]);
    for (let j = 0; j < this.ca.length; j++) this.cr[j] = d(this.ca[j], this.cb[j]);
    for (let i = 0; i < this.n; i++) this.lr[i] = this.free[i] ? d(i, this.anchor[i]) : 0;
  }
  _colliders(physics, activeSet) {
    const f = this.f, b = f.rig.bn, info = this.info, K = this.cols, rp = f.root.position;
    _cl1.setFromMatrixScale(b.pelvis.matrixWorld);
    const ws = (K.ws = _cl1.y), th = (K.th = 0.014 * ws);
    K.floor = rp.y + 0.02;
    K.pel.set(b.pelvis.matrixWorld.elements); K.pelInv.set(_clM.copy(b.pelvis.matrixWorld).invert().elements);
    K.pr = info.pantsR.map((r) => r + 0.014);
    K.caps.length = 0;
    const tR = info.legR * 0.93 * ws + th, sR = info.legR * 0.72 * ws + th;
    let lapTop = -1e9, lapBot = 1e9, kneeZ = 0, flat = true;
    const hd = f.heading, ch = Math.cos(hd), sh = Math.sin(hd);
    for (const s of ['L', 'R']) {
      const H = b['hip' + s].getWorldPosition(new THREE.Vector3()), Kn = b['knee' + s].getWorldPosition(new THREE.Vector3()), A = b['ankle' + s].getWorldPosition(new THREE.Vector3());
      K.caps.push([H.x, H.y, H.z, Kn.x, Kn.y, Kn.z, tR], [Kn.x, Kn.y, Kn.z, A.x, A.y, A.z, sR]);
      lapTop = Math.max(lapTop, H.y + tR, Kn.y + tR); lapBot = Math.min(lapBot, H.y - tR * 0.4, Kn.y - tR * 0.4);
      kneeZ = Math.max(kneeZ, (Kn.x - rp.x) * sh + (Kn.z - rp.z) * ch);
      if (Math.abs(Kn.y - H.y) > 0.6 * RIG.thigh * ws) flat = false;
    }
    K.boxes.length = 0;
    const O = f.actionOpts, sc = f.root.scale.x;
    if (SEATED.has(f.action) && f.sitW > 0.02) {
      const top = rp.y + (O.seatHeight ?? 0.45), hw = (O.seatWidth ?? (f.action === 'drive' ? 0.56 : 0.5) * sc) / 2, hdp = (O.seatDepth ?? 0.44 * sc) / 2, zc = O.seatZ ?? 0.04 * sc;
      K.boxes.push({ cx: rp.x + sh * zc, cz: rp.z + ch * zc, rot: hd, hx: hw + th, hz: hdp + th, top: top + th, bottom: O.seatThickness != null ? top - O.seatThickness : rp.y - 1, up: false });
    }
    if (flat && f.ikW > 0.3) {   // thighs ~horizontal → lap: fabric inside it always lifts ON TOP of the thighs
      const hx = (f.rig.hipX + info.legR) * ws + th, z1 = kneeZ + tR;
      K.boxes.push({ cx: rp.x + sh * (z1 / 2), cz: rp.z + ch * (z1 / 2), rot: hd, hx, hz: z1 / 2, top: lapTop, bottom: lapBot, up: true });
    }
    K.solids = physics && physics.nearSolids ? physics.nearSolids(rp.x, rp.z, rp.y, 1.6, activeSet) : [];
    K.physics = physics;
    K.liq = f.inLiquid ? f.inLiquid.surfaceY : null;
    return K;
  }
  _collide(i, K) {
    const P = this.P, j = 3 * i;
    let x = P[j], y = P[j + 1], z = P[j + 2];
    const prevY = this.Q[j + 1];
    /* pants ellipsoid (pelvis local) */
    {
      const e = K.pelInv, lx = e[0] * x + e[4] * y + e[8] * z + e[12], ly = e[1] * x + e[5] * y + e[9] * z + e[13] + 0.01, lz = e[2] * x + e[6] * y + e[10] * z + e[14];
      const qx = lx / K.pr[0], qy = ly / K.pr[1], qz = lz / K.pr[2], dd = Math.hypot(qx, qy, qz);
      if (dd < 1 && dd > 1e-6) {
        const s = 1 / dd, X = lx * s, Y = ly * s - 0.01, Z = lz * s, M = K.pel;
        x = M[0] * X + M[4] * Y + M[8] * Z + M[12]; y = M[1] * X + M[5] * Y + M[9] * Z + M[13]; z = M[2] * X + M[6] * Y + M[10] * Z + M[14];
      }
    }
    /* leg capsules */
    for (const c of K.caps) {
      const abx = c[3] - c[0], aby = c[4] - c[1], abz = c[5] - c[2], L2 = abx * abx + aby * aby + abz * abz || 1e-9;
      const u = clamp(((x - c[0]) * abx + (y - c[1]) * aby + (z - c[2]) * abz) / L2, 0, 1);
      const px = c[0] + abx * u, py = c[1] + aby * u, pz = c[2] + abz * u;
      let dx = x - px, dy = y - py, dz = z - pz, d = Math.hypot(dx, dy, dz);
      if (d >= c[6]) continue;
      if (d < 1e-6) { dx = x - this.f.root.position.x; dy = 0; dz = z - this.f.root.position.z; d = Math.hypot(dx, dz) || 1; if (d === 1 && dx === 0) dx = 1; }
      const s = c[6] / d; x = px + dx * s; y = py + dy * s; z = pz + dz * s;
    }
    /* seat + lap boxes */
    for (const bx of K.boxes) {
      if (y >= bx.top || y <= bx.bottom) continue;
      const c = Math.cos(bx.rot), sn = Math.sin(bx.rot), dx = x - bx.cx, dz = z - bx.cz;
      const lx = dx * c - dz * sn, lz = dx * sn + dz * c;
      if (Math.abs(lx) >= bx.hx || Math.abs(lz) >= bx.hz) continue;
      const up = bx.top - y;
      if (bx.up || this.forceUp || prevY >= bx.top - 0.025) { y = bx.top; continue; }
      const px = bx.hx - Math.abs(lx), pz = bx.hz - Math.abs(lz);
      if (up * 1.5 <= Math.min(px, pz)) y = bx.top;
      else {
        let nx = lx, nz = lz;
        if (px < pz) nx = Math.sign(lx || 1) * bx.hx; else nz = Math.sign(lz || 1) * bx.hz;
        x = bx.cx + nx * c + nz * sn; z = bx.cz - nx * sn + nz * c;
      }
    }
    /* world solids */
    if (K.solids.length) {
      const W = K.physics;
      for (const { s, F } of K.solids) {
        if (y >= F.top + K.th || y <= F.bottom) continue;
        if (!W._inside(s, F, x, z, -K.th)) continue;
        const up = F.top + K.th - y, h = W._push(s, F, x, z, K.th);
        if (!h || this.forceUp || prevY >= F.top - 0.025 || up < h.pen) y += up;
        else { x = h.x; z = h.z; }
      }
    }
    if (y < K.floor) y = K.floor;
    P[j] = x; P[j + 1] = y; P[j + 2] = z;
  }
  _step(h, t, alpha, K, settle) {
    const P = this.P, Q = this.Q, T = this.T, T0 = this.T0, n = this.n, f = this.f;
    const keep = settle ? 1 - 10 * h : 1 - 2.0 * h, g = -3.2 * h * h, sitK = 1 - 0.75 * f.sitW, sd = f.sd;
    for (let i = 0; i < n; i++) {
      const j = 3 * i;
      const tx = T0[j] + (T[j] - T0[j]) * alpha, ty = T0[j + 1] + (T[j + 1] - T0[j + 1]) * alpha, tz = T0[j + 2] + (T[j + 2] - T0[j + 2]) * alpha;
      if (!this.free[i]) { Q[j] = P[j]; Q[j + 1] = P[j + 1]; Q[j + 2] = P[j + 2]; P[j] = tx; P[j + 1] = ty; P[j + 2] = tz; continue; }
      let k = keep;
      if (K.liq != null && P[j + 1] < K.liq) k *= 0.85;
      const vx = (P[j] - Q[j]) * k, vy = (P[j + 1] - Q[j + 1]) * k, vz = (P[j + 2] - Q[j + 2]) * k;
      Q[j] = P[j]; Q[j + 1] = P[j + 1]; Q[j + 2] = P[j + 2];
      let ax = 0, az = 0;
      if (!settle) { ax = 0.3 * Math.sin(t * 1.1 + sd + this.row[i] * 0.35); az = 0.3 * Math.sin(t * 0.83 + sd * 1.7 + this.col[i] * 0.2); }
      P[j] += vx + ax * h * h; P[j + 1] += vy + g; P[j + 2] += vz + az * h * h;
      const ks = this.kShape[i] * sitK * (settle ? 2 : 1);
      P[j] += (tx - P[j]) * ks; P[j + 1] += (ty - P[j + 1]) * ks; P[j + 2] += (tz - P[j + 2]) * ks;
    }
    for (let it = 0; it < 3; it++) {
      for (let c = 0; c < this.ca.length; c++) {
        const a = this.ca[c], b = this.cb[c], wa = this.free[a], wb = this.free[b], w = wa + wb;
        if (!w) continue;
        const ja = 3 * a, jb = 3 * b, dx = P[jb] - P[ja], dy = P[jb + 1] - P[ja + 1], dz = P[jb + 2] - P[ja + 2];
        const d = Math.hypot(dx, dy, dz);
        if (d < 1e-7) continue;
        const corr = ((d - this.cr[c]) / d) * this.ck[c] / w;
        if (wa) { P[ja] += dx * corr; P[ja + 1] += dy * corr; P[ja + 2] += dz * corr; }
        if (wb) { P[jb] -= dx * corr; P[jb + 1] -= dy * corr; P[jb + 2] -= dz * corr; }
      }
      for (let i = 0; i < n; i++) {
        if (!this.free[i]) continue;
        const j = 3 * i, an = 3 * this.anchor[i], dx = P[j] - P[an], dy = P[j + 1] - P[an + 1], dz = P[j + 2] - P[an + 2], d = Math.hypot(dx, dy, dz), mx = this.lr[i] * 1.03;
        if (d > mx) { const s = mx / d; P[j] = P[an] + dx * s; P[j + 1] = P[an + 1] + dy * s; P[j + 2] = P[an + 2] + dz * s; }
        this._collide(i, K);
      }
    }
  }
  _write() {
    const info = this.info, arr = info.geo.attributes.position.array, B = info.base, P = this.P;
    const e = _clM.copy(info.group.matrixWorld).invert().elements;
    for (let i = 0; i < this.n; i++) {
      const j = 3 * i;
      if (!this.free[i]) { arr[j] = B[j]; arr[j + 1] = B[j + 1]; arr[j + 2] = B[j + 2]; continue; }
      const x = P[j], y = P[j + 1], z = P[j + 2];
      arr[j] = e[0] * x + e[4] * y + e[8] * z + e[12];
      arr[j + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
      arr[j + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
    }
    info.geo.attributes.position.needsUpdate = true;
    info.geo.computeVertexNormals();      // cel bands + shared ink hull follow the folds
    info.geo.computeBoundingSphere();
  }
  /** Pre-settle in the CURRENT pose. cold: rebuild from the kinematic coat (seated → analytic drape guess). */
  settle(cold, physics = null, activeSet = null) {
    const f = this.f;
    f.root.updateWorldMatrix(true, true);
    this._targets(this.T); this.T0.set(this.T);
    const seated = SEATED.has(f.action) && f.sitW > 0.5;
    if (cold) {
      this._restLengths();
      if (seated) { this.info.poseInto(this.G, 0, 1); this._targets(this.P, this.G); } else this.P.set(this.T);
    }
    this.Q.set(this.P);
    const K = this._colliders(physics, activeSet);
    this.forceUp = seated;
    const N = cold ? 150 : 50;
    for (let s = 0; s < N; s++) this._step(CLOTH_H, 0, 1, K, true);
    this.forceUp = false;
    this.Q.set(this.P);
    this._write();
  }
  update(dt, t, physics = null, activeSet = null) {
    if (!this.nFree) return;
    const f = this.f, rp = f.root.position;
    if (this.hasLast && rp.distanceTo(this.lastRoot) > 1.0) this.needs = 'cold';   // un-announced teleport
    this.lastRoot.copy(rp); this.hasLast = true;
    if (this.needs) { const c = this.needs === 'cold'; this.needs = null; this.settle(c, physics, activeSet); return; }
    if (dt <= 0) return;
    f.root.updateWorldMatrix(true, true);
    this.T0.set(this.T); this._targets(this.T);
    const K = this._colliders(physics, activeSet);
    const steps = Math.max(1, Math.ceil(dt / CLOTH_H - 1e-6)), h = dt / steps;
    for (let s = 0; s < steps; s++) this._step(h, t - dt + (s + 1) * h, (s + 1) / steps, K, false);
    this._write();
  }
}

/* ═══════════════════════ 8. LIVING PEAR FOLK ═══════════════════════ */
const HAT_ALIAS = { bowler: 'bowler_hat', bowler_hat: 'bowler_hat', boater: 'bowler_hat', cap: 'flat_cap', flat_cap: 'flat_cap', top: 'top_hat', top_hat: 'top_hat', cloche: 'cloche_hat', cloche_hat: 'cloche_hat', none: 'none' };
const HAIR_ALIAS = { short: 'short_part', side: 'short_part', short_part: 'short_part', curly: 'short_part', middle: 'swept_back', swept_back: 'swept_back', bun: 'low_bun', low_bun: 'low_bun', ponytail: 'low_bun', long: 'bob', bob: 'bob', bald: 'none', none: 'none' };
const toXZ = (p) => (p.isObject3D ? new THREE.Vector3(p.position.x, 0, p.position.z) : Array.isArray(p) ? new THREE.Vector3(p[0], 0, p[1]) : new THREE.Vector3(p.x, 0, p.z));
const IK_ACTIONS = new Set(['crouch', 'sit', 'cards', 'drive', 'pedal']);

/**
 * new PearFolk({
 *   seed, sex, heritage, bodyType|type, hairStyle|hair, hat|headwear, facialHair|moustache, outfit, faceStyle,
 *   skin, coat, vest, shirt, pants, boots, scarf, hatColor,           // optional colour overrides
 *   scale, heading, expression, action, actionOpts, mounted, puffs,
 *   cloth                                                              // false → static coat (crowd LOD)
 * })
 * Seated opts: seatHeight (0.45) · seatWidth (0.5, drive 0.56) · seatDepth (0.44) · seatZ (0.04) · seatThickness
 * Shot cuts:   setAction(name, { ...opts, cut: true })  → pose snaps + coat cold-settles (deterministic first frame)
 * Expressions: calm neutral happy worried shocked panic angry talking focused sad confused
 * Actions: idle · talk · look_up · carry{prop} · wave · point · cheer · flail · chat · cards/sit{seatHeight}
 *          crouch{cycle} · pedal{crankZ,crankY,crankR} · drive{seatHeight}
 */
export class PearFolk {
  constructor(o = {}) {
    this.seed = o.seed ?? 1;
    const opts = {
      sex: o.sex, heritage: o.heritage, type: o.type ?? o.bodyType, outfit: o.outfit, faceStyle: o.faceStyle, hairColor: o.hairColor,
      hair: HAIR_ALIAS[o.hair ?? o.hairStyle], headwear: o.headwear ?? (o.hat === null ? 'none' : o.hat ? HAT_ALIAS[o.hat] : undefined),
      facialHair: o.facialHair ?? (o.moustache === true ? 'mustache' : o.moustache === false ? 'none' : undefined),
      skin: o.skin, coat: o.coat, vest: o.vest ?? undefined, shirt: o.shirt, pants: o.pants, boots: o.boots, scarf: o.scarf, hatColor: o.hatColor,
    };
    if (opts.vest === null) delete opts.vest;
    this.spec = makeSpec(String(this.seed), opts);
    this.rig = buildRig(this.spec);
    this.root = new THREE.Group();
    this.root.name = o.name || `pearfolk_${this.seed}`;
    this.root.userData.folk = this;
    this.root.scale.setScalar(o.scale ?? 1);
    const BT = BODY_TYPES[this.spec.type] || BODY_TYPES.default;
    this.shadowBase = 0.34;
    this.shadow = makeContactShadow(0.3 * BT.hip * BT.gir + 0.06, this.shadowBase);
    this.root.add(this.shadow);
    this.root.add(this.rig.group);
    this.leftHand = this.rig.sockets.L;
    this.rightHand = this.rig.sockets.R;
    this.head = this.rig.headGroup;
    this.rnd = mulberry32(pfHash(String(this.seed)) ^ 0x9e3779b9);
    this.sd = (pfHash(String(this.seed)) % 1000) * 0.0137;
    /* cloth: true (default) = Verlet coat · false = analytic static coat (cheap crowd LOD) */
    this.cloth = o.cloth === false ? null : new CoatCloth(this, this.rig.clothInfo);
    this._initState(o);
  }

  _initState(o) {
    this.puffs = o.puffs || null;
    this.heading = o.heading ?? 0; this.root.rotation.y = this.heading;
    this.speed = 0; this.h = this.rnd() * Math.PI * 2; this.moveAmt = 0; this.sprintAmt = 0; this.ikW = 0;
    this.gaitMode = 'walk'; this.pathSpeed = 1.25;
    this.path = null; this.pathIdx = 0; this.loop = false; this.onArrive = null; this.desiredHeading = null; this.turn = null;
    this.reactT = null; this.reactHop = 0;
    this.action = 'idle'; this.actionOpts = {}; this.actionT = 0; this.actionProp = null; this.crouchReach = 0;
    this.exprName = 'calm'; this.tint = 0;
    this.breath = this.rnd() * 6; this.blinkT = 0.6 + this.rnd() * 3; this.blinkClock = 9;
    this.lookTarget = null; this.lookYaw = 0; this.lookPitch = 0; this.sac = new THREE.Vector2(); this.sacT = 0;
    this.hatY = 0; this.hatV = 0; this.steamT = 0; this.talking = false; this.crankAngle = 0; this.mounted = !!o.mounted;
    this.arm = { L: { sx: 0, sy: 0, sz: 0, ex: 0, ez: 0 }, R: { sx: 0, sy: 0, sz: 0, ex: 0, ez: 0 } };
    this._prevH = this.h;
    this.sitW = 0; this.held = { L: null, R: null };
    this.vy = 0; this.wade = 0; this._wadeDrag = 1; this.inLiquid = null; this._ringT = 0; this._snap = true;
    if (o.expression) this.setExpression(o.expression, false);
    if (o.action) this.setAction(o.action, o.actionOpts || {});
  }

  /* ─────────── public API (chainable) ─────────── */
  /** y optional: place on top of a crate/wall (physics then locks it to that solid's topY) */
  placeAt(x, z, heading = this.heading, y) {
    this.root.position.set(x, y ?? (this.mounted ? this.root.position.y : 0), z);
    this.heading = heading; this.root.rotation.y = heading; this.path = null; this.speed = 0; this.vy = 0;
    this.turn = null; this.desiredHeading = null; this.moveAmt = 0; this.sprintAmt = 0; this._snap = true;
    if (this.cloth) this.cloth.needs = 'cold';     // settles in the new pose on the next update
    return this;
  }
  /**
   * equipProp('left'|'right'|'L'|'R', prop, { offset:[x,y,z], rot:[x,y,z], grip:'hold'|'hang'|'raw' })
   * Prop origin = grip point. 'hold': prop +Y points out of the fist (sticks, torches, umbrellas, signs);
   * 'hang': prop hangs below the hand (bucket, briefcase, lantern). Inherits root.scale (kids → kid-size props).
   */
  equipProp(hand, prop, { offset = [0, 0, 0], rot = [0, 0, 0], grip = 'hold' } = {}) {
    const s = /^r/i.test(hand) ? 'R' : 'L';
    this.unequipProp(s);
    const sock = s === 'L' ? this.leftHand : this.rightHand;
    const g = new THREE.Group(); g.name = 'grip' + s;
    if (grip === 'hold') g.rotation.set(Math.PI / 2, 0, 0);
    else if (grip === 'hang') g.rotation.set(Math.PI, 0, 0);
    g.position.set(offset[0], offset[1], offset[2]);
    prop.rotation.set(rot[0], rot[1], rot[2]);
    prop.traverse((o) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
    g.add(prop); sock.add(g);
    this.held[s] = { prop, grip: g, kind: grip };
    return this;
  }
  unequipProp(hand) {
    const s = /^r/i.test(hand) ? 'R' : 'L', h = this.held[s];
    if (h) { h.grip.remove(h.prop); h.grip.parent && h.grip.parent.remove(h.grip); this.held[s] = null; return h.prop; }
    return null;
  }
  followPath(points, { speed, mode = 'walk', loop = false, onArrive = null } = {}) {
    this.path = points.map(toXZ); this.pathIdx = 0; this.loop = loop; this.onArrive = onArrive;
    this.gaitMode = mode; this.pathSpeed = speed ?? (mode === 'sprint' ? 4.2 : 1.25); this.desiredHeading = null;
    return this;
  }
  walkTo(p, o = {}) { return this.followPath([p], { ...o, mode: 'walk' }); }
  sprintTo(p, o = {}) { return this.followPath([p], { ...o, mode: 'sprint' }); }
  stop() { this.path = null; return this; }
  faceTo(a) {
    const h = typeof a === 'number' ? a : (() => { const p = toXZ(a); return Math.atan2(p.x - this.root.position.x, p.z - this.root.position.z); })();
    const d = angleDiff(this.heading, h);
    if (Math.abs(d) > 2.2) this.turn = { t: 0, from: this.heading, to: this.heading + d };
    else this.desiredHeading = this.heading + d;
    return this;
  }
  setAction(name = 'idle', opts = {}) {
    if (this.actionProp && this.actionProp !== opts.prop && this.actionProp.parent) this.actionProp.parent.remove(this.actionProp);
    this.actionProp = null;
    this.action = name; this.actionOpts = opts; this.actionT = 0;
    if (name === 'carry' && opts.prop) {
      const p = opts.prop; this.rig.bn.chest.add(p);
      p.position.set(0, 0.32, 0.22 + (opts.propDepth ?? 0.12)); p.rotation.set(0, 0, 0);
      this.actionProp = p;
    }
    this.shadow.visible = name !== 'pedal' && name !== 'drive' && !opts.hideShadow;
    /* cut: true → snap pose blends (IK, seat, arms) and cold-settle the coat: first frame of a shot is final */
    if (opts.cut) {
      this.ikW = IK_ACTIONS.has(name) ? 1 : 0; this.sitW = SEATED.has(name) ? 1 : 0; this._snap = true;
      if (!this.path) { this.speed = 0; this.moveAmt = 0; this.sprintAmt = 0; }
    }
    if (this.cloth) this.cloth.needs = opts.cut || this.cloth.needs === 'cold' ? 'cold' : 'warm';
    return this;
  }
  setExpression(name, react = true) {
    if (!FACE_EXPR[name] || name === this.exprName) return this;
    this.exprName = name;
    if (react && (name === 'shocked' || name === 'panic' || name === 'angry' || name === 'confused')) this.react(name === 'shocked' || name === 'panic' ? 0.08 : 0.035);
    if ((name === 'shocked' || name === 'panic') && this.rig.hatG.children.length) this.hatV = 2.6;
    return this;
  }
  setLookTarget(target) { this.lookTarget = target; return this; }
  setTalking(on) { this.talking = !!on; return this; }
  react(hop = 0.05) { this.reactT = 0; this.reactHop = hop; return this; }
  get height() { return this.rig.height * this.root.scale.x; }
  dispose() { this.rig.dispose(); }

  /* ─────────── internals ─────────── */
  _targetPos() {
    const T = this.lookTarget;
    if (!T) return null;
    if (T instanceof PearFolk) return T.head.getWorldPosition(_v2);
    if (T.isObject3D) return isShown(T) ? T.getWorldPosition(_v2) : null;
    if (T.isVector3) return _v2.copy(T);
    return null;
  }
  /* 2-bone leg IK in the pelvis's space (rig units); z forward, y up, relative to the hip joint */
  _ik(side, z, y, toe = 0) {
    const b = this.rig.bn, L1 = RIG.thigh, L2 = RIG.shin, dmax = L1 + L2 - 1e-4;
    let d = Math.hypot(z, y);
    if (d > dmax) { const s = dmax / d; z *= s; y *= s; d = dmax; }
    d = Math.max(d, 1e-3);
    const phi = Math.atan2(z, -y);
    const a = Math.acos(clamp((L1 * L1 + d * d - L2 * L2) / (2 * L1 * d), -1, 1));
    const k = Math.acos(clamp((L1 * L1 + L2 * L2 - d * d) / (2 * L1 * L2), -1, 1));
    const hx = -(phi + a), kx = Math.PI - k;
    return [hx, kx, -(hx + kx) + toe];
  }
  /* grounding: physics support (solids lock y to topY; liquids never support → sink to floorY, wade drag, rings) */
  _ground(dt, physics, activeSet) {
    const r = this.root;
    if (!physics) { r.position.y = 0; this.vy = 0; this.wade = 0; this._wadeDrag = 1; this.inLiquid = null; return; }
    const sc = r.scale.x, rad = 0.26 * sc * (BODY_TYPES[this.spec.type] || BODY_TYPES.default).hip;
    const res = physics.resolveBody(r.position.x, r.position.z, r.position.y, rad, activeSet);
    r.position.x = res.x; r.position.z = res.z;
    const L = res.liquid, target = res.supportY;
    if (target >= r.position.y - 1e-4) { r.position.y = target; this.vy = 0; }
    else if (L && r.position.y <= L.surfaceY + 0.05) {
      const v = L.viscosity ?? 1;
      this.vy = damp(this.vy, -1.2 / (1 + v), 4, dt);
      r.position.y = Math.max(target, r.position.y + this.vy * dt);
    } else {
      this.vy -= 9.8 * dt; r.position.y += this.vy * dt;
      if (r.position.y <= target) { r.position.y = target; this.vy = 0; }
    }
    if (L && r.position.y < L.surfaceY) {
      const imm = clamp((L.surfaceY - r.position.y) / (RIG.height * sc * this.rig.scaleH), 0, 1);
      this.inLiquid = L; this.wade = imm;
      this._wadeDrag = 1 / (1 + (L.viscosity ?? 1) * imm * 2.5);
      this._ringT -= dt * (0.6 + this.speed * 1.4);
      if (this._ringT <= 0) {
        this._ringT = 0.55 + this.rnd() * 0.3;
        physics.emitRing(r.position.x, L.surfaceY + 0.012, r.position.z, L.ringColor ?? 0xffffff, (0.35 + imm * 0.6) * sc, this.puffs);
      }
    } else { this.inLiquid = null; this.wade = 0; this._wadeDrag = 1; }
  }

  _loco(dt, drag = 1) {
    const r = this.root;
    let want = 0;
    if (this.path && !this.turn) {
      const tgt = this.path[this.pathIdx];
      const dx = tgt.x - r.position.x, dz = tgt.z - r.position.z, dist = Math.hypot(dx, dz);
      if (dist < 0.15 + this.speed * 0.1) {
        this.pathIdx++;
        if (this.pathIdx >= this.path.length) {
          if (this.loop) this.pathIdx = 0;
          else { this.path = null; const cb = this.onArrive; this.onArrive = null; cb && cb(this); }
        }
      } else {
        const desired = Math.atan2(dx, dz), diff = angleDiff(this.heading, desired);
        if (Math.abs(diff) > 2.2 && this.speed < 1.5) this.turn = { t: 0, from: this.heading, to: this.heading + diff };
        else {
          this.heading += diff * (1 - Math.exp(-(this.gaitMode === 'sprint' ? 6 : 8) * dt));
          want = this.pathSpeed * (Math.abs(diff) > 1.2 ? 0.4 : 1);
          if (!this.loop && this.pathIdx === this.path.length - 1) want *= clamp(dist / 0.9, 0.3, 1);
        }
      }
    } else if (!this.turn && this.desiredHeading != null) {
      this.heading = damp(this.heading, this.desiredHeading, 8, dt);
      if (Math.abs(this.desiredHeading - this.heading) < 0.002) { this.heading = this.desiredHeading; this.desiredHeading = null; }
    }
    if (this.turn) {
      const T = this.turn; T.t += dt;
      if (T.t >= 0.12) this.heading = lerp(T.from, T.to, easeOutBack(clamp((T.t - 0.12) / 0.22, 0, 1)));
      if (T.t > 0.6) { this.heading = T.to; this.turn = null; }
      want = 0;
    }
    want *= drag;
    const accel = want > this.speed ? (this.gaitMode === 'sprint' ? 8 : 5) : this.turn ? 22 : 7;
    this.speed = damp(this.speed, want, accel, dt);
    r.rotation.y = this.heading;
    const s = this.speed * dt;
    r.position.x += Math.sin(this.heading) * s;
    r.position.z += Math.cos(this.heading) * s;
    this.moveAmt = damp(this.moveAmt, clamp(this.speed / 0.5, 0, 1), 10, dt);
    this.sprintAmt = damp(this.sprintAmt, this.speed > 2.2 ? 1 : 0, 6, dt);
    /* gait phase from distance → feet never slide.  walk ≈ 1.33 m per half-cycle, sprint ≈ 1.33·(run) */
    const scale = r.scale.x * this.rig.scaleH;
    const radPerM = lerp(5.5 / 1.33, 10.5 / 4.4, this.sprintAmt) / scale;
    this.h += s * radPerM;
  }
  _dust(side) {
    if (!this.puffs || this.inLiquid) return;          // no dirt kicked up in liquid
    this.rig.bn['ankle' + side].getWorldPosition(_v); _v.y = this.root.position.y + 0.04;   // feet on steps / solids
    const bx = -Math.sin(this.heading), bz = -Math.cos(this.heading), sc = this.root.scale.x;
    for (let i = 0; i < 2; i++) this.puffs.emit(_v, { vel: { x: bx * 0.8, y: 0.35, z: bz * 0.8 }, spread: 0.5, life: 0.6, size0: 0.07 * sc, size1: 0.42 * sc, color: 0xf3e2c3, opacity: 0.55, drag: 3.2, jitter: 0.08 });
  }

  /* ─────────── per-frame ─────────── */
  /** physics: WorldPhysics | null  ·  activeSet: name of the visible set (filters colliders) */
  update(dt, t, physics = null, activeSet = null) {
    dt = clamp(dt, 0, 0.05);
    this._loco(dt, physics && !this.mounted ? this._wadeDrag : 1);
    if (!this.mounted) this._ground(dt, physics, activeSet);
    const rig = this.rig, b = rig.bn, A = this.action, O = this.actionOpts, m = this.moveAmt, r = this.sprintAmt, sd = this.sd;
    const E = this.exprName;
    this.actionT += dt;
    for (const k of BONES) b[k].rotation.copy(rig.rest[k]);
    const pel = b.pelvis, Sk = rig.skirt ? 0.65 : 1;

    /* breathing */
    this.breath += dt * (1.7 + r * 4.5 + (E === 'shocked' || E === 'panic' || E === 'angry' ? 1.4 : 0));
    const br = Math.sin(this.breath);
    for (const g of rig.breathers) { g.userData.bs ??= g.scale.clone(); g.scale.set(g.userData.bs.x * (1 + 0.014 * br), g.userData.bs.y, g.userData.bs.z * (1 + 0.022 * br)); }

    /* squash & stretch + hop (feet planted otherwise) */
    let sy = 1, hop = 0;
    if (this.turn) sy *= popCurve(this.turn.t);
    if (this.reactT != null) {
      this.reactT += dt; const k = this.reactT; sy *= popCurve(k);
      if (k > 0.1 && k < 0.4) hop = this.reactHop * Math.sin((Math.PI * (k - 0.1)) / 0.3);
      if (k > 1) this.reactT = null;
    }
    const sx = 1 / Math.sqrt(sy);
    rig.group.scale.set(sx, sy, sx); rig.group.position.y = hop;
    this.shadow.material.opacity = this.shadowBase * (1 - clamp(hop * 5, 0, 0.6));
    this.shadow.scale.setScalar(1 - hop * 2);

    /* ── legs: FK locomotion (builder's walk/run clip, distance-phased) ── */
    const h = this.h, f = Math.sin(h), v = Math.cos(h), iw = Math.sin(t * 0.6 + sd);
    const amp = lerp(0.5, 1, r) * Sk * m, kA = lerp(0.85, 1.5, r) * Sk * m * (1 + this.wade * 0.8), kB = lerp(0.1, 0.2, r) * m;
    const fk = {
      hipL: -f * amp, hipR: f * amp,
      kneeL: kB + kA * Math.pow(Math.max(0, v), 1.3), kneeR: kB + kA * Math.pow(Math.max(0, -v), 1.3),
    };
    fk.ankleL = -0.35 * (fk.hipL + fk.kneeL) * m; fk.ankleR = -0.35 * (fk.hipR + fk.kneeR) * m;
    /* idle weight shift: one knee softens, hips roll */
    const shift = (1 - m) * (1 - this.ikW);
    fk.kneeL += Math.max(0, iw) * 0.08 * shift; fk.kneeR += Math.max(0, -iw) * 0.08 * shift;
    fk.hipL -= Math.max(0, iw) * 0.04 * shift; fk.hipR -= Math.max(0, -iw) * 0.04 * shift;
    fk.ankleL -= Math.max(0, iw) * 0.04 * shift; fk.ankleR -= Math.max(0, -iw) * 0.04 * shift;
    let pelY = RIG.hipY + m * (lerp(0.02, 0.065, r) * (1 - Math.abs(f)) - lerp(0.006, 0.03, r)) + (1 - m) * (br * 0.004 - Math.abs(iw) * 0.006);
    let pelZ = 0;
    /* dust on foot strike while sprinting */
    if (r > 0.35 && m > 0.5) {
      const tau = Math.PI * 2, a0 = this._prevH % tau, a1 = h % tau;
      const crossed = (x) => (a0 < x && a1 >= x) || (a1 < a0 && (a0 < x || a1 >= x));
      if (crossed(Math.PI / 2)) this._dust('L');
      if (crossed(Math.PI * 1.5)) this._dust('R');
    }
    this._prevH = h;

    /* ── legs: IK actions ── */
    this.ikW = this._snap ? (IK_ACTIONS.has(A) ? 1 : 0) : damp(this.ikW, IK_ACTIONS.has(A) ? 1 : 0, 9, dt);
    let ik = null, ikPelY = pelY, chestLean = 0;
    const S = rig.scaleH * this.root.scale.x, hx = rig.hipX, g0 = RIG.ankleGround;
    if (this.ikW > 0.001) {
      if (A === 'crouch') {
        const cyc = O.cycle ?? 3.2, u = ((this.actionT + sd) % cyc) / cyc;
        const reach = smoothstep(0.15, 0.45, u) * (1 - smoothstep(0.6, 0.9, u)); this.crouchReach = reach;
        ikPelY = g0 + 0.79 * (0.56 - 0.07 * reach); chestLean = 0.55 + 0.35 * reach;
        ik = { L: this._ik('L', 0.16, g0 - ikPelY), R: this._ik('R', -0.06, g0 - ikPelY) };
      } else if (A === 'pedal') {
        const cz = (O.crankZ ?? 0.16) / S, cy = (O.crankY ?? -0.34) / S, cr = (O.crankR ?? 0.085) / S, a = this.crankAngle;
        ikPelY = 0; chestLean = 0.32;
        ik = { L: this._ik('L', cz + cr * Math.sin(a), cy + cr * Math.cos(a) + 0.04), R: this._ik('R', cz + cr * Math.sin(a + Math.PI), cy + cr * Math.cos(a + Math.PI) + 0.04) };
      } else if (A === 'sit' || A === 'cards' || A === 'drive') {
        ikPelY = (O.seatHeight ?? 0.45) / S + SEAT_GAP; chestLean = A === 'drive' ? 0.04 : 0.06;
        const fz = (O.footZ ?? 0.34) / S, fy = (O.footY ?? 0) / S + g0;
        ik = { L: this._ik('L', fz, fy - ikPelY), R: this._ik('R', fz - 0.02, fy - ikPelY) };
      }
    }
    const w = this.ikW;
    for (const sdn of ['L', 'R']) {
      const I = ik ? ik[sdn] : [fk['hip' + sdn], fk['knee' + sdn], fk['ankle' + sdn]];
      b['hip' + sdn].rotation.x += lerp(fk['hip' + sdn], I[0], w);
      b['knee' + sdn].rotation.x += lerp(fk['knee' + sdn], I[1], w);
      b['ankle' + sdn].rotation.x += lerp(fk['ankle' + sdn], I[2], w);
    }
    pel.position.set(0, lerp(pelY, ikPelY, w), pelZ);
    pel.rotation.y += -f * lerp(0.07, 0.12, r) * m;
    pel.rotation.z += 0.025 * iw * shift;
    b.chest.rotation.z -= 0.02 * iw * shift;

    /* ── chest / spine ── */
    b.chest.rotation.x += m * lerp(0.035, 0.28, r) * (1 - w) + chestLean * w + (1 - m) * br * 0.012;
    b.chest.rotation.y += f * lerp(0.1, 0.14, r) * m;
    if (E === 'sad') b.chest.rotation.x += 0.12;
    if (E === 'angry') b.chest.rotation.x += 0.07;
    if ((E === 'shocked' || E === 'panic') && m < 0.5) { b.chest.rotation.x -= 0.12; pel.position.z = -0.04; }
    if (A === 'look_up') { b.chest.rotation.x -= 0.2; pel.rotation.x -= 0.05; }

    /* ── arms: targets (deltas over rest), smoothed ── */
    const out = (s) => (s === 'L' ? -1 : 1);
    const tg = {};
    for (const s of ['L', 'R']) {
      const fs = s === 'L' ? f : -f;
      tg[s] = {
        sx: fs * lerp(0.5, 1, r) * m,
        sy: 0,
        sz: out(s) * (0.1 * r * m - br * 0.015 * (1 - m)),
        ex: (-lerp(0.15, 1.3, r) - lerp(0.35, 0.2, r) * Math.max(0, -fs)) * m + Math.sin(t * 0.9 + sd + (s === 'L' ? 0 : 1)) * 0.02 * (1 - m),
        ez: 0,
      };
    }
    let rate = 30;
    const both = (fn) => { fn(tg.L, 'L'); fn(tg.R, 'R'); };
    const talkGest = (amtL, amtR, t2) => {
      const i = Math.sin(t2 * 1.8), hR = sstep(0, 1, Math.max(0, i) * 1.4) * amtR, hL = sstep(0, 1, Math.max(0, -i) * 1.4) * amtL, vv = Math.sin(t2 * 7.5);
      tg.R.sx = -0.5 * hR; tg.R.sz = 0.1 * hR; tg.R.ex = -0.95 * hR + 0.18 * hR * vv;
      tg.L.sx = -0.5 * hL; tg.L.sz = -0.1 * hL; tg.L.ex = -0.95 * hL + 0.18 * hL * vv;
    };
    switch (A) {
      case 'carry': both((a, s) => { a.sx = -1.05 + 0.05 * f * m; a.sz = out(s) * 0.02; a.ex = -0.95; }); rate = 20; break;
      case 'wave': tg.R.sx = -0.15; tg.R.sz = 2.55; tg.R.ex = -0.45; tg.R.ez = -0.45 * Math.sin(t * 10); rate = 22; break;
      case 'point': tg.R.sx = -1.45; tg.R.sz = 0.12; tg.R.ex = 0.08; rate = 20; break;
      case 'cheer': both((a, s) => { a.sz = out(s) * (2.65 + 0.15 * Math.sin(t * 7 + sd)); a.sx = -0.25; a.ex = -0.3; }); rate = 22; break;
      case 'flail': both((a, s) => { const ph = s === 'L' ? 0 : 1.3; a.sz = out(s) * (2.3 + 0.45 * Math.sin(t * 15 + ph)); a.sx = -0.3 + 0.3 * Math.sin(t * 11 + ph); a.ex = -0.4; }); rate = 28; break;
      case 'talk': talkGest(1, 1, t); rate = 18; break;
      case 'chat': talkGest(this.talking ? 1 : 0.15, this.talking ? 1 : 0.2, t + sd); rate = 16; break;
      case 'sit': {   // relaxed: hands rest on the lap / near the knees
        const sway = Math.sin(t * 0.7 + sd) * 0.03;
        both((a, s) => { a.sx = -0.3 + sway; a.sz = out(s) * -0.1; a.ex = -0.9; });
        rate = 10; break;
      }
      case 'cards': {
        const u = ((this.actionT + sd) % 2.8) / 2.8, fl = Math.sin(Math.PI * smoothstep(0.7, 1, u));
        both((a, s) => { a.sx = -0.8; a.sz = out(s) * -0.02; a.ex = -1.15; });
        tg.R.sx -= 0.5 * fl; tg.R.ex += 0.45 * fl; rate = 16; break;
      }
      case 'drive': both((a, s) => { a.sx = -0.95; a.sz = out(s) * 0.06; a.ex = -0.55; }); tg.R.ez = 0.08 * Math.sin(t * 1.3 + sd); rate = 16; break;
      case 'pedal': both((a, s) => { a.sx = -1.0; a.sz = out(s) * 0.04; a.ex = -0.4; }); rate = 16; break;
      case 'crouch': { const c = this.crouchReach; tg.R.sx = -0.4 - 0.6 * c; tg.R.ex = -0.2 + 0.1 * c; tg.L.sx = -0.7; tg.L.ex = -1.1; rate = 14; break; }
      case 'look_up': both((a, s) => { a.sz = out(s) * 0.05; a.ex = -0.1; }); break;
      default:
        if ((E === 'shocked' || E === 'panic') && m < 0.5) { both((a, s) => { a.sx = -0.95; a.sz = out(s) * -0.05; a.ex = -1.65 + Math.sin(t * 38) * 0.012; }); rate = 24; }
        else if (E === 'angry' && m < 0.5) { both((a, s) => { a.sz = out(s) * -0.02; a.ex = -0.55; a.sx = 0.05; }); rate = 14; }
        else if (E === 'sad' && m < 0.5) { both((a) => { a.sx = 0.06; a.ex = -0.05; }); rate = 8; }
        else if (E === 'confused' && m < 0.5) { tg.R.sx = -0.55; tg.R.sz = 0.25; tg.R.ex = -2.1; rate = 12; }
        else if (E === 'focused' && m < 0.5) { both((a, s) => { a.sx = -0.15; a.ex = -0.6; a.sz = out(s) * -0.02; }); rate = 10; }
    }
    if (E === 'panic' && m > 0.5 && A === 'idle') both((a, s) => { a.sz += out(s) * 0.25; a.ex -= 0.2 * Math.sin(t * 16); });
    /* held props: nudge that arm out from the coat so the prop never clips it */
    for (const s of ['L', 'R']) if (this.held[s]) { tg[s].sz += out(s) * 0.12; tg[s].sx -= 0.06; if (this.held[s].kind === 'hold') tg[s].ex -= 0.25; }
    for (const s of ['L', 'R']) {
      const st = this.arm[s], T = tg[s];
      for (const k of ['sx', 'sy', 'sz', 'ex', 'ez']) st[k] = this._snap ? T[k] : damp(st[k], T[k], rate, dt);
      const sh = b['shoulder' + s].rotation, el = b['elbow' + s].rotation;
      sh.x += st.sx; sh.y += st.sy; sh.z += st.sz; el.x += st.ex; el.z += st.ez;
    }

    /* ── head look ── */
    let ty, tp, hasT = false;
    const tpos = this._targetPos();
    if (tpos) {
      this.root.updateMatrixWorld();
      _v.copy(tpos); this.root.worldToLocal(_v);
      const headY = 1.62 * rig.scaleH;
      ty = Math.atan2(_v.x, _v.z); tp = -Math.atan2(_v.y - headY, Math.hypot(_v.x, _v.z)); hasT = true;
    } else {
      this.sacT -= dt;
      if (this.sacT <= 0) { this.sacT = 1.4 + this.rnd() * 2.8; this.sac.set((this.rnd() - 0.5) * 0.7, (this.rnd() - 0.5) * 0.12); }
      ty = this.sac.x * (1 - m * 0.75); tp = this.sac.y;
    }
    ty = clamp(ty, -1.2, 1.2); tp = clamp(tp, -0.55, 0.45);
    this.lookYaw = this._snap ? ty : damp(this.lookYaw, ty, hasT ? 5 : 3, dt);
    this.lookPitch = this._snap ? tp : damp(this.lookPitch, tp, 5, dt);
    b.chest.rotation.y += this.lookYaw * 0.3;
    const hd = b.head.rotation;
    hd.x += this.lookPitch * 0.85 - b.chest.rotation.x * 0.4 + (1 - m) * Math.sin(t * 0.8 + sd) * 0.015 + m * Math.sin(h * 2) * lerp(0.02, 0.05, r);
    hd.y += this.lookYaw * 0.7 - f * 0.04 * m;
    hd.z += 0.02 * Math.sin(t * 0.7 + sd);
    if (r > 0.5 && E === 'panic') hd.y += Math.sin(h * 0.7 + 1) * 0.3 * r;
    if (E === 'sad') hd.x += 0.18;
    if (E === 'confused') hd.z += 0.16;
    if (E === 'angry') hd.x += 0.06;
    if (E === 'happy') hd.z -= 0.05;
    if (A === 'look_up') hd.x -= 0.36;
    if (A === 'chat' && !this.talking) hd.x += 0.04 * Math.max(0, Math.sin(t * 1.3 + sd));

    /* ── coat: Verlet cloth (or static LOD) ── */
    this.sitW = this._snap ? (SEATED.has(A) ? 1 : 0) : damp(this.sitW, SEATED.has(A) ? 1 : 0, 9, dt);
    if (this.cloth) this.cloth.update(dt, t, physics, activeSet);
    else rig.coatPose(this.sitW > 0.02 ? 0 : Math.max(Math.abs(b.hipL.rotation.x), Math.abs(b.hipR.rotation.x)), this.sitW < 0.002 ? 0 : this.sitW);

    /* ── painted face: expression · blink · talk ── */
    this.blinkT -= dt;
    if (this.blinkT <= 0) { this.blinkClock = 0; this.blinkT = this.rnd() < 0.15 ? 0.3 : 1.8 + this.rnd() * 3.6; }
    this.blinkClock += dt;
    const closed = this.blinkClock < 0.12 && E !== 'shocked' && E !== 'panic';
    let fe = E, phase = 0;
    if ((this.talking || A === 'talk') && (E === 'calm' || E === 'neutral' || E === 'happy' || E === 'focused' || E === 'confused')) fe = 'talking';
    if (fe === 'talking') phase = TALK_PHASES[Math.floor((t + sd) * 9) % TALK_PHASES.length];
    rig.face.set(fe, phase, closed);
    this.tint = damp(this.tint, E === 'angry' ? 1 : 0, 6, dt);
    rig.mats.head.color.setRGB(1, 1 - 0.22 * this.tint, 1 - 0.3 * this.tint);

    /* steam (angry) */
    if (E === 'angry' && this.puffs && isShown(this.root)) {
      this.steamT -= dt;
      if (this.steamT <= 0) {
        this.steamT = 0.15; const sc = this.root.scale.x * rig.scaleH;
        for (const s of [-1, 1]) {
          rig.headGroup.localToWorld(_v.set(s * 0.15, 0.13, 0));
          this.puffs.emit(_v, { vel: { x: s * 0.3 * sc, y: 1.0 * sc, z: 0 }, spread: 0.15, life: 1.1, size0: 0.06 * sc, size1: 0.36 * sc, color: 0xffffff, opacity: 0.8, drag: 1.2 });
        }
      }
    }
    /* hat pop (shocked / panic) */
    if (this.hatY > 0 || this.hatV !== 0) {
      this.hatY += this.hatV * dt; this.hatV -= 14 * dt;
      if (this.hatY <= 0) { this.hatY = 0; this.hatV = Math.abs(this.hatV) > 0.6 ? -this.hatV * 0.25 : 0; }
      rig.hatG.position.y = this.hatY * 0.45;
      rig.hatG.rotation.z = this.hatY * 0.9;
    }
    this._snap = false;
  }
}

/* ═══════════════════════ 9. WORLD PHYSICS (deterministic solids vs liquids) ═══════════════════════
 *   const physics = new WorldPhysics({ groundY: 0 }).attach(scene);       // attach → surface rings
 *   physics.addSolid({ set:'setA', type:'box', min:[-10,-4.4], max:[10,-4.0], topY:1.3 });          // wall / fence
 *   physics.addSolid({ set:'setA', type:'cylinder', cx:6, cz:-8, r:2, topY:6 });                     // pillar / silo
 *   physics.addSolid({ set:'setA', type:'box', cx:0, cz:0, hx:1.7, hz:0.8, topY:1.8, dynamicObj: cart }); // follows the cart
 *   physics.addSolid({ set:'setA', type:'box', min:[-40,-8.2], max:[40,-3.4], bottomY:5.6, topY:6.4 });  // overhead deck → walk under
 *   physics.addSolidFromObject(crate, { set:'setB' });
 *   physics.addLiquid({ set:'setB', type:'plane', surfaceY:-0.7, floorY:-2.2, viscosity:0.6, ringColor:0xffffff });  // water
 *   const pool = physics.addLiquid({ set:'setA', type:'box', min:[-20,-10], max:[20,10], surfaceY:0, floorY:0, viscosity:6, ringColor:0x8a5a30 }); // mud
 *   pool.surfaceY = 0.9;    // animate per frame
 *   cast.update(dt, t, physics, 'setA');  physics.update(dt);
 */
const _p3 = new THREE.Vector3(), _d3 = new THREE.Vector3();
const xz = (a) => (Array.isArray(a) ? a : [a.x, a.z]);
export class WorldPhysics {
  constructor({ groundY = 0 } = {}) { this.groundY = groundY; this.solids = []; this.liquids = []; this.rings = []; this.ringGroup = null; this._ringCursor = 0; }

  _shape(o) {
    const s = { set: o.set ?? null, name: o.name, type: o.type ?? (o.r != null || o.radius != null ? 'cylinder' : 'box'),
      topY: o.topY ?? 1e6, bottomY: o.bottomY ?? -1e6, dynamicObj: o.dynamicObj ?? null, cameraOnly: !!o.cameraOnly, rotY: o.rotY ?? 0 };
    if (o.type === 'plane') { s.type = 'plane'; return s; }
    if (s.type === 'cylinder') { s.cx = o.cx ?? o.x ?? 0; s.cz = o.cz ?? o.z ?? 0; s.r = o.r ?? o.radius; }
    else if (o.min && o.max) { const [x0, z0] = xz(o.min), [x1, z1] = xz(o.max); s.cx = (x0 + x1) / 2; s.cz = (z0 + z1) / 2; s.hx = Math.abs(x1 - x0) / 2; s.hz = Math.abs(z1 - z0) / 2; }
    else { s.cx = o.cx ?? o.x ?? 0; s.cz = o.cz ?? o.z ?? 0; s.hx = o.hx ?? (o.w ?? 1) / 2; s.hz = o.hz ?? (o.d ?? 1) / 2; }
    return s;
  }
  addSolid(o) { const s = this._shape(o); this.solids.push(s); return s; }
  addLiquid(o) {
    const L = this._shape(o);
    Object.assign(L, { surfaceY: o.surfaceY ?? 0, floorY: o.floorY ?? this.groundY, viscosity: o.viscosity ?? 1, ringColor: o.ringColor ?? 0xffffff });
    this.liquids.push(L); return L;
  }
  /** Box collider from an object's bounds. dynamic:true keeps it attached to the object as it moves/turns. */
  addSolidFromObject(obj, { set = null, pad = 0, topY, bottomY, dynamic = false, cameraOnly = false } = {}) {
    obj.updateWorldMatrix(true, true);
    if (!dynamic) {
      const b = new THREE.Box3().setFromObject(obj);
      return this.addSolid({ set, type: 'box', min: [b.min.x - pad, b.min.z - pad], max: [b.max.x + pad, b.max.z + pad], topY: topY ?? b.max.y, bottomY: bottomY ?? b.min.y, cameraOnly });
    }
    const inv = new THREE.Matrix4().copy(obj.matrixWorld).invert(), b = new THREE.Box3(), tb = new THREE.Box3(), mtx = new THREE.Matrix4();
    obj.traverse((m) => { if (m.isMesh && m.geometry) { m.geometry.boundingBox || m.geometry.computeBoundingBox(); tb.copy(m.geometry.boundingBox).applyMatrix4(mtx.multiplyMatrices(inv, m.matrixWorld)); b.union(tb); } });
    return this.addSolid({ set, type: 'box', dynamicObj: obj, cx: (b.min.x + b.max.x) / 2, cz: (b.min.z + b.max.z) / 2, hx: (b.max.x - b.min.x) / 2 + pad, hz: (b.max.z - b.min.z) / 2 + pad, topY: topY ?? b.max.y, bottomY: bottomY ?? b.min.y, cameraOnly });
  }
  remove(item) { this.solids = this.solids.filter((s) => s !== item); this.liquids = this.liquids.filter((s) => s !== item); }
  clearSet(set) { this.solids = this.solids.filter((s) => s.set !== set); this.liquids = this.liquids.filter((s) => s.set !== set); }
  _on(s, set) {
    if (!(s.set == null || set == null || s.set === set)) return false;
    return !s.dynamicObj || isShown(s.dynamicObj);
  }
  /* world frame of a shape (dynamic shapes follow their object) */
  _F(s) {
    if (!s.dynamicObj) return { cx: s.cx, cz: s.cz, rot: s.rotY, top: s.topY, bottom: s.bottomY };
    const o = s.dynamicObj; o.updateWorldMatrix(true, false);
    o.getWorldPosition(_p3); o.getWorldDirection(_d3);
    const rot = Math.atan2(_d3.x, _d3.z) + s.rotY, c = Math.cos(rot), sn = Math.sin(rot);
    return { cx: _p3.x + s.cx * c + s.cz * sn, cz: _p3.z - s.cx * sn + s.cz * c, rot, top: _p3.y + s.topY, bottom: _p3.y + s.bottomY };
  }
  _inside(s, F, x, z, margin = 0) {
    if (s.type === 'plane') return true;
    if (s.type === 'cylinder') return Math.hypot(x - F.cx, z - F.cz) <= s.r - margin;
    const dx = x - F.cx, dz = z - F.cz, c = Math.cos(F.rot), sn = Math.sin(F.rot);
    const lx = dx * c - dz * sn, lz = dx * sn + dz * c;
    return Math.abs(lx) <= s.hx - margin && Math.abs(lz) <= s.hz - margin;
  }
  /* push point (x,z) out of a shape by rad → {x,z,pen} or null */
  _push(s, F, x, z, rad) {
    if (s.type === 'plane') return null;
    if (s.type === 'cylinder') {
      const dx = x - F.cx, dz = z - F.cz, d = Math.hypot(dx, dz), R = s.r + rad;
      if (d >= R) return null;
      const nx = d > 1e-6 ? dx / d : 1, nz = d > 1e-6 ? dz / d : 0;
      return { x: F.cx + nx * R, z: F.cz + nz * R, pen: R - d };
    }
    const c = Math.cos(F.rot), sn = Math.sin(F.rot), dx = x - F.cx, dz = z - F.cz;
    let lx = dx * c - dz * sn, lz = dx * sn + dz * c;
    const qx = clamp(lx, -s.hx, s.hx), qz = clamp(lz, -s.hz, s.hz), ex = lx - qx, ez = lz - qz, d = Math.hypot(ex, ez);
    if (d >= rad) return null;
    let pen;
    if (d > 1e-6) { pen = rad - d; lx += (ex / d) * pen; lz += (ez / d) * pen; }
    else {
      const px = s.hx - Math.abs(lx) + rad, pz = s.hz - Math.abs(lz) + rad;
      if (px < pz) { pen = px; lx += Math.sign(lx || 1) * px; } else { pen = pz; lz += Math.sign(lz || 1) * pz; }
    }
    return { x: F.cx + lx * c + lz * sn, z: F.cz - lx * sn + lz * c, pen };
  }
  /** Broadphase for cloth / props: active solids near (x,z) that overlap y-0.5 … y+2.2 → [{ s, F }] */
  nearSolids(x, z, y, range = 1.5, activeSet = null) {
    const out = [];
    for (const s of this.solids) {
      if (s.type === 'plane' || s.cameraOnly || !this._on(s, activeSet)) continue;
      const F = this._F(s);
      if (F.bottom > y + 2.2 || F.top < y - 0.5) continue;
      const ext = s.type === 'cylinder' ? s.r : Math.hypot(s.hx, s.hz);
      if (Math.hypot(x - F.cx, z - F.cz) - ext > range) continue;
      out.push({ s, F });
    }
    return out;
  }
  liquidAt(x, z, activeSet) {
    let best = null;
    for (const L of this.liquids) {
      if (!this._on(L, activeSet)) continue;
      if (this._inside(L, this._F(L), x, z) && (!best || L.surfaceY > best.surfaceY)) best = L;
    }
    return best;
  }
  /** Highest solid top under (x,z) that is at most 0.4 above y. Liquids are NEVER support; inside a liquid the base is its floorY. */
  supportY(x, z, y, activeSet, liquid = this.liquidAt(x, z, activeSet)) {
    let best = liquid ? liquid.floorY : this.groundY;
    for (const s of this.solids) {
      if (s.cameraOnly || !this._on(s, activeSet)) continue;
      const F = this._F(s);
      if (F.top <= y + 0.4 && F.top > best && this._inside(s, F, x, z, 0.02)) best = F.top;
    }
    return best;
  }
  /** Character body: pushes (x,z) out of every solid taller than a step (topY > y+0.25) that overlaps the body height. */
  resolveBody(x, z, y, radius = 0.3, activeSet = null, bodyH = 1.9) {
    for (let it = 0; it < 3; it++) {
      let moved = false;
      for (const s of this.solids) {
        if (s.cameraOnly || !this._on(s, activeSet)) continue;
        const F = this._F(s);
        if (!(F.top > y + 0.25 && F.bottom < y + bodyH)) continue;
        const p = this._push(s, F, x, z, radius);
        if (p) { x = p.x; z = p.z; moved = true; }
      }
      if (!moved) break;
    }
    const liquid = this.liquidAt(x, z, activeSet);
    const supportY = this.supportY(x, z, y, activeSet, liquid);
    return { x, z, supportY, liquid, depth: liquid ? Math.max(0, liquid.surfaceY - supportY) : 0 };
  }
  /** Camera sphere: pushed sideways out of solids, or up over a top when that is the shorter way. Mutates p. */
  pushSphere(p, rad, activeSet) {
    for (const s of this.solids) {
      if (s.type === 'plane' || !this._on(s, activeSet)) continue;
      const F = this._F(s);
      if (p.y + rad <= F.bottom || p.y - rad >= F.top) continue;
      const h = this._push(s, F, p.x, p.z, rad);
      if (!h) continue;
      const up = F.top + rad - p.y;
      if (p.y > F.top - rad * 0.5 && up < h.pen) p.y += up;
      else { p.x = h.x; p.z = h.z; }
    }
    return p;
  }
  /** Segment a→b vs active solids → smallest hit fraction (1 = clear). Solids containing `skip` (the look target) are ignored. */
  segmentHit(a, b, activeSet, skip = null, pad = 0) {
    let best = 1;
    const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
    for (const s of this.solids) {
      if (s.type === 'plane' || !this._on(s, activeSet)) continue;
      const F = this._F(s);
      if (skip && skip.y >= F.bottom && skip.y <= F.top && this._inside(s, F, skip.x, skip.z, -pad)) continue;
      let t0 = 0, t1 = best;
      const slab = (o, d, lo, hi) => {
        if (Math.abs(d) < 1e-9) return o >= lo && o <= hi;
        let u0 = (lo - o) / d, u1 = (hi - o) / d; if (u0 > u1) [u0, u1] = [u1, u0];
        t0 = Math.max(t0, u0); t1 = Math.min(t1, u1); return t0 <= t1;
      };
      if (!slab(a.y, dy, F.bottom - pad, F.top + pad)) continue;
      if (s.type === 'cylinder') {
        const ox = a.x - F.cx, oz = a.z - F.cz, R = s.r + pad, A = dx * dx + dz * dz, B = 2 * (ox * dx + oz * dz), C = ox * ox + oz * oz - R * R;
        if (A < 1e-12) { if (C > 0) continue; }
        else { const disc = B * B - 4 * A * C; if (disc < 0) continue; const sq = Math.sqrt(disc); t0 = Math.max(t0, (-B - sq) / (2 * A)); t1 = Math.min(t1, (-B + sq) / (2 * A)); if (t0 > t1) continue; }
      } else {
        const c = Math.cos(F.rot), sn = Math.sin(F.rot), ax = a.x - F.cx, az = a.z - F.cz;
        const lax = ax * c - az * sn, laz = ax * sn + az * c, ldx = dx * c - dz * sn, ldz = dx * sn + dz * c;
        if (!slab(lax, ldx, -s.hx - pad, s.hx + pad) || !slab(laz, ldz, -s.hz - pad, s.hz + pad)) continue;
      }
      if (t0 < best) best = Math.max(0, t0);
    }
    return best;
  }
  /* ── surface rings ── */
  attach(scene, max = 48) {
    this.ringGroup = new THREE.Group(); this.ringGroup.name = 'liquidRings'; scene.add(this.ringGroup);
    const geo = new THREE.RingGeometry(0.82, 1, 40);
    for (let i = 0; i < max; i++) {
      const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide }));
      m.rotation.x = -Math.PI / 2; m.visible = false; m.renderOrder = 3; this.ringGroup.add(m);
      this.rings.push({ m, age: 0, life: 1.3, size: 0.5 });
    }
    return this;
  }
  emitRing(x, y, z, color = 0xffffff, size = 0.5, puffsFallback = null) {
    if (!this.rings.length) { puffsFallback && puffsFallback.emit({ x, y, z }, { vel: { x: 0, y: 0.05, z: 0 }, spread: 0.3, life: 0.8, size0: 0.1, size1: size, color, opacity: 0.3, drag: 3 }); return; }
    const r = this.rings[this._ringCursor]; this._ringCursor = (this._ringCursor + 1) % this.rings.length;
    r.m.position.set(x, y, z); r.m.material.color.set(color); r.age = 0; r.size = size; r.m.visible = true;
  }
  clearRings() { for (const r of this.rings) r.m.visible = false; }
  update(dt) {
    for (const r of this.rings) {
      if (!r.m.visible) continue;
      r.age += dt; const k = r.age / r.life;
      if (k >= 1) { r.m.visible = false; continue; }
      r.m.scale.setScalar(r.size * (0.25 + 0.95 * (1 - (1 - k) * (1 - k))));
      r.m.material.opacity = 0.42 * (1 - k);
    }
  }
}

/* ═══════════════════════ 10. CAMERA NO-CLIP GUARD ═══════════════════════
 * Run every frame AFTER your camera interpolation + shake:
 *   resolveCamera(camera, desiredPos, lookTarget, { physics, cast, wave, hazards, activeSet, indoorCeilingY });
 * lookTarget: PearFolk (its head) · Object3D · Vector3 · {x,y,z}. Anything else → camera keeps its orientation.
 * wave (legacy) and each hazards[] entry, two kinds:
 *   'front'  (default) — a moving front: Object3D (front = world position, travel = world +Z,
 *            crest = userData.crestY or bounds top) or { visible, front: Vector3, dir: Vector3, crestY }.
 *            Camera stays ≥ clearance ahead of the front, or rises over the crest.
 *   'volume' — Object3D with userData.hazard = 'volume' (or { box: Box3 }): camera stays outside its
 *            bounds grown by clearance (avalanche mass, closing wall, falling debris…).
 *   clearance: entry.clearance ?? userData.clearance ?? waveLead (3.5 m).
 */
const _cp = new THREE.Vector3(), _ct = new THREE.Vector3(), _cf = new THREE.Vector3(), _cd = new THREE.Vector3(), _cb = new THREE.Box3();
function readWave(w, defLead) {
  if (!w) return null;
  if (w.isObject3D) {
    if (!isShown(w)) return null;
    const lead = w.userData.clearance ?? defLead;
    if (w.userData.hazard === 'volume') return { volume: _cb.setFromObject(w), lead };
    w.getWorldPosition(_cf); w.getWorldDirection(_cd); _cd.y = 0;
    if (_cd.lengthSq() < 1e-8) _cd.set(0, 0, 1); _cd.normalize();
    const crest = w.userData.crestY ?? _cb.setFromObject(w).max.y;
    return { front: _cf, dir: _cd, crestY: crest, lead };
  }
  if (w.visible === false) return null;
  const lead = w.clearance ?? defLead;
  if (w.box && w.box.isBox3) return { volume: _cb.copy(w.box), lead };
  if (!w.front || !w.dir) return null;
  _cd.set(w.dir.x, 0, w.dir.z); if (_cd.lengthSq() < 1e-8) _cd.set(0, 0, 1); _cd.normalize();
  return { front: w.front, dir: _cd, crestY: w.crestY ?? 3, lead };
}
function applyHazard(p, H, camRadius) {
  if (!H) return;
  if (H.volume) {
    const b = H.volume; if (b.isEmpty()) return;
    const g = H.lead + camRadius;
    if (p.x < b.min.x - g || p.x > b.max.x + g || p.y < b.min.y - g || p.y > b.max.y + g || p.z < b.min.z - g || p.z > b.max.z + g) return;
    const opts = [[b.max.y + g - p.y, 1, 1], [p.x - (b.min.x - g), 0, -1], [b.max.x + g - p.x, 0, 1], [p.z - (b.min.z - g), 2, -1], [b.max.z + g - p.z, 2, 1]];
    opts.sort((a, c) => a[0] - c[0]);
    const [d, ax, sgn] = opts[0];
    if (ax === 0) p.x += sgn * d; else if (ax === 1) p.y += d; else p.z += sgn * d;
    return;
  }
  const ahead = (p.x - H.front.x) * H.dir.x + (p.z - H.front.z) * H.dir.z;
  if (ahead < H.lead && p.y < H.crestY + camRadius) {
    const fwd = H.lead - ahead, up = H.crestY + camRadius + 0.3 - p.y;
    if (fwd <= up) { p.x += H.dir.x * fwd; p.z += H.dir.z * fwd; } else p.y += up;
  }
}
function readTarget(lt, out) {
  if (!lt) return null;
  if (lt instanceof PearFolk) return lt.head.getWorldPosition(out);
  if (lt.isVector3) return out.copy(lt);
  if (lt.isObject3D) return lt.getWorldPosition(out);
  if (lt.head && lt.head.isObject3D) return lt.head.getWorldPosition(out);
  if (lt.root && lt.root.isObject3D) return lt.root.getWorldPosition(out);
  if (typeof lt.x === 'number' && typeof lt.z === 'number') return out.set(lt.x, lt.y ?? 0, lt.z);
  return null;
}
export function resolveCamera(camera, desiredPos, lookTarget, {
  physics = null, cast = null, wave = null, hazards = [], activeSet = null, indoorCeilingY = null,
  camRadius = 0.65, humanRadius = 0.55, humanHeight = 1.95, nearMargin = 0.15, losClearance = 0.5, waveLead = 3.5,
} = {}) {
  const p = _cp.copy(desiredPos);
  const T = readTarget(lookTarget, _ct);
  /* 1 · line-of-sight spring arm (target → desired) */
  if (physics && T) {
    const hit = physics.segmentHit(T, p, activeSet, T, camRadius * 0.5);
    if (hit < 1) {
      const len = p.distanceTo(T), d = Math.max(0.35, hit * len - losClearance);
      p.sub(T).multiplyScalar(d / Math.max(len, 1e-6)).add(T);
    }
  }
  /* 2 · moving hazards: stay ahead of fronts / over crests, outside volumes (wave = legacy single hazard) */
  applyHazard(p, readWave(wave, waveLead), camRadius);
  if (hazards) for (const hz of hazards) applyHazard(p, readWave(hz, waveLead), camRadius);
  /* 3 · push out of solids (camera sphere) and humans (cylinders) */
  for (let it = 0; it < 3; it++) {
    if (physics) physics.pushSphere(p, camRadius, activeSet);
    if (cast) for (const f of cast.list) {
      if (!isShown(f.root)) continue;
      f.root.getWorldPosition(_cf);
      const H = humanHeight * f.root.scale.x;
      if (p.y < _cf.y - nearMargin || p.y > _cf.y + H + nearMargin) continue;
      const dx = p.x - _cf.x, dz = p.z - _cf.z, d = Math.hypot(dx, dz), R = humanRadius + nearMargin;
      if (d >= R) continue;
      const up = _cf.y + H + nearMargin - p.y;
      if (p.y > _cf.y + H - 0.25 && up < R - d) p.y += up;
      else if (d > 1e-6) { p.x = _cf.x + (dx / d) * R; p.z = _cf.z + (dz / d) * R; }
      else { p.x = _cf.x + R; }
    }
  }
  /* 4 · floor (and liquid surface) + indoor ceiling */
  let floor = (physics ? physics.supportY(p.x, p.z, p.y, activeSet) : 0) + 0.45;
  const L = physics && physics.liquidAt(p.x, p.z, activeSet);
  if (L) floor = Math.max(floor, L.surfaceY + 0.3);
  if (p.y < floor) p.y = floor;
  if (indoorCeilingY != null && p.y > indoorCeilingY - 0.1) p.y = indoorCeilingY - 0.1;
  camera.position.copy(p);
  if (T && T.distanceToSquared(p) > 1e-8) camera.lookAt(T);
  return camera.position;
}

/* ═══════════════════════ 11. CAST ═══════════════════════ */
export class Cast {
  constructor(puffs = null) { this.list = []; this.puffs = puffs; }
  add(f) { if (!f.puffs) f.puffs = this.puffs; this.list.push(f); return f; }
  remove(f) { this.list = this.list.filter((x) => x !== f); }
  update(dt, t, physics = null, activeSet = null) { for (const f of this.list) if (isShown(f.root)) f.update(dt, t, physics, activeSet); }
}
