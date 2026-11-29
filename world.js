/**
 * world.js — reusable, story-agnostic world factory (sets · lighting · moods · traffic AI)
 * Pairs with engine.js (PearFolk, WorldPhysics, PuffSystem) and director.js.
 * three r160+ · camera.far ≥ 1000 (sky dome r = 900)
 *
 *   const world = createWorld(scene, { renderer, puffs, physics, seed: 7 });
 *   const street = buildStreetSet(world, { name: 'streetSet', shopNames: [...], hasElTrain: true, gapSlot: { x0: -76, x1: -28 } });
 *   const harbor = buildHarborSet(world, { name: 'harborSet', factorySigns: ['MILL', 'WORKS'] });
 *   const room   = buildDeskRoomSet(world, { name: 'deskRoomSet', documentTitle: 'REPORT', stampText: 'APPROVED' });
 *   const gag    = buildGagStage(world, { name: 'gagStage' });
 *   world.showSet('streetSet'); world.setMoodLighting('bright_morning');
 *   // director.js calls: world.showSet · world.setMoodLighting · world.updateWorld(dt, t, cast) · world.getCeilingY(set)
 *
 * Determinism: no Math.random. Every set has its own seeded mulberry32 stream. On a prime frame (dt === 0,
 * director.js shot entry) traffic is re-placed analytically for time t and ambient folk return to their spawns,
 * so 6 shards render identical frames.
 * Layout (street/harbor): +z = camera side, ground y = 0, road y = 0, sidewalks are 0.15 m step-up solids.
 */
import * as THREE from 'three';
import { PearFolk, WorldPhysics, RIG, mulberry32, makeContactShadow, makeGlowSprite, isShown, clamp, lerp, damp, smoothstep } from './engine.js';

/* ═══════════════════════ MOODS (all bright — never muddy) ═══════════════════════ */
export const MOODS = Object.freeze({
  bright_morning: { exposure: 1.22, skyTop: '#5EC2FF', skyBot: '#DFF5FF', fog: '#D2EFFF', fogD: 0.0062, hemiSky: '#BDE6FF', hemiGround: '#FFE6C2', hemiI: 1.75,
    sun: '#FFE3A6', sunI: 3.2, sunDir: [0.55, 0.78, 0.5], fill: '#8EC8FF', fillI: 0.75, lampI: 1.0, cloud: '#FFFFFF' },
  tense: { exposure: 1.18, skyTop: '#3FA6F2', skyBot: '#CDEAFF', fog: '#C3E4F8', fogD: 0.0068, hemiSky: '#B0D8FF', hemiGround: '#F7DDBF', hemiI: 1.5,
    sun: '#FFF2D9', sunI: 3.6, sunDir: [-0.7, 0.5, 0.5], fill: '#7DB4FF', fillI: 0.6, lampI: 1.1, cloud: '#F4F8FF' },
  disaster: { exposure: 1.16, skyTop: '#3E5F8A', skyBot: '#A9C3DC', fog: '#A3BCD3', fogD: 0.0085, hemiSky: '#B6CDE8', hemiGround: '#DAD4CC', hemiI: 1.9,
    sun: '#DCE8FF', sunI: 2.5, sunDir: [-0.35, 0.85, 0.45], fill: '#A9C6EC', fillI: 0.85, lampI: 1.3, cloud: '#C3D0E0' },
  indoor_warm: { exposure: 1.2, skyTop: '#FFD9A0', skyBot: '#FFF1DC', fog: '#F6E4CA', fogD: 0.004, hemiSky: '#FFF0D6', hemiGround: '#E8B98A', hemiI: 1.55,
    sun: '#FFE0B0', sunI: 0.5, sunDir: [0.3, 0.9, 0.5], fill: '#FFD9A8', fillI: 0.35, lampI: 1.2, cloud: '#FFFFFF' },
  sunny_finale: { exposure: 1.25, skyTop: '#4FB8FF', skyBot: '#FFE9B8', fog: '#FFE9C8', fogD: 0.0055, hemiSky: '#CDEBFF', hemiGround: '#FFDDB0', hemiI: 1.8,
    sun: '#FFC970', sunI: 3.4, sunDir: [0.75, 0.5, 0.45], fill: '#8FC6FF', fillI: 0.65, lampI: 0.9, cloud: '#FFF6E6' },
});

/* ═══════════════════════ DEFAULT PALETTE (override per set via cfg.palette) ═══════════════════════ */
export const DEFAULT_PALETTE = Object.freeze({
  bricks: ['#E2704F', '#F08A5D', '#D9603B', '#EE8B6A', '#E07A5F', '#FF9B71', '#CF5C42', '#F4A261'],
  trims: ['#FFF4D6', '#FFE08A', '#A8E6CF', '#FFFFFF', '#BDE8FF'],
  doors: ['#2E7D5B', '#1F5F8B', '#8C2F39', '#7A4E2D', '#3D4B66'],
  awnings: [['#FF5D5D', '#FFFFFF'], ['#2EC4B6', '#FFFFFF'], ['#FFD166', '#EF476F'], ['#4D96FF', '#FFFFFF'], ['#8AC926', '#FFFFFF'], ['#FF924C', '#FFF3B0']],
  signBg: ['#1F6F8B', '#2D6A4F', '#7B2CBF', '#B5179E', '#264653', '#9D0208', '#3A86FF'],
  skyline: ['#9CB6D8', '#A9C1DE', '#93ADD0', '#B3C8E2'],
});
const DEFAULT_SHOPS = ['BAKERY', 'HARDWARE', 'TAILOR', 'GROCER', 'PHARMACY', 'BARBER', 'DRY GOODS', 'SHOES', 'HATTER', 'CAFÉ', 'PRINTER', 'BOOKS'];
const DEFAULT_HANG = ['HATS', 'TEA', 'BREAD', 'KEYS', 'SHOES', 'CLOCKS'];

/* human scale (from the canonical rig) */
export const SCALE = Object.freeze({ human: RIG.height, door: 2.55, seat: 0.48, table: 0.8, curb: 0.15, ceiling: 7.7 });

/* ═══════════════════════ HELPERS ═══════════════════════ */
const pick = (rnd, a) => a[Math.floor(rnd() * a.length)];
const wrap = (v, a, b) => { const L = b - a; return ((((v - a) % L) + L) % L) + a; };
const wrapDelta = (d, L) => d - L * Math.round(d / L);
const V3 = (x, y, z = 0) => new THREE.Vector3(x, y, z);
const strHash = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };
const _v = new THREE.Vector3(), _p = new THREE.Vector3(), _s = new THREE.Vector3(), _q = new THREE.Quaternion(), _m4 = new THREE.Matrix4();

/** THE placement helper: never chain S.add(...).position.set(...) (add returns the parent!). */
const put = (p, o, x, y, z) => { o.position.set(x, y, z); p.add(o); return o; };

const _mc = new Map();
function std(color, rough = 0.82, extra) {
  if (!extra) {
    const k = color + '|' + rough;
    if (!_mc.has(k)) _mc.set(k, new THREE.MeshStandardMaterial({ color: new THREE.Color(color), roughness: rough, metalness: 0 }));
    return _mc.get(k);
  }
  return new THREE.MeshStandardMaterial({ color: new THREE.Color(color), roughness: rough, metalness: 0, ...extra });
}
const glowMat = (color, intensity = 1.8) => new THREE.MeshStandardMaterial({ color: new THREE.Color(color), emissive: new THREE.Color(color), emissiveIntensity: intensity, roughness: 0.4, metalness: 0 });
function place(parent, mesh, x = 0, y = 0, z = 0, cast = true, recv = true) { mesh.castShadow = cast; mesh.receiveShadow = recv; return put(parent, mesh, x, y, z); }
const box = (p, w, h, d, m, x, y, z, cast = true, recv = true) => place(p, new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m), x, y, z, cast, recv);
const cyl = (p, rt, rb, h, m, x, y, z, seg = 16, cast = true) => place(p, new THREE.Mesh(new THREE.CylinderGeometry(rt, rb, h, seg), m), x, y, z, cast, true);
const sph = (p, r, m, x, y, z, seg = 16, cast = true) => place(p, new THREE.Mesh(new THREE.SphereGeometry(r, seg, Math.max(8, (seg * 0.75) | 0)), m), x, y, z, cast, true);
function tube(parent, a, b, r, m, seg = 8) {
  const d = new THREE.Vector3().subVectors(b, a), len = d.length();
  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, seg), m);
  mesh.position.copy(a).addScaledVector(d, 0.5);
  mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.normalize());
  mesh.castShadow = true; parent.add(mesh); return mesh;
}
function contact(parent, r, op, sx = 1, sz = 1, x = 0, z = 0) { const s = makeContactShadow(r, op); s.scale.set(sx, sz, 1); s.position.x = x; s.position.z = z; parent.add(s); return s; }
function rr(g, x, y, w, h, r) { g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); }
function canvasTex(w, h, draw, rep) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  draw(c.getContext('2d'), w, h);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8;
  if (rep) { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(rep[0], rep[1]); }
  return t;
}
function texRep(base, rx, ry) { const t = base.clone(); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(rx, ry); t.needsUpdate = true; return t; }
function scaledBoxGeo(w, h, d, tile = 2) {
  const g = new THREE.BoxGeometry(w, h, d), uv = g.attributes.uv, dims = [[d, h], [d, h], [w, d], [w, d], [w, h], [w, h]];
  for (let f = 0; f < 6; f++) for (let i = 0; i < 4; i++) { const k = f * 4 + i; uv.setXY(k, (uv.getX(k) * dims[f][0]) / tile, (uv.getY(k) * dims[f][1]) / tile); }
  uv.needsUpdate = true; return g;
}

/* ═══════════════════════ TEXTURES (seeded) ═══════════════════════ */
const TEX = {};
const texBrick = () => (TEX.brick ??= canvasTex(256, 256, (g, w, h) => {
  const r = mulberry32(3); g.fillStyle = '#D8CFC6'; g.fillRect(0, 0, w, h);
  for (let y = 0; y < 8; y++) for (let x = -1; x < 5; x++) { const v = 235 + Math.floor(r() * 20); g.fillStyle = `rgb(${v},${v},${v})`; g.fillRect(x * 64 + (y % 2) * 32 + 2, y * 32 + 2, 60, 28); }
}, [1, 1]));
const texCobble = () => (TEX.cobble ??= canvasTex(256, 256, (g, w, h) => {
  const r = mulberry32(5); g.fillStyle = '#A3948A'; g.fillRect(0, 0, w, h);
  for (let y = 0; y < 8; y++) for (let x = -1; x < 9; x++) { g.fillStyle = pick(r, ['#D2C3B0', '#C7B6A2', '#DACCB9', '#BFAE9A', '#CDBFAE']); rr(g, x * 32 + (y % 2) * 16 + 2, y * 32 + 2, 28, 28, 8); g.fill(); }
}));
const texSidewalk = () => (TEX.walk ??= canvasTex(256, 256, (g, w, h) => {
  g.fillStyle = '#F3E6CC'; g.fillRect(0, 0, w, h); g.strokeStyle = '#DCC9A8'; g.lineWidth = 4;
  for (let i = 0; i <= 4; i++) { g.beginPath(); g.moveTo(i * 64, 0); g.lineTo(i * 64, h); g.stroke(); g.beginPath(); g.moveTo(0, i * 64); g.lineTo(w, i * 64); g.stroke(); }
}));
const texPlank = () => (TEX.plank ??= canvasTex(256, 256, (g, w, h) => {
  const r = mulberry32(8);
  for (let i = 0; i < 8; i++) { g.fillStyle = pick(r, ['#E0A868', '#D69A5A', '#E8B678', '#D2925A']); g.fillRect(0, i * 32, w, 32); }
  g.fillStyle = '#9C6436'; for (let i = 0; i < 8; i++) { g.fillRect(0, i * 32, w, 3); g.fillRect(((r() * 4) | 0) * 64, i * 32, 3, 32); }
}));
const stripeTex = (a, b) => (TEX['aw' + a + b] ??= canvasTex(128, 64, (g, w, h) => { g.fillStyle = a; g.fillRect(0, 0, w / 2, h); g.fillStyle = b; g.fillRect(w / 2, 0, w / 2, h); }, [1, 1]));
function signMat(text, bg, fg = '#FFE8A3', aspect = 6) {
  const W2 = Math.min(1024, Math.round(96 * aspect));
  return new THREE.MeshStandardMaterial({ roughness: 0.6, map: canvasTex(W2, 96, (g, w, h) => {
    g.fillStyle = bg; g.fillRect(0, 0, w, h); g.strokeStyle = fg; g.lineWidth = 6; g.strokeRect(8, 8, w - 16, h - 16);
    g.fillStyle = fg; g.font = 'bold 54px Georgia, serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(text, w / 2, h / 2 + 3, w - 40);
  }) });
}
function brickMat(color) {
  const k = 'brick' + color;
  if (!_mc.has(k)) _mc.set(k, new THREE.MeshStandardMaterial({ color: new THREE.Color(color), map: texBrick(), roughness: 0.9 }));
  return _mc.get(k);
}

/* instanced batches (windows / trims). Matrices are composed in the PARENT's space → parent groups must be
   positioned + updateMatrix()'d BEFORE adding instances (else windows float at the origin). */
class Batch {
  constructor(geo, mat, cast = false) { this.geo = geo; this.mat = mat; this.cast = cast; this.m = []; this.c = []; }
  add(matrix, color) { this.m.push(matrix.clone()); this.c.push(new THREE.Color(color ?? '#FFFFFF')); }
  build(parent) {
    if (!this.m.length) return null;
    const im = new THREE.InstancedMesh(this.geo, this.mat, this.m.length);
    this.m.forEach((mm, i) => { im.setMatrixAt(i, mm); im.setColorAt(i, this.c[i]); });
    im.instanceMatrix.needsUpdate = true; im.instanceColor.needsUpdate = true;
    im.castShadow = this.cast; im.receiveShadow = true; im.frustumCulled = false;
    parent.add(im); return im;
  }
}
function makeBatches() {
  const unit = new THREE.BoxGeometry(1, 1, 1);
  return {
    trim: new Batch(unit, std('#FFFFFF', 0.7, {})),
    glass: new Batch(unit, std('#8EC3E8', 0.25, { metalness: 0.1 })),
    lit: new Batch(unit, new THREE.MeshStandardMaterial({ color: '#FFE2A8', emissive: new THREE.Color('#FFC66B'), emissiveIntensity: 1.3, roughness: 0.4 })),
    wood: new Batch(unit, std('#FFFFFF', 0.7, {})),
  };
}
/** instance into batch b, local to group g (g.matrix must be current) */
function inst(g, b, px, py, pz, sx, sy, sz, color) { _p.set(px, py, pz); _s.set(sx, sy, sz); _m4.compose(_p, _q.identity(), _s).premultiply(g.matrix); b.add(_m4, color); }

/* ═══════════════════════ SKY ═══════════════════════ */
function makeSky() {
  const m = new THREE.Mesh(new THREE.SphereGeometry(900, 32, 16), new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false,
    uniforms: { top: { value: new THREE.Color('#5EC2FF') }, bottom: { value: new THREE.Color('#DFF5FF') }, offset: { value: 30 }, exponent: { value: 0.7 } },
    vertexShader: 'varying vec3 vW; void main(){ vec4 w = modelMatrix * vec4(position,1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }',
    fragmentShader: `uniform vec3 top; uniform vec3 bottom; uniform float offset; uniform float exponent; varying vec3 vW;
      void main(){ float h = normalize(vW + vec3(0.0, offset, 0.0)).y; float k = pow(max(h, 0.0), exponent); gl_FragColor = vec4(mix(bottom, top, k), 1.0);
        #include <colorspace_fragment>
      }`,
  }));
  m.renderOrder = -10; m.frustumCulled = false; m.name = 'skyDome';
  return m;
}
function parseMood(m) {
  return { exposure: m.exposure, skyTop: new THREE.Color(m.skyTop), skyBot: new THREE.Color(m.skyBot), fog: new THREE.Color(m.fog), fogD: m.fogD,
    hemiSky: new THREE.Color(m.hemiSky), hemiGround: new THREE.Color(m.hemiGround), hemiI: m.hemiI, sun: new THREE.Color(m.sun), sunI: m.sunI,
    sunDir: new THREE.Vector3(...m.sunDir).normalize(), fill: new THREE.Color(m.fill), fillI: m.fillI, lampI: m.lampI, cloud: new THREE.Color(m.cloud) };
}
function mixMood(a, b, k) {
  const o = {};
  for (const key in b) { const A = a[key], B = b[key]; o[key] = A && A.isColor ? A.clone().lerp(B, k) : A && A.isVector3 ? A.clone().lerp(B, k).normalize() : lerp(A, B, k); }
  return o;
}
/* ═══════════════════════ BUILDER CONTEXT (per set) ═══════════════════════ */
function builder(world, name, seed) {
  return {
    world, name, rnd: mulberry32((seed ?? world.seed) ^ strHash(name)),
    reg(list, item) { item.set = name; world._lists[list].push(item); return item; },
    solid(o) { return world.physics.addSolid({ set: name, ...o }); },
    liquid(o) { return world.physics.addLiquid({ set: name, ...o }); },
    smoke(obj, rate = 0.45, scale = 1) {
      return this.reg('emitters', { obj, rate, timer: 0, opts: { vel: { x: 0.5, y: 1.1, z: 0.1 }, spread: 0.3, life: 4.5, size0: 0.5 * scale, size1: 2.8 * scale, color: 0xffffff, opacity: 0.75, drag: 0.35, jitter: 0.3 * scale } });
    },
  };
}

/* ═══════════════════════ SHARED PROPS (1.8 m human scale) ═══════════════════════ */
function makeWheel(r, w, spokes, tireMat, hubMat, spokeMat) {
  const g = new THREE.Group();
  const tire = new THREE.Mesh(new THREE.TorusGeometry(r - w * 0.45, w * 0.5, 8, 28), tireMat); tire.castShadow = true; g.add(tire);
  const hub = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.17, r * 0.17, w * 1.3, 12), hubMat); hub.rotation.x = Math.PI / 2; g.add(hub);
  const sg = new THREE.BoxGeometry(Math.max(0.012, r * 0.07), r * 0.86, w * 0.35);
  for (let i = 0; i < spokes; i++) { const p = new THREE.Group(); p.rotation.z = (i / spokes) * Math.PI * 2; g.add(p); put(p, new THREE.Mesh(sg, spokeMat), 0, r * 0.45, 0); }
  return g;
}
/** Crate: size × h. As a seat use h = SCALE.seat (0.48). */
export function makeCrate(size = 0.55, h = size, color = '#D9A05B') {
  const g = new THREE.Group(); g.name = 'crate';
  place(g, new THREE.Mesh(new THREE.BoxGeometry(size, h, size), new THREE.MeshStandardMaterial({ map: texPlank(), color: new THREE.Color(color), roughness: 0.8 })), 0, h / 2, 0);
  const edge = std('#8A5A30', 0.7);
  for (const s of [1, -1]) { box(g, size * 1.02, 0.04, 0.05, edge, 0, h / 2, s * size * 0.5); box(g, 0.05, 0.04, size * 1.02, edge, s * size * 0.5, h / 2, 0); }
  g.userData.seatHeight = h;
  return g;
}
let _barrelGeo = null;
/** Barrel 1.1 m tall (waist-high on a 1.8 m human). */
export function makeBarrel(color = '#C98A4B') {
  _barrelGeo ??= new THREE.LatheGeometry([[0, 0], [0.38, 0], [0.43, 0.27], [0.45, 0.55], [0.43, 0.83], [0.38, 1.1], [0, 1.1]].map(([x, y]) => new THREE.Vector2(x, y)), 20);
  const g = new THREE.Group(); g.name = 'barrel';
  place(g, new THREE.Mesh(_barrelGeo, std(color, 0.75)));
  for (const [y, r] of [[0.15, 0.415], [0.95, 0.415], [0.55, 0.455]]) { const t = new THREE.Mesh(new THREE.TorusGeometry(r, 0.022, 6, 24), std('#5B4636', 0.5)); t.rotation.x = Math.PI / 2; place(g, t, 0, y, 0, false); }
  return g;
}
/** Chair: seat top at SCALE.seat (0.48), back to 1.0 m. Faces +z. */
export function makeChair(color = '#8A5A30') {
  const g = new THREE.Group(); g.name = 'chair'; const m = std(color, 0.7), S = SCALE.seat;
  box(g, 0.48, 0.05, 0.46, m, 0, S - 0.025, 0);
  for (const [x, z] of [[-0.21, -0.2], [0.21, -0.2], [-0.21, 0.2], [0.21, 0.2]]) box(g, 0.045, S - 0.05, 0.045, m, x, (S - 0.05) / 2, z);
  for (const x of [-0.21, 0.21]) box(g, 0.045, 0.55, 0.045, m, x, S + 0.27, -0.2);
  box(g, 0.48, 0.16, 0.035, m, 0, S + 0.44, -0.2);
  g.userData.seatHeight = S;
  return g;
}
/** Table: top at SCALE.table (0.80). */
export function makeTable(w = 1.4, d = 0.8, color = '#B07A48') {
  const g = new THREE.Group(); g.name = 'table'; const m = std(color, 0.7), H = SCALE.table;
  box(g, w, 0.06, d, m, 0, H - 0.03, 0);
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) box(g, 0.06, H - 0.06, 0.06, m, sx * (w / 2 - 0.07), (H - 0.06) / 2, sz * (d / 2 - 0.07));
  g.userData.topY = H;
  return g;
}
/** Street lamp: lantern centre at 4.4 m (2.4 × human). */
function makeStreetLamp(B) {
  const g = new THREE.Group(); g.name = 'streetLamp'; const iron = std('#2F5D50', 0.5);
  cyl(g, 0.22, 0.28, 0.3, iron, 0, 0.15, 0, 12); cyl(g, 0.07, 0.09, 3.85, iron, 0, 2.08, 0, 10); cyl(g, 0.13, 0.1, 0.15, iron, 0, 4.05, 0, 10);
  place(g, new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.16, 0.55, 6), glowMat('#FFD27A', 2.2)), 0, 4.4, 0, false, false);
  place(g, new THREE.Mesh(new THREE.ConeGeometry(0.32, 0.32, 6), iron), 0, 4.83, 0);
  sph(g, 0.06, iron, 0, 5.03, 0, 8);
  const halo = put(g, makeGlowSprite(0xffc56e, 1.7, 0.55), 0, 4.4, 0);
  B.reg('glows', { s: halo, base: 0.55, ph: B.rnd() * 6, lamp: true });
  contact(g, 0.45, 0.28);
  return g;
}
function makeTree(B) {
  const g = new THREE.Group(); g.name = 'tree'; const rnd = B.rnd;
  cyl(g, 0.14, 0.21, 2.9, std('#8B5A2B', 0.85), 0, 1.45, 0, 10);
  const crown = put(g, new THREE.Group(), 0, 2.9, 0);
  for (let i = 0; i < 4; i++) sph(crown, 0.8 + rnd() * 0.45, std(pick(rnd, ['#5CC94F', '#3FB54A', '#7AD957', '#4CC46A']), 0.85), (rnd() - 0.5) * 1.1, 0.5 + rnd() * 0.9, (rnd() - 0.5) * 0.9, 14);
  B.reg('swayers', { obj: crown, axis: 'z', base: 0, amp: 0.025, freq: 0.8 + rnd() * 0.4, ph: rnd() * 6 });
  contact(g, 1.3, 0.3);
  return g;
}
function gableRoof(w, rise, d, m) {
  const s = new THREE.Shape(); s.moveTo(-w / 2, 0); s.lineTo(w / 2, 0); s.lineTo(0, rise); s.lineTo(-w / 2, 0);
  const geo = new THREE.ExtrudeGeometry(s, { depth: d, bevelEnabled: false }); geo.translate(0, 0, -d / 2);
  const mesh = new THREE.Mesh(geo, m); mesh.castShadow = mesh.receiveShadow = true; return mesh;
}
/** Distant skyline. landmarks: [{ type:'tower'|'steeple', x, h? }] — generic, no real buildings. */
function makeSkyline(B, z, x0, x1, palette, landmarks = []) {
  const g = new THREE.Group(); g.name = 'skyline'; const rnd = B.rnd;
  for (let x = x0; x < x1;) { const w = 8 + rnd() * 14, h = 10 + rnd() * 26; box(g, w, h, 8, std(pick(rnd, palette.skyline), 0.95), x + w / 2, h / 2, z - rnd() * 20, false, false); x += w + rnd() * 3; }
  for (const L of landmarks) {
    if (L.type === 'tower') {
      const H = L.h ?? 48, m = std('#C9D6E8', 0.9);
      box(g, 9, H, 9, m, L.x, H / 2, z + 6, false, false); box(g, 10.5, 4, 10.5, m, L.x, H + 2, z + 6, false, false);
      const py = place(g, new THREE.Mesh(new THREE.ConeGeometry(7, 9, 4), m), L.x, H + 8.5, z + 6, false, false); py.rotation.y = Math.PI / 4;
      const clock = place(g, new THREE.Mesh(new THREE.CylinderGeometry(2.2, 2.2, 0.3, 24), std('#FFF6DD', 0.6)), L.x, H - 4, z + 10.6, false, false); clock.rotation.x = Math.PI / 2;
    } else if (L.type === 'steeple') {
      const m = std('#D8C4B4', 0.9), w = std('#F4F1EA', 0.8);
      box(g, 5, 16, 5, m, L.x, 8, z + 4, false, false); box(g, 3.6, 5, 3.6, w, L.x, 18.5, z + 4, false, false);
      cyl(g, 1.5, 1.7, 3, w, L.x, 22.5, z + 4, 8, false);
      place(g, new THREE.Mesh(new THREE.ConeGeometry(1.4, 10, 8), w), L.x, 29, z + 4, false, false);
    }
  }
  return g;
}
function makeGull() {
  const g = new THREE.Group(); g.name = 'gull'; const w = std('#FFFFFF', 0.7), grey = std('#B8C4D0', 0.7);
  sph(g, 0.18, w, 0, 0, 0, 10, false).scale.set(1.8, 0.8, 0.8);
  sph(g, 0.1, w, 0.3, 0.06, 0, 8, false);
  const wings = [];
  for (const s of [1, -1]) { const p = put(g, new THREE.Group(), 0, 0, s * 0.08); put(p, new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.02, 0.7), grey), 0, 0, s * 0.35); wings.push({ p, s }); }
  g.userData.wings = wings; return g;
}
/* ═══════════════════════ VEHICLES (local +x = forward) ═══════════════════════ */
const HORN_MAT = () => new THREE.MeshBasicMaterial({ color: '#FFE14D', transparent: true, opacity: 0, depthWrite: false, toneMapped: false, side: THREE.DoubleSide });
let _hornGeo = null;
function hornArcs(parent, x, y, z, n = 3, R = 0.32) {
  _hornGeo ??= new THREE.TorusGeometry(R, 0.04, 6, 18, Math.PI * 0.62);
  const arcs = [];
  for (let i = 0; i < n; i++) {
    const m = new THREE.Mesh(_hornGeo, HORN_MAT()); m.rotation.z = -Math.PI * 0.31; m.visible = false; m.renderOrder = 4;
    put(parent, m, x, y, z); arcs.push(m);
  }
  return arcs;
}
/**
 * Touring car sized for a 1.8 m driver: wheels r 0.42, floor 0.63, bench seat top floor + 0.50,
 * steering wheel where 'drive' hands land, windshield top 2.05, length 3.9, width 1.6.
 */
export function makeCar(color, seed, puffs = null) {
  const car = new THREE.Group(); car.name = 'car';
  const body = put(car, new THREE.Group(), 0, 0, 0);
  const paint = std(color, 0.4), black = std('#24252C', 0.5), brass = std('#E7B24C', 0.35), leather = std('#7A4030', 0.7);
  const fenderMat = std('#24252C', 0.5, { side: THREE.DoubleSide });
  const FLOOR = 0.63, SEAT = 0.5, DRV_X = -0.25, DRV_Z = -0.36;
  box(body, 3.7, 0.16, 1.3, black, 0, 0.52, 0);                                         // chassis
  for (const z of [0.86, -0.86]) box(body, 1.7, 0.05, 0.3, black, -0.3, 0.44, z);       // running boards
  box(body, 2.3, 0.06, 1.5, std('#5A3A2A', 0.8), -0.6, FLOOR - 0.03, 0);               // floor
  for (const z of [0.77, -0.77]) box(body, 2.2, 0.75, 0.07, paint, -0.7, FLOOR + 0.37, z); // tub sides
  box(body, 0.08, 0.75, 1.6, paint, -1.8, FLOOR + 0.37, 0);                              // tub rear
  box(body, 2.3, 0.05, 1.62, black, -0.7, FLOOR + 0.77, 0);                              // tub rim
  box(body, 0.2, 0.85, 1.6, paint, 0.42, FLOOR + 0.42, 0);                               // cowl / dash
  box(body, 1.15, 0.6, 1.0, paint, 1.1, 0.95, 0);                                        // hood
  box(body, 0.14, 0.78, 1.04, brass, 1.73, 1.0, 0);                                      // radiator shell
  box(body, 0.04, 0.62, 0.84, std('#3A3A44', 0.6), 1.81, 1.0, 0, false);                 // grille
  /* bench seats: top at FLOOR + SEAT (1.13) */
  box(body, 0.55, 0.2, 1.42, leather, DRV_X - 0.03, FLOOR + SEAT - 0.1, 0); box(body, 0.55, SEAT - 0.2, 1.42, black, DRV_X - 0.03, FLOOR + (SEAT - 0.2) / 2, 0);
  box(body, 0.14, 0.72, 1.42, leather, DRV_X - 0.36, FLOOR + SEAT + 0.36, 0);
  box(body, 0.55, 0.2, 1.42, leather, -1.32, FLOOR + SEAT - 0.1, 0); box(body, 0.55, SEAT - 0.2, 1.42, black, -1.32, FLOOR + (SEAT - 0.2) / 2, 0);
  box(body, 0.14, 0.72, 1.42, leather, -1.68, FLOOR + SEAT + 0.36, 0);
  /* windshield */
  for (const z of [0.72, -0.72]) box(body, 0.05, 0.62, 0.05, black, 0.46, 1.75, z);
  place(body, new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.58, 1.4), std('#D8F0FF', 0.1, { transparent: true, opacity: 0.3 })), 0.46, 1.75, 0, false, false);
  box(body, 0.05, 0.05, 1.46, black, 0.46, 2.06, 0);
  const top = place(body, new THREE.Mesh(new THREE.CylinderGeometry(0.19, 0.19, 1.6, 12), black), -1.95, FLOOR + 1.0, 0); top.rotation.x = Math.PI / 2;
  /* steering wheel where 'drive' hands land (≈ driver + 0.52 fwd, 1.50 high) */
  const swC = V3(DRV_X + 0.52, 1.5, DRV_Z);
  const sw = put(body, new THREE.Group(), swC.x, swC.y, swC.z); sw.rotation.z = 0.6;
  const rim = new THREE.Mesh(new THREE.TorusGeometry(0.2, 0.022, 8, 28), black); rim.rotation.y = Math.PI / 2; sw.add(rim);
  for (let i = 0; i < 3; i++) { const sp = new THREE.Mesh(new THREE.BoxGeometry(0.015, 0.2, 0.02), black); sp.rotation.x = (i / 3) * Math.PI * 2; sp.position.set(0, 0, 0); const pv = new THREE.Group(); pv.rotation.x = (i / 3) * Math.PI * 2; pv.add(sp); sp.position.y = 0.1; sw.add(pv); }
  tube(body, V3(swC.x + 0.45 * 0.83, swC.y - 0.45 * 0.56, DRV_Z), swC, 0.025, black);
  /* wheels + fenders */
  const wheels = [], R = 0.42;
  for (const [x, z] of [[1.25, 0.76], [1.25, -0.76], [-1.25, 0.76], [-1.25, -0.76]]) {
    wheels.push(put(car, makeWheel(R, 0.13, 10, black, brass, std('#F3D9A4', 0.6)), x, R, z));
    const f = place(body, new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.5, 0.32, 18, 1, true, -Math.PI / 2, Math.PI), fenderMat), x, R, z); f.rotation.x = -Math.PI / 2;
  }
  /* headlights (flashable) + tail/brake lights */
  const headLens = glowMat('#FFF3C4', 2.4), halos = [];
  for (const z of [0.56, -0.56]) {
    const hl = place(body, new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.11, 0.22, 14), brass), 1.62, 1.28, z); hl.rotation.z = Math.PI / 2;
    const lens = place(body, new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.11, 0.02, 14), headLens), 1.74, 1.28, z, false, false); lens.rotation.z = Math.PI / 2;
    halos.push(put(body, makeGlowSprite(0xffe7a8, 0.9, 0.7), 1.86, 1.28, z));
  }
  const brakeMat = glowMat('#FF3030', 0.35);
  for (const z of [0.6, -0.6]) sph(body, 0.075, brakeMat, -1.86, 1.0, z, 10, false);
  const exhaust = put(body, new THREE.Object3D(), -2.0, 0.45, 0.45);
  contact(car, 1, 0.38, 2.2, 0.95);
  const horn = hornArcs(body, 2.05, 1.05, 0);
  const driver = new PearFolk({ seed, mounted: true, action: 'drive', actionOpts: { seatHeight: SEAT, footZ: 0.42, seatWidth: 0.56, hideShadow: true }, heading: Math.PI / 2, puffs });
  put(body, driver.root, DRV_X, FLOOR, DRV_Z);
  car.userData = { kind: 'car', body, wheels, exhaust, driver, rider: driver, r: R, half: 1.95, halfW: 0.85, halos, headLens, brakeMat, horn };
  return car;
}

/**
 * Bicycle for a 1.8 m rider: wheels r 0.34, saddle top 0.94, crank 0.58 below the pelvis, crank arm 0.14,
 * bars where 'pedal' hands land (1.42 high, 0.7 ahead of the saddle).
 */
export function makeBike(color, seed, puffs = null) {
  const g = new THREE.Group(); g.name = 'bicycle';
  const frame = std(color, 0.45), black = std('#24252C', 0.5), metal = std('#C8CED6', 0.35);
  const R = 0.34, SADDLE_X = -0.2, SADDLE_Y = 0.94, PEL_Y = SADDLE_Y + 0.105, CRANK_Y = -0.58, CRANK_R = 0.14, CRANK_Z = 0.22;
  const bb = V3(SADDLE_X + CRANK_Z, PEL_Y + CRANK_Y), seat = V3(SADDLE_X, 0.86), headTop = V3(0.42, 1.18), headLow = V3(0.45, 1.0);
  const rear = V3(-0.55, R), front = V3(0.55, R);
  tube(g, bb, seat, 0.02, frame); tube(g, seat, headTop, 0.02, frame); tube(g, bb, headLow, 0.022, frame); tube(g, headTop, headLow, 0.024, frame);
  tube(g, seat, V3(SADDLE_X, SADDLE_Y - 0.03), 0.014, metal);
  for (const s of [1, -1]) {
    tube(g, V3(bb.x, bb.y, s * 0.04), V3(rear.x, rear.y, s * 0.05), 0.013, frame);
    tube(g, V3(seat.x, seat.y, s * 0.03), V3(rear.x, rear.y, s * 0.05), 0.013, frame);
    tube(g, V3(headLow.x, headLow.y, s * 0.03), V3(front.x, front.y, s * 0.05), 0.014, frame);
  }
  tube(g, headTop, V3(0.47, 1.4), 0.017, metal);
  tube(g, V3(0.5, 1.42, -0.25), V3(0.5, 1.42, 0.25), 0.015, metal);
  for (const s of [1, -1]) sph(g, 0.028, black, 0.5, 1.42, s * 0.26, 8);
  box(g, 0.26, 0.05, 0.14, std('#5A3423', 0.6), SADDLE_X, SADDLE_Y - 0.025, 0);
  const wheels = [put(g, makeWheel(R, 0.04, 14, black, metal, metal), rear.x, rear.y, 0), put(g, makeWheel(R, 0.04, 14, black, metal, metal), front.x, front.y, 0)];
  const crank = put(g, new THREE.Group(), bb.x, bb.y, 0);
  put(crank, new THREE.Mesh(new THREE.TorusGeometry(0.09, 0.009, 6, 20), metal), 0, 0, 0.06);
  const pedals = [];
  for (const [dir, z] of [[1, 0.13], [-1, -0.13]]) {      // dir +1 = engine 'L' foot (rider local −x → bike +z)
    put(crank, new THREE.Mesh(new THREE.BoxGeometry(0.025, CRANK_R, 0.018), metal), 0, (dir * CRANK_R) / 2, z);
    const pedal = put(crank, new THREE.Group(), 0, dir * CRANK_R, z * 1.25);
    pedal.add(new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.022, 0.06), black)); pedals.push(pedal);
  }
  cyl(g, 0.03, 0.03, 0.03, std('#E7B24C', 0.35), 0.5, 1.46, -0.17, 10, false);   // bell
  const ring = new THREE.Mesh(new THREE.TorusGeometry(0.12, 0.018, 6, 20), HORN_MAT()); ring.rotation.y = Math.PI / 2; ring.visible = false; put(g, ring, 0.5, 1.5, -0.17);
  const rider = new PearFolk({ seed, mounted: true, action: 'pedal', actionOpts: { crankZ: CRANK_Z, crankY: CRANK_Y, crankR: CRANK_R, hideShadow: true }, heading: Math.PI / 2, puffs });
  put(g, rider.root, SADDLE_X, PEL_Y, 0);
  contact(g, 0.6, 0.32, 1.9, 0.5);
  g.userData = { kind: 'bike', body: g, wheels, crank, pedals, rider, driver: rider, r: R, half: 0.95, halfW: 0.3, ring, horn: [] };
  return g;
}
/* ═══════════════════════ WORLD FACTORY ═══════════════════════ */
export function createWorld(scene, { renderer = null, puffs = null, physics = null, seed = 1 } = {}) {
  physics ??= new WorldPhysics({ groundY: 0 }).attach(scene);
  const sets = {}, meta = {}, sfxEvents = [];
  const _lists = { emitters: [], glows: [], swayers: [], ambient: [], vehicles: [] };
  const S = { active: null, lampMul: 1, fogMul: 1, moodCur: null, moodTween: null, moodName: null, lastT: null, trafficVisible: true };
  const sunDir = new THREE.Vector3(0.55, 0.78, 0.5).normalize(), shadowCenter = new THREE.Vector3();

  scene.fog = new THREE.FogExp2('#D2EFFF', 0.0062);
  const sky = makeSky(); scene.add(sky);
  const hemi = new THREE.HemisphereLight(0xbfe6ff, 0xffe9c7, 1.7); scene.add(hemi);
  const sun = new THREE.DirectionalLight(0xffe2a8, 3.2); sun.castShadow = true;
  Object.assign(sun.shadow, { bias: -0.0004, normalBias: 0.03, radius: 3 }); sun.shadow.mapSize.set(2048, 2048); sun.shadow.camera.near = 1; sun.shadow.camera.far = 220;
  scene.add(sun, sun.target);
  const fill = new THREE.DirectionalLight(0x9acbff, 0.7); scene.add(fill);
  const cloudMat = new THREE.MeshStandardMaterial({ color: '#FFFFFF', emissive: new THREE.Color('#FFFFFF'), emissiveIntensity: 0.35, roughness: 1, fog: false });
  const cloudGroup = new THREE.Group(); cloudGroup.name = 'clouds'; scene.add(cloudGroup);
  const clouds = [], cr = mulberry32(seed + 7), cgeo = new THREE.SphereGeometry(1, 16, 12);
  for (let i = 0; i < 16; i++) {
    const c = new THREE.Group();
    for (let j = 0, n = 5 + Math.floor(cr() * 4); j < n; j++) { const r = 5 + cr() * 4; const m = put(c, new THREE.Mesh(cgeo, cloudMat), (cr() - 0.5) * 24, cr() * 4, (cr() - 0.5) * 8); m.scale.set(r, r * 0.72, r); }
    c.position.set(0, 70 + cr() * 50, i < 11 ? -230 - cr() * 180 : 220 + cr() * 150);
    c.userData = { x0: (cr() - 0.5) * 900, v: 1.5 + cr() * 2.5 };
    cloudGroup.add(c); clouds.push(c);
  }

  function placeSun() {
    sun.position.copy(shadowCenter).addScaledVector(sunDir, 80);
    sun.target.position.copy(shadowCenter); sun.target.updateMatrixWorld();
    fill.position.set(shadowCenter.x - sunDir.x * 50, 30, shadowCenter.z - sunDir.z * 50 + 20);
  }
  function applyMood(p) {
    S.moodCur = p;
    if (renderer) renderer.toneMappingExposure = p.exposure;
    sky.material.uniforms.top.value.copy(p.skyTop); sky.material.uniforms.bottom.value.copy(p.skyBot);
    scene.fog.color.copy(p.fog); scene.fog.density = p.fogD * S.fogMul;
    hemi.color.copy(p.hemiSky); hemi.groundColor.copy(p.hemiGround); hemi.intensity = p.hemiI;
    sun.color.copy(p.sun); sun.intensity = p.sunI; sunDir.copy(p.sunDir);
    fill.color.copy(p.fill); fill.intensity = p.fillI;
    S.lampMul = p.lampI; cloudMat.color.copy(p.cloud); cloudMat.emissive.copy(p.cloud);
    placeSun();
  }
  /** setMoodLighting(name, blendSeconds = 0). Blend starts on the next updateWorld (deterministic). */
  function setMoodLighting(mood, duration = 0) {
    const m = MOODS[mood]; if (!m) throw new Error('Unknown mood: ' + mood);
    const to = parseMood(m); S.moodName = mood;
    if (duration > 0 && S.moodCur) S.moodTween = { from: S.moodCur, to, start: null, dur: duration };
    else { S.moodTween = null; applyMood(to); }
  }

  /** registerSet(name, group, { outdoor, ceilingY, shadow:{size,center}, fogMul, onUpdate(dt,t,cast), onReset(t,cast) }) */
  function registerSet(name, group, m = {}) {
    group.name = name; sets[name] = group; meta[name] = { outdoor: true, ceilingY: null, shadow: { size: 40, center: [0, 0, 0] }, fogMul: 1, ...m };
    group.visible = false; if (!group.parent) scene.add(group);
    if (S.active == null) showSet(name);
    return group;
  }
  function seedEmitters(name) {
    const r = mulberry32(seed ^ strHash('emit:' + name));
    for (const e of _lists.emitters) if (e.set === name) e.timer = r() * e.rate;
  }
  /** Exactly one set visible; puffs cleared; colliders of hidden sets are inactive (physics activeSet). */
  function showSet(name) {
    if (!sets[name]) throw new Error('Unknown set: ' + name);
    for (const k in sets) sets[k].visible = k === name;
    S.active = name; puffs?.clear(); physics.clearRings?.(); seedEmitters(name);
    const md = meta[name];
    cloudGroup.visible = !!md.outdoor; sky.visible = !!md.outdoor || !md.ceilingY;
    S.fogMul = md.fogMul ?? 1; if (S.moodCur) scene.fog.density = S.moodCur.fogD * S.fogMul;
    const cam = sun.shadow.camera, s = md.shadow.size;
    cam.left = -s; cam.right = s; cam.top = s; cam.bottom = -s; cam.updateProjectionMatrix();
    shadowCenter.set(...md.shadow.center); placeSun();
    return api;
  }
  const getCeilingY = (name = S.active) => meta[name]?.ceilingY ?? null;
  function attachToSet(name, obj) { sets[name].add(obj); return obj; }

  /* ── ambient folk ── */
  function addAmbient(setName, folk, { x, z, heading = 0, y, setup = null, brain = null } = {}) {
    folk.puffs ??= puffs; sets[setName].add(folk.root);
    const a = { folk, set: setName, spawn: { x, z, heading, y }, setup, brain };
    _lists.ambient.push(a); resetAmbient(a); return folk;
  }
  function resetAmbient(a) {
    a.folk.path = null; a.folk.stop?.();
    a.folk.placeAt(a.spawn.x, a.spawn.z, a.spawn.heading, a.spawn.y);
    a.setup && a.setup(a.folk);
  }

  /* ── traffic ── */
  function addVehicle(setName, obj, { laneZ, dir = 1, cruise = 6, x0 = 0, xMin = -140, xMax = 140 } = {}) {
    const ud = obj.userData; sets[setName].add(obj);
    obj.rotation.y = dir > 0 ? 0 : Math.PI; obj.position.set(x0, 0, laneZ);
    physics.addSolid({ set: setName, type: 'box', cx: 0, cz: 0, hx: ud.half, hz: ud.halfW, topY: ud.kind === 'car' ? 1.6 : 1.2, dynamicObj: obj });
    const v = { obj, ud, set: setName, laneZ, dir, cruise, x0, xMin, xMax, x: x0, speed: cruise, blocker: null, blockT: 0, clearT: 0, cd: 0,
      hornT: -99, flashT: -99, brakeI: 0.35, puffT: 0, crankA: 0 };
    _lists.vehicles.push(v); resetVehicle(v, 0); return v;
  }
  function peopleList(cast) {
    const out = [];
    if (cast) for (const f of cast.list) if (!f.mounted && isShown(f.root)) { f.root.getWorldPosition(_v); out.push({ x: _v.x, z: _v.z, f }); }
    for (const a of _lists.ambient) if (a.set === S.active && isShown(a.folk.root)) { a.folk.root.getWorldPosition(_v); out.push({ x: _v.x, z: _v.z, f: a.folk }); }
    return out;
  }
  function resetVehicle(v, t, people = []) {
    const L = v.xMax - v.xMin;
    v.x = wrap(v.x0 + v.dir * v.cruise * t, v.xMin, v.xMax);
    for (let k = 0; k < 24; k++) {          // never spawn inside a person on a cut: back up along the lane
      const hit = people.some((p) => Math.abs(wrapDelta(p.x - v.x, L)) < v.ud.half + 0.6 && Math.abs(p.z - v.laneZ) < v.ud.halfW + 0.6);
      if (!hit) break; v.x = wrap(v.x - v.dir * 1.5, v.xMin, v.xMax);
    }
    Object.assign(v, { speed: v.cruise, blocker: null, blockT: 0, clearT: 0, cd: 0, hornT: -99, flashT: -99, brakeI: 0.35, puffT: 0, crankA: (v.cruise * t) / v.ud.r / 2.2 });
    v.obj.position.x = v.x; v.ud.body.rotation.z = 0;
    const d = v.ud.driver; d.setExpression('calm'); d.setLookTarget(null);
    if (v.ud.brakeMat) v.ud.brakeMat.emissiveIntensity = 0.35;
    for (const m of v.ud.horn) m.visible = false; if (v.ud.ring) v.ud.ring.visible = false;
  }
  /** Re-place every vehicle of a set (default active) analytically for time t. Called automatically on prime frames. */
  function resetTraffic(t = S.lastT ?? 0, cast = null, setName = S.active) {
    const people = peopleList(cast);
    for (const v of _lists.vehicles) if (v.set === setName) resetVehicle(v, t, people);
    for (let i = sfxEvents.length - 1; i >= 0; i--) { const e = sfxEvents[i]; if ((e.type === 'horn' || e.type === 'bell') && e.set === setName && e.t >= t - 1e-6) sfxEvents.splice(i, 1); }
    return api;
  }
  function setTrafficVisible(on) { S.trafficVisible = !!on; for (const v of _lists.vehicles) v.obj.visible = S.trafficVisible; return api; }
  function honk(v, t) {
    v.cd = 2.4; v.hornT = t;
    if (v.ud.kind === 'car') v.flashT = t;
    sfxEvents.push({ t, x: v.x, z: v.laneZ, type: v.ud.kind === 'car' ? 'horn' : 'bell', set: v.set });
  }
  function updateTraffic(dt, t, people) {
    const live = _lists.vehicles.filter((v) => v.set === S.active && isShown(v.obj));
    for (const v of live) {
      const ud = v.ud, L = v.xMax - v.xMin, nose = ud.half, prev = v.speed;
      if (dt > 0) {
        let pGap = Infinity, blocker = null, vGap = Infinity, lead = null;
        for (const p of people) {           // forward lane sensor: 4.8 m ahead, ±1.15 m wide
          const rel = wrapDelta(p.x - v.x, L) * v.dir - nose, lat = Math.abs(p.z - v.laneZ);
          if (rel > -0.4 && rel < 4.8 && lat < 1.15 && rel < pGap) { pGap = rel; blocker = p; }
        }
        for (const u of live) {
          if (u === v || Math.abs(u.laneZ - v.laneZ) >= 1.15 + u.ud.halfW * 0.5) continue;
          if (u.dir !== v.dir && u.speed > 0.1) continue;               // oncoming moving traffic: other lane
          const rel = wrapDelta(u.x - v.x, L) * v.dir - nose - u.ud.half;
          if (rel > -0.5 && rel < 4.8 && rel < vGap) { vGap = rel; lead = u; }
        }
        const target = blocker ? 0 : lead ? (vGap < 1.2 ? 0 : Math.min(v.cruise, lead.speed + (vGap - 1.2) * 0.8)) : v.cruise;
        if (target < v.speed) {
          const gap = Math.max(Math.min(pGap, vGap) - 0.3, 0.25), need = (v.speed * v.speed) / (2 * gap);
          v.speed = Math.max(target, v.speed - clamp(need, 2.5, 9) * dt);
        } else v.speed = Math.min(target, v.speed + (ud.kind === 'car' ? 2.6 : 1.8) * dt);
        v.x = wrap(v.x + v.dir * v.speed * dt, v.xMin, v.xMax); v.obj.position.x = v.x;
        for (const w of ud.wheels) w.rotation.z -= (v.speed * dt) / ud.r;
        const acc = (v.speed - prev) / dt;
        if (ud.kind === 'car') {
          const pitch = -clamp(-acc / 9, 0, 1) * 0.045 + clamp(acc / 3, 0, 1) * 0.015;      // nose dip on brake
          ud.body.rotation.z = damp(ud.body.rotation.z, pitch, 10, dt);
          v.brakeI = damp(v.brakeI, acc < -0.4 || (v.speed < 0.05 && target === 0) ? 3.5 : 0.35, 14, dt);
          ud.brakeMat.emissiveIntensity = v.brakeI;
          v.puffT -= dt;
          if (puffs && v.puffT <= 0) {
            v.puffT = 0.14 + 0.25 * (1 - v.speed / v.cruise);
            ud.exhaust.getWorldPosition(_p);
            puffs.emit(_p, { vel: { x: -v.dir * (0.6 + v.speed * 0.1), y: 0.35, z: 0 }, spread: 0.12, life: 1.1, size0: 0.12, size1: 0.6, color: 0xf2f2f2, opacity: 0.45, drag: 1.4 });
          }
        } else {
          v.crankA += (v.speed * dt) / ud.r / 2.2;
        }
        /* reactions */
        if (blocker) {
          v.blockT += dt; v.clearT = 0;
          if (v.blocker !== blocker.f) { ud.driver.setExpression(pGap < 2.2 ? 'shocked' : 'angry'); ud.driver.setLookTarget(blocker.f.head ?? blocker.f.root); v.blocker = blocker.f; }
          if (v.cd <= 0 && (prev > 0.6 || v.blockT > 0.25)) honk(v, t);
        } else {
          v.blockT = 0; v.clearT += dt;
          if (v.blocker && v.clearT > 1.2) { ud.driver.setExpression('calm'); ud.driver.setLookTarget(null); v.blocker = null; }
        }
        v.cd -= dt;
      }
      /* time-based FX (also correct on prime frames) */
      for (let i = 0; i < ud.horn.length; i++) {
        const m = ud.horn[i], age = t - v.hornT - i * 0.12, on = age >= 0 && age < 0.55;
        m.visible = on;
        if (on) { m.scale.setScalar(0.5 + age * 2.4); m.position.x = 2.05 + age * 0.9; m.material.opacity = 0.95 * (1 - age / 0.55); }
      }
      if (ud.ring) {
        const age = t - v.hornT, on = age >= 0 && age < 0.44; ud.ring.visible = on;
        if (on) { const a = age % 0.22; ud.ring.scale.setScalar(0.6 + a * 4); ud.ring.material.opacity = 0.9 * (1 - a / 0.22); }
      }
      if (ud.halos) {
        const f = t - v.flashT, blink = f >= 0 && f < 0.6 && Math.sin(f * 31) > 0;
        for (const h of ud.halos) h.material.opacity = blink ? 1.6 : 0.7;
        ud.headLens.emissiveIntensity = blink ? 5 : 2.4;
      }
      if (ud.crank) {
        ud.rider.crankAngle = v.crankA; ud.crank.rotation.z = -v.crankA;
        for (const pd of ud.pedals) pd.rotation.z = v.crankA;
      }
      ud.driver.update(dt, t);
    }
  }

  /* ── per frame (director.js calls physics.update / cast.update itself) ── */
  function updateWorld(dt, t, cast = null) {
    dt = Number.isFinite(dt) && dt > 0 ? dt : 0;
    const prime = dt === 0, A = S.active, md = meta[A];
    S.lastT = t;
    if (prime && A) {
      for (const a of _lists.ambient) if (a.set === A) resetAmbient(a);
      resetTraffic(t, cast, A); seedEmitters(A);
      md?.onReset?.(t, cast);
    }
    if (S.moodTween) {
      const tw = S.moodTween; tw.start ??= t;
      const k = smoothstep(0, 1, (t - tw.start) / tw.dur);
      applyMood(mixMood(tw.from, tw.to, k)); if (k >= 1) S.moodTween = null;
    }
    if (cloudGroup.visible) for (const c of clouds) c.position.x = wrap(c.userData.x0 + c.userData.v * t, -450, 450);
    for (const s of _lists.swayers) if (s.set === A) s.obj.rotation[s.axis] = s.base + Math.sin(t * s.freq * Math.PI + s.ph) * s.amp;
    for (const g of _lists.glows) if (g.set === A) g.s.material.opacity = g.base * (0.9 + 0.1 * Math.sin(t * 3 + g.ph)) * (g.lamp ? S.lampMul : 1);
    if (puffs && dt > 0) for (const e of _lists.emitters) {
      if (e.set !== A || !isShown(e.obj)) continue;
      e.timer -= dt;
      while (e.timer <= 0) { e.timer += e.rate; e.obj.getWorldPosition(_p); puffs.emit(_p, e.opts); }
    }
    const people = peopleList(cast);
    updateTraffic(dt, t, people);
    for (const a of _lists.ambient) {
      if (a.set !== A || !isShown(a.folk.root)) continue;
      a.brain && a.brain(a.folk, t, dt);
      a.folk.update(dt, t, physics, A);
    }
    md?.onUpdate?.(dt, t, cast);
  }

  const api = {
    physics, sets, MOODS, sfxEvents, scene, renderer, puffs, seed, _lists,
    get active() { return S.active; }, get lastT() { return S.lastT; }, get lampMul() { return S.lampMul; },
    registerSet, showSet, setMoodLighting, updateWorld, getCeilingY, attachToSet,
    addAmbient, addVehicle, setTrafficVisible, resetTraffic, meta,
  };
  setMoodLighting('bright_morning');
  return api;
}
/* ═══════════════════════ FACADE ROW (doors 2.55 m, ground floor 4.2 m) ═══════════════════════ */
function buildFacadeRow(B, S, o) {
  const { x0, x1, z, facing = 1, batches, castShadow = true, palette, shopNames, hangSigns, skip = null } = o;
  const rnd = B.rnd, GF = 4.2, FL = 3.2;
  let x = x0, n = 0;
  while (x < x1) {
    const w = 6 + Math.floor(rnd() * 4) * 1.2, floors = 3 + Math.floor(rnd() * 3), h = GF + (floors - 1) * FL + 0.8, d = 10;
    if (skip && x + w > skip.x0 && x < skip.x1) { x = Math.max(x + 1, skip.x1); continue; }
    /* position + updateMatrix BEFORE any instance is composed */
    const g = new THREE.Group(); g.position.set(x + w / 2, 0, z); g.rotation.y = facing > 0 ? 0 : Math.PI; g.updateMatrix(); S.add(g);
    B.solid({ type: 'box', min: [x, facing > 0 ? z - d : z], max: [x + w, facing > 0 ? z : z + d], topY: h + 0.5, bottomY: -1 });
    const trim = pick(rnd, palette.trims), tMat = std(trim, 0.7);
    const bodyM = place(g, new THREE.Mesh(scaledBoxGeo(w, h, d, 2), brickMat(pick(rnd, palette.bricks))), 0, h / 2, -d / 2, castShadow, true);
    bodyM.castShadow = castShadow;
    box(g, w + 0.5, 0.5, 0.7, tMat, 0, h - 0.1, 0.2, castShadow);
    box(g, w + 0.2, 0.25, 0.35, tMat, 0, h - 0.6, 0.12, castShadow);
    box(g, w + 0.1, 0.3, 0.3, tMat, 0, GF + 0.1, 0.1, castShadow);
    const nW = Math.max(2, Math.floor(w / 2.0));
    for (let f = 1; f < floors; f++) {
      const wy = GF + (f - 1) * FL + 1.7;
      for (let i = 0; i < nW; i++) {
        const wx = -w / 2 + (i + 0.5) * (w / nW);
        inst(g, batches.trim, wx, wy, 0.05, 1.15, 1.75, 0.12, trim);
        inst(g, rnd() < 0.22 ? batches.lit : batches.glass, wx, wy, 0.1, 0.85, 1.4, 0.08);
        inst(g, batches.trim, wx, wy, 0.13, 0.06, 1.4, 0.04, trim);
        inst(g, batches.trim, wx, wy - 0.85, 0.16, 1.35, 0.14, 0.32, trim);
        inst(g, batches.trim, wx, wy + 0.88, 0.12, 1.3, 0.22, 0.22, trim);
      }
    }
    /* storefront (sill 0.45, glass to 2.85) + door 1.15 × 2.55 + transom */
    const sw = w * 0.56, sx = -w * 0.14, doorX = w * 0.3, DH = SCALE.door;
    inst(g, batches.trim, sx, 1.65, 0.04, sw + 0.35, 2.75, 0.1, trim);
    inst(g, batches.lit, sx, 1.65, 0.09, sw, 2.4, 0.06);
    inst(g, batches.trim, sx, 0.22, 0.12, sw + 0.4, 0.45, 0.25, trim);
    inst(g, batches.trim, sx, 1.65, 0.12, 0.06, 2.4, 0.04, trim);
    inst(g, batches.wood, doorX, DH / 2, 0.06, 1.15, DH, 0.12, pick(rnd, palette.doors));
    inst(g, batches.lit, doorX, DH * 0.68, 0.13, 0.7, 0.9, 0.04);
    inst(g, batches.lit, doorX, DH + 0.25, 0.1, 1.1, 0.35, 0.05);
    inst(g, batches.trim, doorX, DH + 0.5, 0.1, 1.45, 0.18, 0.2, trim);
    const side = std('#3B2A20', 0.7), sgw = w * 0.78;
    const name = shopNames[(n * 5 + Math.floor(rnd() * shopNames.length)) % shopNames.length];
    place(g, new THREE.Mesh(new THREE.BoxGeometry(sgw, 0.62, 0.12), [side, side, side, side, signMat(name, pick(rnd, palette.signBg), '#FFE8A3', sgw / 0.62), side]), 0, 3.65, 0.14, castShadow);
    const [ca, cb] = pick(rnd, palette.awnings), am = new THREE.MeshStandardMaterial({ map: stripeTex(ca, cb), roughness: 0.85 });
    const aw = put(g, new THREE.Group(), sx, 3.3, 0.12);
    place(aw, new THREE.Mesh(scaledBoxGeo(sw + 0.4, 0.04, 1.35, 1.2), am), 0, -0.28, 0.62, castShadow).rotation.x = 0.42;
    place(aw, new THREE.Mesh(scaledBoxGeo(sw + 0.4, 0.3, 0.03, 1.2), am), 0, -0.72, 1.25, castShadow);
    B.reg('swayers', { obj: aw, axis: 'x', base: 0, amp: 0.02, freq: 1.2 + rnd(), ph: rnd() * 6 });
    if (hangSigns.length && rnd() < 0.55) {
      const hx = w / 2 - 0.5, iron = std('#2B2B33', 0.5);
      box(g, 0.08, 0.08, 1.3, iron, hx, 5.0, 0.65, castShadow);
      const hinge = put(g, new THREE.Group(), hx, 4.95, 0.95);
      const hm = signMat(pick(rnd, hangSigns), pick(rnd, palette.signBg), '#FFFFFF', 0.95 / 0.75);
      place(hinge, new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.75, 0.95), [hm, hm, side, side, side, side]), 0, -0.42, 0, castShadow);
      B.reg('swayers', { obj: hinge, axis: 'z', base: 0, amp: 0.06, freq: 0.9 + rnd() * 0.5, ph: rnd() * 6 });
    }
    const nc = rnd() < 0.7 ? 1 : 2;
    for (let c = 0; c < nc; c++) {
      const cx = (rnd() - 0.5) * (w - 2), cz = -2 - rnd() * 5;
      box(g, 0.8, 1.8, 0.8, brickMat('#B5523A'), cx, h + 0.9, cz, castShadow);
      box(g, 1.0, 0.18, 1.0, std('#5A4A42', 0.7), cx, h + 1.85, cz, castShadow);
      const mk = put(g, new THREE.Object3D(), cx, h + 2.0, cz);
      if (Math.abs(x) < 90) B.smoke(mk, 0.5 + rnd() * 0.3);
    }
    x += w + (rnd() < 0.12 ? 1.6 : 0.02); n++;
  }
}

/* ═══════════════════════ STREET SET ═══════════════════════
 * road z −7.6…−0.9 (y 0) · far sidewalk z −12…−7.6 · near sidewalk z −0.9…16 (both 0.15 step-up solids)
 * car lanes z −5.4 (+x) / −3.0 (−x) · bike lanes z −6.85 (+x) / −1.65 (−x) · HERO_LANE z 0.5…6 (traffic-free)
 */
export function buildStreetSet(world, cfg = {}) {
  const name = cfg.name ?? 'streetSet', B = builder(world, name, cfg.seed), rnd = B.rnd;
  const palette = { ...DEFAULT_PALETTE, ...(cfg.palette ?? {}) };
  const shopNames = cfg.shopNames?.length ? cfg.shopNames : DEFAULT_SHOPS, hangSigns = cfg.hangSigns ?? DEFAULT_HANG;
  const carColors = cfg.carColors ?? ['#E63946', '#F4B400', '#4DA8F0'], bikeColors = cfg.bikeColors ?? ['#2EC4B6', '#EF476F', '#FFD166', '#4D96FF'];
  const S = new THREE.Group(); S.name = name; world.scene.add(S);
  const batches = makeBatches(), refs = {};
  /* ground · road · sidewalks · curbs */
  box(S, 700, 0.2, 700, std('#E3D3B2', 0.95), 0, -0.12, 0, false);
  place(S, new THREE.Mesh(new THREE.BoxGeometry(300, 0.1, 6.7), new THREE.MeshStandardMaterial({ map: texRep(texCobble(), 75, 1.7), roughness: 0.9 })), 0, -0.05, -4.25, false);
  const walkTex = (dz) => new THREE.MeshStandardMaterial({ map: texRep(texSidewalk(), 75, dz / 4), roughness: 0.85 });
  place(S, new THREE.Mesh(new THREE.BoxGeometry(300, 0.3, 4.4), walkTex(4.4)), 0, 0, -9.8, false);
  place(S, new THREE.Mesh(new THREE.BoxGeometry(300, 0.3, 16.9), walkTex(16.9)), 0, 0, 7.55, false);
  for (const z of [-7.6, -0.9]) box(S, 300, 0.16, 0.2, std('#F2EBDD', 0.7), 0, 0.07, z, false);
  B.solid({ type: 'box', min: [-150, -12], max: [150, -7.6], topY: SCALE.curb, bottomY: -1 });
  B.solid({ type: 'box', min: [-150, -0.9], max: [150, 16], topY: SCALE.curb, bottomY: -1 });
  /* building rows (optional open lot = gapSlot) */
  const gap = cfg.gapSlot ?? null;
  buildFacadeRow(B, S, { x0: -135, x1: 135, z: -12, facing: 1, batches, palette, shopNames, hangSigns, skip: gap });
  buildFacadeRow(B, S, { x0: -135, x1: 135, z: 16, facing: -1, batches, palette, shopNames, hangSigns, castShadow: false });
  for (const b of Object.values(batches)) b.build(S);
  if (gap) {
    const cx = (gap.x0 + gap.x1) / 2, w = gap.x1 - gap.x0;
    box(S, w, 0.1, 34, std('#DCCBA6', 0.95), cx, -0.04, -29, false);
    refs.gap = { x: cx, z: -29, width: w, depth: 34, frontZ: -12 };
    if (gap.fence !== false) {
      const fence = std('#2F3B4A', 0.5), gate = gap.gateWidth ?? 6;
      for (let x = gap.x0; x <= gap.x1; x += 0.6) if (Math.abs(x - cx) > gate / 2) box(S, 0.05, 1.3, 0.05, fence, x, 0.8, -12.2, false);
      for (const [a, b] of [[gap.x0, cx - gate / 2], [cx + gate / 2, gap.x1]]) {
        for (const y of [1.35, 0.45]) box(S, b - a, 0.06, 0.06, fence, (a + b) / 2, y, -12.2, false);
        B.solid({ type: 'box', min: [a, -12.3], max: [b, -12.1], topY: 1.45 });
      }
    }
  }
  /* elevated railway: pillars on the curb + median, walk-under deck */
  let train = null;
  if (cfg.hasElTrain !== false) {
    const steel = std('#5E7FA8', 0.6), dark = std('#3E5574', 0.6), deckY = 6.2;
    box(S, 300, 0.45, 4.6, steel, 0, deckY, -5.8);
    for (const z of [-8.0, -3.6]) box(S, 300, 0.9, 0.25, dark, 0, deckY - 0.5, z);
    for (const z of [-6.4, -5.2]) box(S, 300, 0.08, 0.08, std('#8A8F99', 0.4), 0, deckY + 0.27, z, false);
    B.solid({ type: 'box', min: [-150, -8.1], max: [150, -3.5], bottomY: deckY - 0.95, topY: deckY + 0.3, cameraOnly: false });
    for (let x = -140; x <= 140; x += 10) {
      for (const z of [-7.45, -4.2]) { cyl(S, 0.18, 0.2, deckY, steel, x, deckY / 2, z, 10); B.solid({ type: 'cylinder', cx: x, cz: z, r: 0.22, topY: deckY }); }
      box(S, 0.3, 0.4, 3.9, dark, x, deckY - 0.6, -5.8);
    }
    train = put(S, new THREE.Group(), 0, 0, 0); train.name = 'elTrain';
    for (let i = 0; i < 2; i++) {
      const cx = i * 14.6;
      box(train, 14, 2.9, 2.6, std('#2E9E6A', 0.55), cx, deckY + 1.75, -5.8);
      box(train, 14.05, 0.5, 2.62, std('#FFF1C9', 0.7), cx, deckY + 2.2, -5.8, false);
      box(train, 14.2, 0.25, 2.8, std('#6B7A8F', 0.6), cx, deckY + 3.3, -5.8);
      for (let k = -5; k <= 5; k++) for (const s of [1, -1]) box(train, 0.8, 0.7, 0.04, glowMat('#FFE2A8', 0.9), cx + k * 1.2, deckY + 2.2, -5.8 + s * 1.32, false, false);
    }
    refs.train = train;
  }
  /* lamps & trees (all solids) */
  for (let x = -63; x <= 63; x += 14) { put(S, makeStreetLamp(B), x, SCALE.curb, -8.3); B.solid({ type: 'cylinder', cx: x, cz: -8.3, r: 0.14, topY: 5 }); }
  for (let x = -56; x <= 56; x += 16) { put(S, makeStreetLamp(B), x, SCALE.curb, 6.6); B.solid({ type: 'cylinder', cx: x, cz: 6.6, r: 0.14, topY: 5 }); }
  for (let x = -56; x <= 70; x += 14) {
    const tx = x + 7; if (gap && tx > gap.x0 - 2 && tx < gap.x1 + 2) continue;
    put(S, makeTree(B), tx, SCALE.curb, -10.9); B.solid({ type: 'cylinder', cx: tx, cz: -10.9, r: 0.22, topY: 3 });
  }
  S.add(makeSkyline(B, -170, -280, 280, palette, cfg.landmarks ?? []));
  world.registerSet(name, S, { outdoor: true, shadow: { size: 42, center: [0, 0, -4] },
    onUpdate: (dt, t) => { if (train) train.position.x = wrap(t * 11, -160, 160); } });
  /* traffic */
  const cars = [], bikes = [];
  const nCars = cfg.carCount ?? 6, nBikes = cfg.bikeCount ?? 4;
  const lanes = [{ z: -5.4, dir: 1, cruise: 7.2 }, { z: -3.0, dir: -1, cruise: 6.4 }], bikeLanes = [{ z: -6.85, dir: 1, cruise: 3.2 }, { z: -1.65, dir: -1, cruise: 2.8 }];
  for (let i = 0; i < nCars; i++) {
    const L = lanes[i % 2], car = makeCar(carColors[i % carColors.length], (cfg.seed ?? world.seed) * 100 + i, world.puffs);
    cars.push(world.addVehicle(name, car, { laneZ: L.z, dir: L.dir, cruise: L.cruise, x0: -140 + Math.floor(i / 2) * (280 / Math.ceil(nCars / 2)) + rnd() * 10 }));
  }
  for (let i = 0; i < nBikes; i++) {
    const L = bikeLanes[i % 2], bike = makeBike(bikeColors[i % bikeColors.length], (cfg.seed ?? world.seed) * 100 + 50 + i, world.puffs);
    bikes.push(world.addVehicle(name, bike, { laneZ: L.z, dir: L.dir, cruise: L.cruise, x0: -140 + Math.floor(i / 2) * (280 / Math.ceil(nBikes / 2)) + rnd() * 20 }));
  }
  /* ambient folk on the far sidewalk (never in HERO_LANE) */
  if (cfg.ambient !== false) {
    const sd = (cfg.seed ?? world.seed) * 1000, bikeObjs = bikes.map((b) => b.obj), carObjs = cars.map((c) => c.obj);
    const lookNearest = (f, list, range) => {
      let best = null, bd = range; f.root.getWorldPosition(_p);
      for (const o of list) { o.getWorldPosition(_v); const d = _v.distanceTo(_p); if (d < bd) { bd = d; best = o; } }
      if (f.lookTarget !== best) f.setLookTarget(best);
    };
    world.addAmbient(name, new PearFolk({ seed: sd + 11, bodyType: 'stocky', hat: 'flat_cap' }), { x: -4, z: -9.3, heading: Math.PI / 2,
      setup: (f) => f.setAction('carry', { prop: makeCrate(0.42), cut: true }).followPath([[-4, -9.3], [16, -9.3]], { loop: true, speed: 1.0 }) });
    const A = new PearFolk({ seed: sd + 21, bodyType: 'round', hat: 'bowler_hat' }), Bf = new PearFolk({ seed: sd + 22, sex: 'female', bodyType: 'slim', hat: 'cloche_hat' });
    world.addAmbient(name, A, { x: 6.2, z: -10.3, heading: Math.PI / 2, setup: (f) => f.setAction('chat', { cut: true }).setLookTarget(Bf), brain: (f, t) => f.setTalking(Math.sin(t * 0.7) > 0) });
    world.addAmbient(name, Bf, { x: 7.6, z: -10.3, heading: -Math.PI / 2, setup: (f) => f.setAction('chat', { cut: true }).setLookTarget(A).setExpression('happy'), brain: (f, t) => f.setTalking(Math.sin(t * 0.7) <= 0) });
    world.addAmbient(name, new PearFolk({ seed: sd + 31, bodyType: 'tall', hat: 'top_hat' }), { x: -14, z: -10.1, heading: 0, setup: (f) => f.setAction('idle', { cut: true }),
      brain: (f) => { lookNearest(f, bikeObjs, 11); const want = f.lookTarget ? 'wave' : 'idle'; if (f.action !== want) f.setAction(want); } });
    world.addAmbient(name, new PearFolk({ seed: sd + 41, bodyType: 'slim', hat: 'none', scale: 0.78 }), { x: 24, z: -9.6, heading: Math.PI / 2, setup: (f) => f.setAction('crouch', { cycle: 3.4, cut: true }) });
    world.addAmbient(name, new PearFolk({ seed: sd + 51, bodyType: 'broad' }), { x: -26, z: -9.0, heading: Math.PI / 2,
      setup: (f) => f.setAction('idle', { cut: true }).followPath([[-26, -9.0], [30, -9.0]], { loop: true, speed: 1.15 }), brain: (f) => lookNearest(f, carObjs, 9) });
    world.addAmbient(name, new PearFolk({ seed: sd + 61, sex: 'female', bodyType: 'pear', hat: 'none' }), { x: 28, z: -9.9, heading: -Math.PI / 2,
      setup: (f) => f.setAction('idle', { cut: true }).followPath([[28, -9.9], [-22, -9.9]], { loop: true, speed: 1.05 }), brain: (f) => lookNearest(f, carObjs, 9) });
  }
  return { name, group: S, cars, bikes, refs, HERO_LANE: { zMin: 0.5, zMax: 6 }, attach: (o) => S.add(o) };
}
/* ═══════════════════════ HARBOR SET ═══════════════════════
 * quay deck z −6…12 (y 0) · water z < −6 (LIQUID surface −0.7, floor −2.2) · HERO_LANE z 1.2…8
 */
function makeShip(B) {
  const g = new THREE.Group(); g.name = 'ship';
  const s = new THREE.Shape();
  [[-14, -3], [4, -3], [9, -1.3], [11.5, 0], [9, 1.3], [4, 3], [-14, 3]].forEach(([x, y], i) => (i ? s.lineTo(x, y) : s.moveTo(x, y)));
  const hull = (depth, m, y, sc = 1) => {
    const geo = new THREE.ExtrudeGeometry(s, { depth, bevelEnabled: false }); geo.rotateX(-Math.PI / 2);
    const mesh = place(g, new THREE.Mesh(geo, m), 0, y, 0); mesh.scale.set(sc, 1, sc); return mesh;
  };
  hull(1.6, std('#E63946', 0.6), -1.6, 0.98); hull(3.2, std('#23263A', 0.5), 0); hull(0.25, std('#FFFFFF', 0.6), 2.5, 1.01);
  hull(0.1, new THREE.MeshStandardMaterial({ map: texRep(texPlank(), 4, 2), roughness: 0.8 }), 3.0, 0.95);
  box(g, 6, 2.8, 4.2, std('#FFF1D6', 0.7), -6, 4.5, 0);
  for (let i = 0; i < 4; i++) put(g, new THREE.Mesh(new THREE.CircleGeometry(0.22, 16), glowMat('#FFE2A8', 0.8)), -8 + i * 1.4, 4.7, 2.11);
  cyl(g, 0.8, 0.9, 4, std('#E63946', 0.6), -5, 7.8, 0, 20); cyl(g, 0.82, 0.82, 0.8, std('#1E1E24', 0.5), -5, 10.1, 0, 20);
  B.smoke(put(g, new THREE.Object3D(), -5, 10.6, 0), 0.35, 1.2);
  cyl(g, 0.12, 0.15, 11, std('#8B5A2B', 0.7), 4, 8.5, 0, 10); box(g, 0.1, 0.1, 5, std('#8B5A2B', 0.7), 4, 11, 0);
  return g;
}
function makeFactory(B, w, d, h, sign, batches) {
  const g = new THREE.Group(), rnd = B.rnd;
  box(g, w, h, d, brickMat(pick(rnd, DEFAULT_PALETTE.bricks)), 0, h / 2, 0, false);
  if (sign) place(g, new THREE.Mesh(new THREE.BoxGeometry(w * 0.8, 1.6, 0.15), signMat(sign, pick(rnd, DEFAULT_PALETTE.signBg), '#FFE8A3', (w * 0.8) / 1.6)), 0, h - 1.4, d / 2 + 0.1, false);
  for (let c = 0; c < 2; c++) { const cx = (c - 0.5) * w * 0.5; cyl(g, 0.7, 0.9, 9, brickMat('#B5523A'), cx, h + 4.5, -d * 0.2, 12, false); B.smoke(put(g, new THREE.Object3D(), cx, h + 9.2, -d * 0.2), 0.4, 1.6); }
  return g;
}
export function buildHarborSet(world, cfg = {}) {
  const name = cfg.name ?? 'harborSet', B = builder(world, name, cfg.seed), rnd = B.rnd;
  const S = new THREE.Group(); S.name = name; world.scene.add(S);
  const SURF = -0.7, FLOOR = -2.2, EDGE = -6, refs = {};
  /* water (visual + liquid) */
  const waterMat = new THREE.MeshStandardMaterial({ color: new THREE.Color(cfg.waterColor ?? '#2FA7D8'), roughness: 0.25, metalness: 0, transparent: true, opacity: 0.92 });
  const water = place(S, new THREE.Mesh(new THREE.PlaneGeometry(600, 300, 1, 1), waterMat), 0, SURF, EDGE - 150, false, true); water.rotation.x = -Math.PI / 2;
  box(S, 600, 0.2, 300, std('#1E6F96', 0.9), 0, FLOOR - 0.1, EDGE - 150, false, false);
  const glints = put(S, new THREE.Group(), 0, SURF + 0.01, 0);
  for (let i = 0; i < 70; i++) { const m = put(glints, new THREE.Mesh(new THREE.PlaneGeometry(0.9 + rnd() * 1.6, 0.08), new THREE.MeshBasicMaterial({ color: '#E8FAFF', transparent: true, opacity: 0.6, depthWrite: false })), (rnd() - 0.5) * 120, 0, EDGE - 1.5 - rnd() * 60); m.rotation.x = -Math.PI / 2; m.userData.ph = rnd() * 6; }
  B.liquid({ type: 'box', min: [-300, -300], max: [300, EDGE], surfaceY: SURF, floorY: FLOOR, viscosity: 0.6, ringColor: 0xffffff });
  /* quay deck (ground y 0), stone edge, pilings */
  place(S, new THREE.Mesh(new THREE.BoxGeometry(300, 0.3, 18), new THREE.MeshStandardMaterial({ map: texRep(texPlank(), 60, 4), roughness: 0.8 })), 0, -0.15, EDGE + 9, false);
  box(S, 300, 1.6, 0.6, std('#B9AFA3', 0.9), 0, -0.8, EDGE + 0.3, false);
  box(S, 300, 0.2, 0.3, std('#7A5230', 0.8), 0, 0.1, EDGE + 0.15, false);
  for (let x = -60; x <= 60; x += 3) { cyl(S, 0.2, 0.22, 3.2, std('#7A5230', 0.85), x, -0.9, EDGE - 0.35, 10); B.solid({ type: 'cylinder', cx: x, cz: EDGE - 0.35, r: 0.24, topY: 0.7, bottomY: FLOOR }); }
  for (let x = -40; x <= 40; x += 8) { cyl(S, 0.18, 0.22, 0.5, std('#2B2B33', 0.5), x, 0.25, EDGE + 0.6, 10); B.solid({ type: 'cylinder', cx: x, cz: EDGE + 0.6, r: 0.22, topY: 0.5 }); }
  /* ship alongside */
  if (cfg.hasShip !== false) {
    const ship = put(S, makeShip(B), 6, SURF, EDGE - 4.2); refs.ship = ship;
    B.solid({ type: 'box', min: [6 - 14, EDGE - 7.4], max: [6 + 11.5, EDGE - 1.0], topY: SURF + 3.1, bottomY: SURF - 1.6 });
  }
  /* far-shore factories */
  const signs = cfg.factorySigns ?? [];
  for (let i = 0, x = -90; x < 90; i++) {
    const w = 18 + rnd() * 10, d = 12, h = 10 + rnd() * 8;
    put(S, makeFactory(B, w, d, h, signs[i] ?? null), x + w / 2, 0, -70 - rnd() * 10); x += w + 4 + rnd() * 6;
  }
  box(S, 300, 1, 40, std('#CFC2A8', 0.95), 0, -0.5, -85, false, false);
  /* barrels & crates (solids) along the quay back edge — clear of HERO_LANE */
  for (let i = 0; i < 14; i++) {
    const x = -26 + i * 4 + rnd() * 1.5, z = EDGE + 1.6 + rnd() * 2.2;
    if (rnd() < 0.5) { const b = put(S, makeBarrel(pick(rnd, ['#C98A4B', '#B9773E', '#D49A5B'])), x, 0, z); b.rotation.y = rnd() * 6; B.solid({ type: 'cylinder', cx: x, cz: z, r: 0.45, topY: 1.1 }); }
    else { const s = 0.7 + rnd() * 0.3, c = put(S, makeCrate(s, s), x, 0, z); c.rotation.y = (rnd() - 0.5) * 0.4; B.solid({ type: 'box', cx: x, cz: z, hx: s / 2 + 0.03, hz: s / 2 + 0.03, topY: s }); }
  }
  /* gulls (analytic flight) */
  const gulls = [];
  for (let i = 0; i < 5; i++) { const gl = put(S, makeGull(), 0, 0, 0); gl.userData.c = [(rnd() - 0.5) * 30, 7 + rnd() * 5, EDGE - 4 - rnd() * 10, 4 + rnd() * 5, 0.25 + rnd() * 0.2, rnd() * 6]; gulls.push(gl); }
  world.registerSet(name, S, { outdoor: true, shadow: { size: 40, center: [0, 0, -2] },
    onUpdate: (dt, t) => {
      for (const m of glints.children) m.material.opacity = 0.25 + 0.45 * (0.5 + 0.5 * Math.sin(t * 2.2 + m.userData.ph));
      for (const gl of gulls) {
        const [cx, cy, cz, r, w, ph] = gl.userData.c, a = t * w + ph;
        gl.position.set(cx + Math.cos(a) * r, cy + Math.sin(a * 2.3) * 0.4, cz + Math.sin(a) * r); gl.rotation.y = -a;
        for (const wg of gl.userData.wings) wg.p.rotation.x = wg.s * Math.sin(t * 9 + ph) * 0.5;
      }
    } });
  return { name, group: S, refs, water: { surfaceY: SURF, floorY: FLOOR, edgeZ: EDGE }, HERO_LANE: { zMin: 1.2, zMax: 8 }, attach: (o) => S.add(o) };
}

/* ═══════════════════════ DESK ROOM SET (indoor, ceiling 7.7) ═══════════════════════ */
export function buildDeskRoomSet(world, cfg = {}) {
  const name = cfg.name ?? 'deskRoomSet', B = builder(world, name, cfg.seed);
  const S = new THREE.Group(); S.name = name; world.scene.add(S);
  const CEIL = SCALE.ceiling, wall = std(cfg.wallColor ?? '#F2D9B8', 0.9), wood = std('#9A5E34', 0.7), dark = std('#6E3F22', 0.7);
  place(S, new THREE.Mesh(new THREE.BoxGeometry(18, 0.2, 16), new THREE.MeshStandardMaterial({ map: texRep(texPlank(), 6, 5), roughness: 0.8 })), 0, -0.1, 1, false);
  box(S, 18, CEIL, 0.3, wall, 0, CEIL / 2, -6.15, false); box(S, 18, 1.1, 0.12, wood, 0, 0.55, -5.95, false);
  for (const sx of [-1, 1]) { box(S, 0.3, CEIL, 16, wall, sx * 9.15, CEIL / 2, 1, false); B.solid({ type: 'box', min: [sx * 9 - 0.3, -7], max: [sx * 9 + 0.3, 9], topY: CEIL }); }
  box(S, 18, 0.3, 16, std('#FFF4E0', 0.9), 0, CEIL + 0.15, 1, false);
  B.solid({ type: 'box', min: [-9.3, -6.3], max: [9.3, -6.0], topY: CEIL });
  for (const x of [-5, 5]) { box(S, 2.4, 3.4, 0.08, std('#FFFFFF', 0.6), x, 3.6, -5.97, false); box(S, 2.1, 3.1, 0.05, glowMat('#FFF1C9', 1.2), x, 3.6, -5.92, false, false); }
  /* desk (top 0.80) + chair (seat 0.48) */
  const DESK = V3(0, SCALE.table, -1.5);
  box(S, 2.6, 0.08, 1.1, wood, DESK.x, DESK.y - 0.04, DESK.z); box(S, 2.5, DESK.y - 0.08, 1.0, dark, DESK.x, (DESK.y - 0.08) / 2, DESK.z - 0.02);
  B.solid({ type: 'box', cx: DESK.x, cz: DESK.z, hx: 1.3, hz: 0.55, topY: DESK.y });
  const chair = put(S, makeChair(), DESK.x, 0, DESK.z - 1.0); chair.rotation.y = 0;
  /* document */
  const docTex = canvasTex(512, 680, (g, w, h) => {
    g.fillStyle = '#FFFBEF'; g.fillRect(0, 0, w, h); g.strokeStyle = '#C9B48A'; g.lineWidth = 8; g.strokeRect(14, 14, w - 28, h - 28);
    g.fillStyle = '#2F2A44'; g.textAlign = 'center'; g.font = 'bold 54px Georgia, serif'; g.fillText(cfg.documentTitle ?? 'DOCUMENT', w / 2, 110, w - 60);
    g.font = 'italic 30px Georgia, serif'; g.fillText(cfg.documentSubtitle ?? '', w / 2, 160, w - 60);
    g.fillStyle = '#B9AE9A'; for (let i = 0; i < 12; i++) g.fillRect(60, 220 + i * 32, w - 120 - (i % 3) * 40, 8);
  });
  const doc = place(S, new THREE.Mesh(new THREE.PlaneGeometry(0.42, 0.56), new THREE.MeshStandardMaterial({ map: docTex, roughness: 0.8 })), DESK.x + 0.2, DESK.y + 0.003, DESK.z + 0.1, false, true); doc.rotation.x = -Math.PI / 2;
  const stampCol = cfg.stampColor ?? '#D7263D';
  const imprint = place(S, new THREE.Mesh(new THREE.PlaneGeometry(0.34, 0.14), new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false, map: canvasTex(340, 140, (g, w, h) => {
    g.strokeStyle = stampCol; g.lineWidth = 10; g.strokeRect(8, 8, w - 16, h - 16); g.fillStyle = stampCol; g.font = 'bold 64px Georgia, serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(cfg.stampText ?? 'STAMPED', w / 2, h / 2 + 4, w - 30);
  }) })), DESK.x + 0.2, DESK.y + 0.006, DESK.z + 0.02, false, false);
  imprint.rotation.set(-Math.PI / 2, 0, 0.18);
  const stamp = put(S, new THREE.Group(), DESK.x + 0.2, DESK.y, DESK.z + 0.02);
  cyl(stamp, 0.09, 0.09, 0.05, std(stampCol, 0.6), 0, 0.025, 0, 16); cyl(stamp, 0.03, 0.03, 0.16, wood, 0, 0.13, 0, 10); sph(stamp, 0.06, wood, 0, 0.24, 0, 12);
  const STAMP_REST = V3(DESK.x + 0.85, DESK.y, DESK.z + 0.25);
  stamp.position.copy(STAMP_REST);
  /* optional cash stacks */
  if (cfg.showCash) {
    const green = std('#7FC27A', 0.7), band = std('#F5E6B8', 0.6);
    for (let i = 0; i < 6; i++) { const x = DESK.x - 0.8 + (i % 3) * 0.2, z = DESK.z + (i < 3 ? -0.1 : 0.15), hgt = 0.06 + (i % 2) * 0.04; box(S, 0.17, hgt, 0.08, green, x, DESK.y + hgt / 2, z); box(S, 0.03, hgt + 0.005, 0.085, band, x, DESK.y + hgt / 2, z, false); }
  }
  /* warm lights (live only while visible) */
  const spot = put(S, new THREE.SpotLight(0xffd9a0, 40, 18, 0.6, 0.6, 1.5), 0, CEIL - 0.3, 2); spot.target.position.copy(DESK); S.add(spot.target);
  put(S, new THREE.PointLight(0xffe2b8, 8, 20, 1.6), 0, 5, 4);
  let stampT = null;
  const room = {
    name, group: S, desk: DESK, chair,
    /** lift at t0, slam at t0 + 0.6 (imprint appears), back by t0 + 1.5 */
    stampAt(t0) { stampT = t0; world.sfxEvents.push({ t: t0 + 0.6, type: 'stamp', set: name }); return room; },
    resetStamp() { stampT = null; return room; },
    get impactTime() { return stampT == null ? null : stampT + 0.6; },
    attach: (o) => S.add(o),
  };
  world.registerSet(name, S, { outdoor: false, ceilingY: CEIL, fogMul: 0.3, shadow: { size: 12, center: [0, 0, -1] },
    onUpdate: (dt, t) => {
      const target = V3(DESK.x + 0.2, DESK.y, DESK.z + 0.02);
      stamp.scale.set(1, 1, 1);
      if (stampT == null || t < stampT) { stamp.position.copy(STAMP_REST); imprint.material.opacity = 0; return; }
      const u = t - stampT;
      if (u < 0.4) { const k = smoothstep(0, 1, u / 0.4); stamp.position.lerpVectors(STAMP_REST, target, k); stamp.position.y += 0.5 * k; }
      else if (u < 0.6) { const k = (u - 0.4) / 0.2; stamp.position.copy(target); stamp.position.y += 0.5 * (1 - k * k); }
      else if (u < 0.9) { stamp.position.copy(target); stamp.scale.set(1.08, 0.9, 1.08); }
      else { const k = smoothstep(0, 1, (u - 0.9) / 0.6); stamp.scale.set(1, 1, 1); stamp.position.lerpVectors(target, STAMP_REST, k); stamp.position.y += 0.3 * Math.sin(k * Math.PI); }
      if (u >= 0.9) stamp.scale.set(1, 1, 1);
      imprint.material.opacity = u >= 0.6 ? Math.min(1, (u - 0.6) * 12) : 0;
    } });
  return room;
}
/* ═══════════════════════ GAG STAGE (bright sunburst explainer stage) ═══════════════════════ */
export function buildGagStage(world, cfg = {}) {
  const name = cfg.name ?? 'gagStage', B = builder(world, name, cfg.seed);
  const S = new THREE.Group(); S.name = name; world.scene.add(S);
  const cols = cfg.burstColors ?? ['#FFD166', '#FFB84D'];
  const burst = canvasTex(1024, 1024, (g, w, h) => {
    g.fillStyle = cols[0]; g.fillRect(0, 0, w, h); g.fillStyle = cols[1];
    for (let i = 0; i < 24; i += 2) { const a0 = (i / 24) * Math.PI * 2, a1 = ((i + 1) / 24) * Math.PI * 2; g.beginPath(); g.moveTo(w / 2, h / 2); g.lineTo(w / 2 + Math.cos(a0) * w, h / 2 + Math.sin(a0) * w); g.lineTo(w / 2 + Math.cos(a1) * w, h / 2 + Math.sin(a1) * w); g.closePath(); g.fill(); }
    const gr = g.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w * 0.55); gr.addColorStop(0, 'rgba(255,255,240,0.85)'); gr.addColorStop(1, 'rgba(255,255,240,0)'); g.fillStyle = gr; g.fillRect(0, 0, w, h);
  });
  const back = put(S, new THREE.Mesh(new THREE.PlaneGeometry(44, 44), new THREE.MeshBasicMaterial({ map: burst, toneMapped: false, fog: false })), 0, 6, -9);
  place(S, new THREE.Mesh(new THREE.CylinderGeometry(10, 10.4, 0.3, 64), std(cfg.floorColor ?? '#FF7AA2', 0.6)), 0, -0.15, 0, false, true);
  box(S, 80, 0.1, 80, std('#FFE7B3', 0.9), 0, -0.36, 0, false);
  const SLOTS = cfg.slots ?? [[-4.5, 0, -2], [0, 0, -2.6], [4.5, 0, -2]];
  const items = {}, ped = [];
  SLOTS.forEach(([x, , z]) => { cyl(S, 0.85, 0.95, 1.0, std('#FFFFFF', 0.5), x, 0.5, z, 32); cyl(S, 0.95, 0.95, 0.08, std('#4D96FF', 0.5), x, 1.02, z, 32); B.solid({ type: 'cylinder', cx: x, cz: z, r: 0.95, topY: 1.06 }); ped.push(V3(x, 1.06, z)); });
  put(S, new THREE.PointLight(0xfff2d6, 14, 30, 1.4), 0, 7, 5);
  const addItem = (nm, obj, kind) => { const it = { obj, kind, showT: null, hideT: null, base: obj.scale.clone() }; obj.visible = false; items[nm] = it; return it; };
  const eob = (u) => { const s = 1.70158; return 1 + (s + 1) * Math.pow(u - 1, 3) + s * Math.pow(u - 1, 2); };
  const stage = {
    name, group: S, items, pedestals: ped,
    /** Put any Object3D on a pedestal (slot index or next free). Pops in on show(name, t0). */
    addPedestalProp(nm, obj, { slot = Object.keys(items).filter((k) => items[k].kind === 'prop').length % ped.length } = {}) {
      put(S, obj, ped[slot].x, ped[slot].y, ped[slot].z); return addItem(nm, obj, 'prop').obj;
    },
    /** Flip card: { title, bg, fg, drawIcon(g, w, h), slot | position:[x,y,z] } */
    addFlipCard(nm, { title = '', bg = '#4D96FF', fg = '#FFFFFF', drawIcon = null, slot, position } = {}) {
      const tex = canvasTex(512, 680, (g, w, h) => {
        g.fillStyle = bg; rr(g, 0, 0, w, h, 48); g.fill(); g.strokeStyle = fg; g.lineWidth = 14; rr(g, 22, 22, w - 44, h - 44, 34); g.stroke();
        g.fillStyle = fg; g.font = 'bold 64px Georgia, serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(title, w / 2, h - 110, w - 70);
        if (drawIcon) { g.save(); g.translate(w / 2, h * 0.42); drawIcon(g, w * 0.7, h * 0.5); g.restore(); }
      });
      const card = new THREE.Group(); const p = position ?? (slot != null ? [ped[slot].x, 3.3, ped[slot].z + 0.4] : [0, 3.3, -1.5]);
      put(S, card, p[0], p[1], p[2]);
      place(card, new THREE.Mesh(new THREE.PlaneGeometry(2.4, 3.2), new THREE.MeshStandardMaterial({ map: tex, roughness: 0.6, side: THREE.DoubleSide })), 0, 0, 0, true, false);
      const xg = put(card, new THREE.Group(), 0, 0, 0.05); xg.visible = false;
      for (const s of [1, -1]) box(xg, 2.6, 0.32, 0.06, glowMat('#E63946', 1.2), 0, 0, 0, false, false).rotation.z = s * 0.82;
      const it = addItem(nm, card, 'card'); it.x = xg; it.xT = null; return card;
    },
    /** Vertical meter: { title, labels: ['LOW', …, 'HIGH'], color } → meter.setLevel(level 0..1, t0, dur) */
    addMeter(nm, { title = '', labels = [], color = '#EF476F', position = [6.8, 0, -1.5] } = {}) {
      const g = put(S, new THREE.Group(), ...position), H = 4;
      box(g, 0.9, H + 0.3, 0.3, std('#FFFFFF', 0.5), 0, H / 2 + 0.15, 0);
      const fill = put(g, new THREE.Group(), 0, 0.2, 0.17); box(fill, 0.62, 1, 0.06, glowMat(color, 0.9), 0, 0.5, 0, false, false); fill.scale.y = 0.001;
      const lt = canvasTex(256, 1024, (c, w, h) => {
        c.fillStyle = '#2F2A44'; c.font = 'bold 40px Georgia, serif'; c.textAlign = 'left'; c.textBaseline = 'middle';
        labels.forEach((L, i) => c.fillText(L, 10, h - 40 - (i / Math.max(1, labels.length - 1)) * (h - 80), w - 20));
      });
      put(g, new THREE.Mesh(new THREE.PlaneGeometry(1.1, H), new THREE.MeshBasicMaterial({ map: lt, transparent: true, depthWrite: false })), 1.05, H / 2 + 0.2, 0.05);
      place(g, new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.55, 0.12), signMat(title, '#2F2A44', '#FFE8A3', 4)), 0, H + 0.75, 0, false);
      const it = addItem(nm, g, 'meter'); Object.assign(it, { fill, H, lv: { from: 0, to: 0, t0: 0, dur: 0.01 } });
      it.setLevel = (level, t0 = world.lastT ?? 0, dur = 0.6) => { it.lv = { from: it.value(t0), to: clamp(level, 0, 1), t0, dur: Math.max(0.01, dur) }; return it; };
      it.value = (t) => { const L = it.lv; return lerp(L.from, L.to, smoothstep(0, 1, (t - L.t0) / L.dur)); };
      return it;
    },
    show(nm, t0 = world.lastT ?? 0) { const it = items[nm]; it.showT = t0; it.hideT = null; return stage; },
    hide(nm, t0 = world.lastT ?? 0) { const it = items[nm]; if (it) it.hideT = t0; return stage; },
    hideAll() { for (const k in items) { items[k].showT = null; items[k].hideT = null; if (items[k].x) items[k].xT = null; } return stage; },
    /** Big red X slams onto a card at t0 (impact t0 + 0.25) */
    stampX(cardName, t0 = world.lastT ?? 0) { const it = items[cardName]; it.xT = t0; world.sfxEvents.push({ t: t0 + 0.25, type: 'stamp', set: name }); return stage; },
    attach: (o) => S.add(o),
  };
  world.registerSet(name, S, { outdoor: false, fogMul: 0.15, shadow: { size: 14, center: [0, 0, -1] },
    onUpdate: (dt, t) => {
      back.rotation.z = t * 0.05;
      for (const k in items) {
        const it = items[k], o = it.obj;
        let s = 0;
        if (it.showT != null && t >= it.showT) s = eob(clamp((t - it.showT) / 0.45, 0, 1));
        if (it.hideT != null && t >= it.hideT) s *= 1 - smoothstep(0, 1, (t - it.hideT) / 0.3);
        o.visible = s > 0.001;
        if (it.kind === 'card') { o.scale.setScalar(Math.max(s, 0.001)); o.rotation.y = it.showT != null ? (1 - clamp((t - it.showT) / 0.5, 0, 1)) * Math.PI * 0.5 : 0; o.position.y = 3.3 + Math.sin(t * 1.6 + o.position.x) * 0.06; }
        else o.scale.copy(it.base).multiplyScalar(Math.max(s, 0.001));
        if (it.kind === 'prop') o.rotation.y = t * 0.6;
        if (it.kind === 'meter') it.fill.scale.y = Math.max(0.001, it.value(t) * it.H);
        if (it.x) {
          const u = it.xT == null ? -1 : t - it.xT; it.x.visible = u >= 0;
          if (u >= 0) it.x.scale.setScalar(u < 0.25 ? lerp(2.6, 0.9, u / 0.25) : u < 0.4 ? lerp(0.9, 1, (u - 0.25) / 0.15) : 1);
        }
      }
    } });
  return stage;
}

