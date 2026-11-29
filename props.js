/**
 * props.js — Episode #1 assets: the 1919 Great Molasses Flood (Boston).
 * Story-specific. Builds ON TOP of core/engine.js + core/world.js (never edits them).
 *
 *   const street = buildStreetSet(world, { name: 'streetSet', gapSlot: { x0: -76, x1: -12, fence: false }, hasElTrain: true });
 *   const harbor = buildHarborSet(world, { name: 'harborSet' });
 *   const gag    = buildGagStage(world, { name: 'gagStage' });
 *   const P = installMolassesProps(world, { street, harbor, gag, seed: 1919 });
 *   P.setTankState('wrecked'); P.setFlood(true); P.burstAt(t0);  ·  per frame: P.updateProps(dt, t)
 *   resolveCamera(..., { hazards: [P.wave] })    // wave: userData.crestY 7.6, clearance 4.0, travels along world +x
 *
 * Every disaster / aftermath prop starts HIDDEN. Colliders of toggleable props are bound to their toggle group
 * (WorldPhysics dynamicObj → only active while that group is visible), so intact and wrecked Boston never mix.
 * Toggle groups sit at the origin, unrotated → collider coords below are world coords.
 * Hand props: origin = grip point, object extends along +Y (away from the hand). With equipProp grip 'hold'
 * (+Y → forward) sheets/faces point toward the viewer; with 'hang' (+Y → down) buckets hang upright.
 * Deterministic: mulberry32 only; every animation is a pure function of t (safe on dt === 0 prime frames).
 */
import * as THREE from 'three';
import { mulberry32, clamp, lerp, smoothstep, makeGlowSprite } from './engine.js';
import { makeCrate, makeTable, makeCar, SCALE } from './world.js';

/* ═══════════════════════ HELPERS ═══════════════════════ */
const put = (p, o, x, y, z) => { o.position.set(x, y, z); p.add(o); return o; };
const _mc = new Map();
function std(color, rough = 0.75, extra) {
  if (extra) return new THREE.MeshStandardMaterial({ color: new THREE.Color(color), roughness: rough, metalness: 0, ...extra });
  const k = color + '|' + rough;
  if (!_mc.has(k)) _mc.set(k, new THREE.MeshStandardMaterial({ color: new THREE.Color(color), roughness: rough, metalness: 0 }));
  return _mc.get(k);
}
const glow = (c, i = 1.4) => new THREE.MeshStandardMaterial({ color: new THREE.Color(c), emissive: new THREE.Color(c), emissiveIntensity: i, roughness: 0.4 });
function mesh(p, geo, m, x = 0, y = 0, z = 0, cast = true) { const o = new THREE.Mesh(geo, m); o.castShadow = cast; o.receiveShadow = true; return put(p, o, x, y, z); }
const box = (p, w, h, d, m, x, y, z, cast = true) => mesh(p, new THREE.BoxGeometry(w, h, d), m, x, y, z, cast);
const cyl = (p, rt, rb, h, m, x, y, z, seg = 16, cast = true) => mesh(p, new THREE.CylinderGeometry(rt, rb, h, seg), m, x, y, z, cast);
const sph = (p, r, m, x, y, z, seg = 12) => mesh(p, new THREE.SphereGeometry(r, seg, Math.max(6, (seg * 0.75) | 0)), m, x, y, z);
function tube(p, a, b, r, m, seg = 8) {
  const d = new THREE.Vector3().subVectors(b, a), len = d.length();
  const o = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, seg), m);
  o.position.copy(a).addScaledVector(d, 0.5); o.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.normalize()); o.castShadow = true; p.add(o); return o;
}
const V3 = (x, y, z) => new THREE.Vector3(x, y, z);
function rr(g, x, y, w, h, r) { g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); }
function canvasTex(w, h, draw) {
  const c = document.createElement('canvas'); c.width = w; c.height = h; draw(c.getContext('2d'), w, h);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8; return t;
}
const toggleGroup = (parent, name, visible = false) => { const g = new THREE.Group(); g.name = name; g.visible = visible; parent.add(g); return g; };
const easeOutBack = (u) => { const s = 1.70158; return 1 + (s + 1) * Math.pow(u - 1, 3) + s * Math.pow(u - 1, 2); };

/* ═══════════════════════ LIQUID MATERIALS (WET GLOSSY VISCOUS SHADING) ═══════════════════════ */
let _fluidBump = null;
function fluidBumpTex() {
  if (_fluidBump) return _fluidBump;
  const c = document.createElement('canvas'); c.width = 512; c.height = 512;
  const g = c.getContext('2d'), r = mulberry32(909);
  g.fillStyle = '#808080'; g.fillRect(0, 0, 512, 512);
  // Seamless wavy fluid currents & ripples
  for (let i = 0; i < 110; i++) {
    const x0 = r() * 512, y0 = r() * 512, len = 60 + r() * 140, amp = 8 + r() * 20, w = 4 + r() * 12;
    const bright = r() > 0.45 ? 185 + ((r() * 65) | 0) : 35 + ((r() * 55) | 0);
    g.strokeStyle = `rgba(${bright},${bright},${bright},0.35)`; g.lineWidth = w; g.lineCap = 'round';
    for (const ox of [-512, 0, 512]) for (const oy of [-512, 0, 512]) {
      g.beginPath(); g.moveTo(x0 + ox, y0 + oy);
      g.bezierCurveTo(x0 + ox + amp, y0 + oy + len * 0.33, x0 + ox - amp, y0 + oy + len * 0.66, x0 + ox, y0 + oy + len);
      g.stroke();
    }
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(3, 3); t.anisotropy = 8;
  return (_fluidBump = t);
}

function makeFluidStreakTex(kind = 'molasses') {
  const t = canvasTex(512, 512, (g, w, h) => {
    const r = mulberry32(kind === 'water' ? 303 : 707);
    g.fillStyle = kind === 'water' ? '#179BB5' : '#280F05';
    g.fillRect(0, 0, w, h);
    const cols = kind === 'water'
      ? ['rgba(185,250,255,0.42)', 'rgba(65,215,235,0.45)', 'rgba(10,95,125,0.50)', 'rgba(255,255,255,0.32)']
      : ['rgba(135,62,20,0.42)', 'rgba(92,38,12,0.52)', 'rgba(20,7,2,0.62)', 'rgba(175,88,32,0.24)'];
    for (let i = 0; i < 150; i++) {
      const x = r() * w, y = r() * h, len = 70 + r() * 170, sway = (r() - 0.5) * 44;
      g.strokeStyle = cols[(r() * cols.length) | 0];
      g.lineWidth = 3 + r() * 13; g.lineCap = 'round';
      for (const oy of [-h, 0, h]) {
        g.beginPath(); g.moveTo(x, y + oy);
        g.bezierCurveTo(x + sway, y + oy + len * 0.35, x - sway * 0.8, y + oy + len * 0.7, x, y + oy + len);
        g.stroke();
      }
    }
    // Fine glossy froth / highlight filaments
    for (let i = 0; i < 70; i++) {
      const x = r() * w, y = r() * h, len = 25 + r() * 65;
      g.strokeStyle = kind === 'water' ? 'rgba(255,255,255,0.45)' : 'rgba(210,122,55,0.18)';
      g.lineWidth = 1.5 + r() * 2.5;
      for (const oy of [-h, 0, h]) {
        g.beginPath(); g.moveTo(x, y + oy); g.lineTo(x + (r() - 0.5) * 14, y + oy + len); g.stroke();
      }
    }
  });
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(2.5, 2.5);
  return t;
}

let _molasses = null;
/** Wet, glossy dark mahogany-black syrup (clearcoat sheen, zero yellow glare). Shared by puddles, buckets, pancakes. */
export function getMolassesMaterial() {
  return (_molasses ??= new THREE.MeshPhysicalMaterial({
    color: new THREE.Color('#240D04'),
    roughness: 0.16,
    metalness: 0,
    clearcoat: 1.0,
    clearcoatRoughness: 0.12,
    reflectivity: 0.9,
    side: THREE.DoubleSide,
  }));
}
let _water = null;
const waterMat = () => (_water ??= new THREE.MeshPhysicalMaterial({
  color: new THREE.Color('#19B8CE'),
  roughness: 0.1,
  metalness: 0,
  clearcoat: 1.0,
  clearcoatRoughness: 0.08,
  emissive: new THREE.Color('#0B5E78'),
  emissiveIntensity: 0.22,
  side: THREE.DoubleSide,
}));
const steelMat = () => std('#8FA3B5', 0.55);
const rivetMat = () => std('#5E6E7E', 0.45);

/* clocks registered for ticking second hands */
const _clocks = [];
/* ═══════════════════════ HAND PROPS (origin = grip, extends +Y) ═══════════════════════ */
/** 0.38 × 0.28 blueprint. Grip at bottom-edge centre. Drawn upside-down on purpose (gag). grip: 'hold'. */
export function makeBlueprint({ upsideDown = true } = {}) {
  const tex = canvasTex(760, 560, (g, w, h) => {
    if (upsideDown) { g.translate(w, h); g.rotate(Math.PI); }
    g.fillStyle = '#1F5FBF'; g.fillRect(0, 0, w, h);
    g.strokeStyle = 'rgba(255,255,255,0.28)'; g.lineWidth = 2;
    for (let x = 0; x <= w; x += 38) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke(); }
    for (let y = 0; y <= h; y += 38) { g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke(); }
    g.strokeStyle = '#FFFFFF'; g.lineWidth = 5; g.strokeRect(16, 16, w - 32, h - 32);
    g.beginPath(); g.moveTo(250, 140); g.lineTo(250, 440); g.moveTo(510, 140); g.lineTo(510, 440); g.stroke();      // tank walls
    g.beginPath(); g.ellipse(380, 440, 130, 26, 0, 0, Math.PI); g.stroke();
    g.beginPath(); g.ellipse(380, 140, 130, 26, 0, 0, Math.PI * 2); g.stroke();
    g.beginPath(); g.moveTo(250, 140); g.quadraticCurveTo(380, 70, 510, 140); g.stroke();                          // dome
    g.setLineDash([10, 8]); for (let y = 200; y < 440; y += 60) { g.beginPath(); g.moveTo(250, y); g.lineTo(510, y); g.stroke(); } g.setLineDash([]);
    g.beginPath(); g.moveTo(580, 140); g.lineTo(580, 440); g.moveTo(565, 140); g.lineTo(595, 140); g.moveTo(565, 440); g.lineTo(595, 440); g.stroke();
    g.fillStyle = '#FFFFFF'; g.font = 'bold 34px Georgia, serif'; g.textAlign = 'center';
    g.save(); g.translate(625, 290); g.rotate(-Math.PI / 2); g.fillText('50 FT', 0, 0); g.restore();
    g.font = 'bold 38px Georgia, serif'; g.fillText('STORAGE TANK — PLAN', w / 2, 70);
    g.font = '24px Georgia, serif'; g.fillText('2,300,000 GAL · STEEL · RIVETED', w / 2, h - 44);
  });
  const g = new THREE.Group(); g.name = 'blueprint';
  const geo = new THREE.PlaneGeometry(0.38, 0.28); geo.translate(0, 0.14, 0); geo.rotateX(-Math.PI / 2);   // normal +Y, extends −Z
  const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ map: tex, roughness: 0.85, side: THREE.DoubleSide }));
  m.rotation.x = 0; g.add(m);
  /* after 'hold': +Y→forward (face to viewer), −Z→up */
  g.userData.grip = 'hold';
  return g;
}
/** Tin bucket 0.26 tall. Origin = top of wire handle. Modelled along +Y so grip 'hang' hangs it upright. */
export function makeBucket(withSyrup = true) {
  const g = new THREE.Group(); g.name = 'bucket';
  const tin = std('#C9D2DA', 0.4), H = 0.26, RIM = 0.17;
  const handle = new THREE.Mesh(new THREE.TorusGeometry(0.115, 0.005, 6, 20, Math.PI), std('#55606B', 0.4)); handle.rotation.z = Math.PI; handle.position.y = 0.115 + 0.002; g.add(handle);
  const body = new THREE.Mesh(new THREE.CylinderGeometry(0.105, 0.125, H, 24, 1, true), std('#C9D2DA', 0.4, { side: THREE.DoubleSide }));
  body.position.y = RIM + H / 2; body.castShadow = true; g.add(body);               // narrow end = bottom (far from grip)
  cyl(g, 0.105, 0.105, 0.01, tin, 0, RIM + H, 0, 24);
  const lip = new THREE.Mesh(new THREE.TorusGeometry(0.125, 0.008, 6, 24), tin); lip.rotation.x = Math.PI / 2; lip.position.y = RIM; g.add(lip);
  if (withSyrup) {
    const s = new THREE.Mesh(new THREE.CircleGeometry(0.12, 24), getMolassesMaterial()); s.rotation.x = Math.PI / 2; s.position.y = RIM + 0.03; g.add(s);
    for (let i = 0; i < 3; i++) { const d = sph(g, 0.012, getMolassesMaterial(), Math.cos(i * 2.1) * 0.124, RIM + 0.02 + i * 0.012, Math.sin(i * 2.1) * 0.124, 8); d.scale.set(1, 2.4, 1); }
  }
  g.userData.grip = 'hang';
  return g;
}
/** 1919 paintbrush, bristles 0.28 wide, dipped in brown paint. Origin = mid-handle grip. grip: 'hold'. */
export function makePaintBrush() {
  const g = new THREE.Group(); g.name = 'paintBrush';
  cyl(g, 0.014, 0.017, 0.24, std('#B5652B', 0.6), 0, 0.02, 0, 10);
  box(g, 0.29, 0.045, 0.04, std('#C8CDD3', 0.35), 0, 0.16, 0);
  box(g, 0.28, 0.06, 0.035, std('#E8D3A2', 0.9), 0, 0.21, 0);
  box(g, 0.285, 0.05, 0.038, std('#6B3A1E', 0.45), 0, 0.26, 0);
  for (let i = 0; i < 4; i++) { const d = sph(g, 0.012, std('#6B3A1E', 0.45), -0.11 + i * 0.07, 0.29, 0, 8); d.scale.set(1, 1.8, 1); }
  g.userData.grip = 'hold';
  return g;
}
/** Standing tin paint can (origin = floor centre) with brown drips. */
export function makePaintCan() {
  const g = new THREE.Group(); g.name = 'paintCan';
  cyl(g, 0.09, 0.09, 0.2, std('#D7DDE3', 0.4), 0, 0.1, 0, 24);
  const lbl = new THREE.Mesh(new THREE.CylinderGeometry(0.0905, 0.0905, 0.09, 24, 1, true), std('#E9C46A', 0.6)); lbl.position.y = 0.09; g.add(lbl);
  const paint = new THREE.Mesh(new THREE.CircleGeometry(0.085, 24), std('#6B3A1E', 0.4)); paint.rotation.x = -Math.PI / 2; paint.position.y = 0.198; g.add(paint);
  for (let i = 0; i < 5; i++) { const a = i * 1.3, d = sph(g, 0.012, std('#6B3A1E', 0.4), Math.cos(a) * 0.091, 0.17 - (i % 3) * 0.03, Math.sin(a) * 0.091, 8); d.scale.set(1, 3, 1); }
  const pool = new THREE.Mesh(new THREE.CircleGeometry(0.06, 16), std('#6B3A1E', 0.4)); pool.rotation.x = -Math.PI / 2; pool.position.set(0.1, 0.003, 0.03); g.add(pool);
  return g;
}
/** Brass clock fixed at 12:40 (origin = centre, face +Z, r 0.3). tick: animated second hand. */
export function makeClock1240({ radius = 0.3, tick = true } = {}) {
  const g = new THREE.Group(); g.name = 'clock1240';
  const brass = std('#D9A441', 0.32);
  const rim = mesh(g, new THREE.TorusGeometry(radius, radius * 0.09, 10, 48), brass); rim.position.z = 0.02;
  const back = cyl(g, radius, radius, 0.03, brass, 0, 0, -0.005, 48); back.rotation.x = Math.PI / 2;
  const face = mesh(g, new THREE.CircleGeometry(radius, 48), new THREE.MeshStandardMaterial({ roughness: 0.6, map: canvasTex(512, 512, (c, w, h) => {
    c.fillStyle = '#FFF8E6'; c.beginPath(); c.arc(w / 2, h / 2, w / 2, 0, Math.PI * 2); c.fill();
    c.fillStyle = '#2F2A44'; c.font = 'bold 54px Georgia, serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
    const R = ['XII', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI'];
    for (let i = 0; i < 12; i++) { const a = (i / 12) * Math.PI * 2; c.fillText(R[i], w / 2 + Math.sin(a) * 196, h / 2 - Math.cos(a) * 196); }
    for (let i = 0; i < 60; i++) { const a = (i / 60) * Math.PI * 2, r0 = i % 5 ? 240 : 228; c.fillRect(w / 2 + Math.sin(a) * r0 - 2, h / 2 - Math.cos(a) * r0 - 2, 4, 4); }
  }) }));
  face.position.z = 0.012;
  const hand = (len, wdt, angle, z, col) => {
    const p = new THREE.Group(); p.rotation.z = -angle; p.position.z = z; g.add(p);
    box(p, wdt, len, 0.008, std(col, 0.4), 0, len / 2 - len * 0.12, 0, false); return p;
  };
  hand(radius * 0.52, radius * 0.07, (20 / 360) * Math.PI * 2, 0.025, '#1E1E24');     // hour: 12:40 → 20°
  hand(radius * 0.78, radius * 0.045, (240 / 360) * Math.PI * 2, 0.032, '#1E1E24');    // minute: 240°
  const sec = hand(radius * 0.85, radius * 0.015, 0, 0.038, '#D7263D');
  sph(g, radius * 0.05, brass, 0, 0, 0.042, 10);
  if (tick) _clocks.push(sec);
  return g;
}
/** Billboard cards (origin = centre, face +Z, 1.6 × 1.0 m): 'sabotage' | 'ruler50' | 'speed35' | 'redX' */
export function makeCard(kind) {
  const W = 1024, H = 640;
  const tex = canvasTex(W, H, (g, w, h) => {
    const frame = (bg) => { g.fillStyle = bg; rr(g, 0, 0, w, h, 60); g.fill(); g.strokeStyle = '#FFFFFF'; g.lineWidth = 16; rr(g, 24, 24, w - 48, h - 48, 44); g.stroke(); };
    g.textAlign = 'center'; g.textBaseline = 'middle';
    if (kind === 'sabotage') {
      frame('#2F2A44');
      g.fillStyle = '#1E1E24'; g.beginPath(); g.arc(300, 360, 150, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#FFFFFF'; g.beginPath(); g.arc(250, 310, 34, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#6B7280'; g.fillRect(270, 180, 60, 50);
      g.strokeStyle = '#C8A26B'; g.lineWidth = 12; g.beginPath(); g.moveTo(300, 180); g.quadraticCurveTo(330, 120, 380, 130); g.stroke();
      g.fillStyle = '#FFD166'; for (let i = 0; i < 8; i++) { const a = (i / 8) * Math.PI * 2; g.beginPath(); g.moveTo(385, 128); g.lineTo(385 + Math.cos(a) * 46, 128 + Math.sin(a) * 46); g.lineTo(385 + Math.cos(a + 0.3) * 18, 128 + Math.sin(a + 0.3) * 18); g.fill(); }
      g.fillStyle = '#FFD166'; g.font = 'bold 128px Georgia, serif'; g.fillText('SABOTAGE?', 690, 330, 560);
    } else if (kind === 'ruler50') {
      frame('#1F6F8B');
      g.fillStyle = '#FFE08A'; g.fillRect(150, 70, 110, 500); g.strokeStyle = '#2F2A44'; g.lineWidth = 5; g.strokeRect(150, 70, 110, 500);
      for (let i = 0; i <= 50; i++) { const y = 570 - i * 10, L = i % 10 === 0 ? 70 : i % 5 === 0 ? 48 : 26; g.beginPath(); g.moveTo(150, y); g.lineTo(150 + L, y); g.stroke(); }
      g.fillStyle = '#2F2A44'; g.font = 'bold 30px Georgia, serif'; for (let i = 0; i <= 50; i += 10) g.fillText(String(i), 236, 570 - i * 10);
      g.fillStyle = '#FFFFFF'; g.font = 'bold 190px Georgia, serif'; g.fillText('50 FT', 640, 300);
      g.font = 'italic 48px Georgia, serif'; g.fillText('(15 m tall)', 640, 450);
    } else if (kind === 'speed35') {
      frame('#7B2CBF');
      const cx = 330, cy = 380, R = 230;
      g.fillStyle = '#FFF8E6'; g.beginPath(); g.arc(cx, cy, R, Math.PI, 0); g.fill(); g.strokeStyle = '#D9A441'; g.lineWidth = 18; g.stroke();
      g.fillStyle = '#2F2A44'; g.font = 'bold 34px Georgia, serif';
      for (let v = 0; v <= 40; v += 5) { const a = Math.PI + (v / 40) * Math.PI; g.fillText(String(v), cx + Math.cos(a) * (R - 50), cy + Math.sin(a) * (R - 50)); }
      const a = Math.PI + (35 / 40) * Math.PI; g.strokeStyle = '#E63946'; g.lineWidth = 14; g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx + Math.cos(a) * (R - 20), cy + Math.sin(a) * (R - 20)); g.stroke();
      g.fillStyle = '#E63946'; g.beginPath(); g.arc(cx, cy, 22, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#FFD166'; g.font = 'bold 150px Georgia, serif'; g.fillText('35', 770, 260); g.font = 'bold 96px Georgia, serif'; g.fillText('MPH', 770, 410);
    } else {
      g.clearRect(0, 0, w, h); g.lineCap = 'round';
      for (const [lw, col] of [[150, '#FFFFFF'], [110, '#E63946']]) { g.strokeStyle = col; g.lineWidth = lw; g.beginPath(); g.moveTo(290, 90); g.lineTo(734, 550); g.moveTo(734, 90); g.lineTo(290, 550); g.stroke(); }
    }
  });
  const m = new THREE.Mesh(new THREE.PlaneGeometry(1.6, 1.0), new THREE.MeshStandardMaterial({ map: tex, roughness: 0.6, transparent: kind === 'redX', side: THREE.DoubleSide }));
  const g = new THREE.Group(); g.name = 'card_' + kind; g.add(m); return g;
}
/** 7-stack of golden pancakes + butter + molasses topping; userData.pour drives the stream (setPancakePour). Origin = plate bottom. */
export function makePancakeStack() {
  const g = new THREE.Group(); g.name = 'pancakes'; const rnd = mulberry32(77);
  cyl(g, 0.46, 0.42, 0.04, std('#FFFFFF', 0.35), 0, 0.02, 0, 40);
  const cake = std('#E9A33C', 0.7), edge = std('#C77A26', 0.75), M = getMolassesMaterial();
  let y = 0.04;
  for (let i = 0; i < 7; i++) { const c = cyl(g, 0.34, 0.35, 0.06, cake, (rnd() - 0.5) * 0.03, y + 0.03, (rnd() - 0.5) * 0.03, 36); c.rotation.y = rnd(); cyl(g, 0.352, 0.352, 0.012, edge, c.position.x, y + 0.006, c.position.z, 36, false); y += 0.06; }
  const top = y;
  cyl(g, 0.3, 0.31, 0.02, M, 0, top + 0.01, 0, 36);
  for (let i = 0; i < 9; i++) { const a = (i / 9) * Math.PI * 2 + rnd() * 0.3, len = 0.08 + rnd() * 0.18; const d = cyl(g, 0.018, 0.012, len, M, Math.cos(a) * 0.335, top - len / 2, Math.sin(a) * 0.335, 8, false); sph(g, 0.02, M, d.position.x, top - len, d.position.z, 8); }
  const butter = box(g, 0.14, 0.06, 0.14, std('#FFE38A', 0.4), 0.02, top + 0.05, 0); butter.rotation.y = 0.5;
  const stream = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.03, 1, 12), M); stream.visible = false; g.add(stream);
  const drop = sph(g, 0.035, M, 0, top + 1.2, 0, 10); drop.visible = false;
  const jug = new THREE.Group(); put(g, jug, 0.15, top + 1.3, 0);
  cyl(jug, 0.09, 0.12, 0.26, std('#8C5A3C', 0.5), 0, 0.13, 0, 18); cyl(jug, 0.04, 0.05, 0.08, std('#8C5A3C', 0.5), 0, 0.3, 0, 12); jug.visible = false;
  g.userData = { top, stream, drop, jug, pourT: null, pourDur: 3 };
  return g;
}

/* ═══════════════════════ TANK LOT · INTACT TANK · PAINT PATCH · WRECK · RIVETS ═══════════════════════ */
const TANK = { x: -52, z: -27, r: 9, h: 15.2 };
function domeGeo(r, rise) { const g = new THREE.SphereGeometry(r, 48, 12, 0, Math.PI * 2, 0, Math.PI / 2); g.scale(1, rise / r, 1); return g; }
function buildTankLot(C) {
  const { S, phys, set, rnd } = C;
  /* lot dressing + iron fence (x −76…−28, z −12.2, 6 m gate at x −52) — permanent */
  const iron = std('#2F3B4A', 0.5);
  box(S, 48, 0.06, 0.4, std('#B9AFA3', 0.9), -52, 0.03, -12.2, false);
  for (const [a, b] of [[-76, -55], [-49, -28]]) {
    for (let x = a; x <= b + 1e-6; x += 0.5) { box(S, 0.05, 1.5, 0.05, iron, x, 0.75, -12.2, false); sph(S, 0.045, iron, x, 1.53, -12.2, 6); }
    for (const y of [1.35, 0.35]) box(S, b - a, 0.06, 0.06, iron, (a + b) / 2, y, -12.2, false);
    phys.addSolid({ set, type: 'box', min: [a, -12.32], max: [b, -12.08], topY: 1.55 });
  }
  for (const x of [-55, -49]) { box(S, 0.35, 2.0, 0.35, std('#B9AFA3', 0.9), x, 1.0, -12.2); phys.addSolid({ set, type: 'cylinder', cx: x, cz: -12.2, r: 0.25, topY: 2 }); }

  /* ── intact tank ── */
  const intact = toggleGroup(S, 'tankIntact', true);
  const T = put(intact, new THREE.Group(), TANK.x, 0, TANK.z);
  mesh(T, new THREE.CylinderGeometry(TANK.r, TANK.r, TANK.h, 64, 1, true), std('#9DB2C4', 0.55, { side: THREE.DoubleSide }), 0, TANK.h / 2, 0);
  mesh(T, domeGeo(TANK.r + 0.05, 2.2), std('#8FA6BA', 0.55), 0, TANK.h, 0);
  /* rivets: 7 rings + 24 vertical seams (instanced) */
  const rv = new THREE.SphereGeometry(0.045, 6, 4), N = 7 * 96 + 24 * 30;
  const im = new THREE.InstancedMesh(rv, rivetMat(), N); let k = 0; const mtx = new THREE.Matrix4();
  for (let ring = 0; ring < 7; ring++) for (let i = 0; i < 96; i++) { const a = (i / 96) * Math.PI * 2, y = 0.3 + ring * 2.45; mtx.makeTranslation(Math.sin(a) * (TANK.r + 0.02), y, Math.cos(a) * (TANK.r + 0.02)); im.setMatrixAt(k++, mtx); }
  for (let s = 0; s < 24; s++) for (let i = 0; i < 30; i++) { const a = (s / 24) * Math.PI * 2, y = 0.4 + i * 0.5; mtx.makeTranslation(Math.sin(a) * (TANK.r + 0.02), y, Math.cos(a) * (TANK.r + 0.02)); im.setMatrixAt(k++, mtx); }
  im.count = k; im.instanceMatrix.needsUpdate = true; T.add(im);
  /* banner on the front face (θ around +z) */
  const banner = canvasTex(2048, 300, (g, w, h) => {
    g.fillStyle = '#FFF4D6'; g.fillRect(0, 0, w, h); g.strokeStyle = '#B5523A'; g.lineWidth = 18; g.strokeRect(14, 14, w - 28, h - 28);
    g.fillStyle = '#2F2A44'; g.font = 'bold 170px Georgia, serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('PURITY DISTILLING CO.', w / 2, h / 2 + 8, w - 90);
  });
  mesh(T, new THREE.CylinderGeometry(TANK.r + 0.06, TANK.r + 0.06, 2.2, 48, 1, true, -0.75, 1.5), new THREE.MeshStandardMaterial({ map: banner, roughness: 0.7, side: THREE.DoubleSide }), 0, 10.6, 0, false);
  /* catwalk + railing + ladder */
  const walk = mesh(T, new THREE.TorusGeometry(TANK.r + 0.45, 0.12, 6, 64), steelMat(), 0, TANK.h - 0.1, 0); walk.rotation.x = Math.PI / 2; walk.scale.z = 0.3;
  const rail = mesh(T, new THREE.TorusGeometry(TANK.r + 0.8, 0.03, 6, 64), std('#2F3B4A', 0.5), 0, TANK.h + 0.9, 0, false); rail.rotation.x = Math.PI / 2;
  for (let i = 0; i < 36; i++) { const a = (i / 36) * Math.PI * 2; box(T, 0.04, 0.95, 0.04, std('#2F3B4A', 0.5), Math.sin(a) * (TANK.r + 0.8), TANK.h + 0.45, Math.cos(a) * (TANK.r + 0.8), false); }
  const la = 0.9, lx = Math.sin(la) * (TANK.r + 0.35), lz = Math.cos(la) * (TANK.r + 0.35), lad = put(T, new THREE.Group(), lx, 0, lz); lad.rotation.y = la;
  for (const s of [-0.25, 0.25]) box(lad, 0.05, TANK.h + 1, 0.05, std('#2F3B4A', 0.5), s, (TANK.h + 1) / 2, 0);
  for (let y = 0.4; y < TANK.h + 0.8; y += 0.35) box(lad, 0.5, 0.03, 0.03, std('#2F3B4A', 0.5), 0, y, 0, false);
  /* syrup leaks down the front seams (animated texture + sliding drips) */
  const leakTex = canvasTex(64, 256, (g, w, h) => { g.fillStyle = '#2A1107'; g.fillRect(0, 0, w, h); g.fillStyle = '#6E3212'; for (let y = 0; y < h; y += 32) g.fillRect(w * 0.35, y, w * 0.18, 14); });
  leakTex.wrapS = leakTex.wrapT = THREE.RepeatWrapping;
  const leaks = [];
  for (const [a, top] of [[-0.26, 8.0], [0.0, 5.6], [0.26, 9.2]]) {
    const len = top, tex = leakTex.clone(); tex.needsUpdate = true; tex.repeat.set(1, len / 2);
    const lg = put(T, new THREE.Group(), Math.sin(a) * (TANK.r + 0.035), 0, Math.cos(a) * (TANK.r + 0.035)); lg.rotation.y = a;
    const strip = new THREE.Mesh(new THREE.PlaneGeometry(0.16, len), new THREE.MeshPhysicalMaterial({ map: tex, roughness: 0.18, clearcoat: 1.0, transparent: true, opacity: 0.95 }));
    strip.position.y = len / 2; lg.add(strip);
    const drips = [0, 1, 2].map(() => { const d = sph(lg, 0.07, getMolassesMaterial(), 0, top, 0.03, 8); d.scale.set(1, 1.8, 0.6); return d; });
    leaks.push({ tex, drips, top, ph: rnd() * 3 });
  }
  /* puddle at the front base (+ shallow liquid) */
  const pud = mesh(T, new THREE.CircleGeometry(1, 40), getMolassesMaterial(), 0, 0.02, TANK.r + 1.6, false); pud.rotation.x = -Math.PI / 2; pud.scale.set(4.2, 1.8, 1);
  phys.addSolid({ set, type: 'cylinder', cx: TANK.x, cz: TANK.z, r: TANK.r + 0.1, topY: TANK.h + 2.3, dynamicObj: intact });
  phys.addLiquid({ set, type: 'box', min: [TANK.x - 4, TANK.z + TANK.r + 0.2], max: [TANK.x + 4, TANK.z + TANK.r + 3.2], surfaceY: 0.06, floorY: 0, viscosity: 4, ringColor: 0x5a2a10, dynamicObj: intact });

  /* paint patch (hidden): wet brown band + brush smears on the front wall */
  const patch = toggleGroup(T, 'paintPatch', false);
  const smearTex = canvasTex(1024, 256, (g, w, h) => {
    const r2 = mulberry32(19); g.clearRect(0, 0, w, h);
    for (let i = 0; i < 26; i++) { g.fillStyle = `rgba(${96 + (r2() * 20) | 0},${52 + (r2() * 12) | 0},${26 + (r2() * 8) | 0},${0.75 + r2() * 0.25})`; const y = 30 + r2() * 180; g.beginPath(); g.ellipse(80 + r2() * 860, y, 60 + r2() * 160, 10 + r2() * 18, (r2() - 0.5) * 0.3, 0, Math.PI * 2); g.fill(); }
    g.fillStyle = '#6B3A1E'; for (let i = 0; i < 18; i++) { const x = 60 + r2() * 900; g.fillRect(x, 150 + r2() * 40, 8, 40 + r2() * 60); }
  });
  mesh(patch, new THREE.CylinderGeometry(TANK.r + 0.04, TANK.r + 0.04, 0.9, 32, 1, true, -0.35, 0.5), std('#6B3A1E', 0.3, { side: THREE.DoubleSide }), 0, 1.6, 0, false);
  mesh(patch, new THREE.CylinderGeometry(TANK.r + 0.05, TANK.r + 0.05, 1.4, 32, 1, true, -0.5, 0.75), new THREE.MeshStandardMaterial({ map: smearTex, transparent: true, roughness: 0.3, depthWrite: false, side: THREE.DoubleSide }), 0, 1.5, 0, false);

  /* ── wreck (hidden) ── */
  const wreck = toggleGroup(S, 'tankWreck', false);
  const W = put(wreck, new THREE.Group(), TANK.x, 0, TANK.z);
  const stub = mesh(W, new THREE.CylinderGeometry(TANK.r, TANK.r, 1.1, 64, 1, true, 0.6, Math.PI * 1.55), std('#9DB2C4', 0.55, { side: THREE.DoubleSide }), 0, 0.55, 0);
  stub.rotation.y = Math.PI;
  for (let i = 0; i < 11; i++) {
    const a = (i / 11) * Math.PI * 2 + rnd() * 0.3, dist = TANK.r + 2 + rnd() * 6, len = 3 + rnd() * 3;
    const pg = put(W, new THREE.Group(), Math.sin(a) * dist, 0, Math.cos(a) * dist); pg.rotation.y = a + (rnd() - 0.5) * 0.8;
    const curl = mesh(pg, new THREE.CylinderGeometry(1.6 + rnd(), 1.6 + rnd(), len, 20, 1, true, 0, Math.PI * (0.7 + rnd() * 0.5)), std('#93A8BA', 0.55, { side: THREE.DoubleSide }), 0, 0, 0);
    curl.rotation.z = Math.PI / 2; const rr2 = curl.geometry.parameters.radiusTop; curl.position.y = rr2 * 0.55;
    phys.addSolid({ set, type: 'cylinder', cx: TANK.x + Math.sin(a) * dist, cz: TANK.z + Math.cos(a) * dist, r: Math.max(len * 0.42, rr2 * 0.9), topY: rr2 * 1.2, dynamicObj: wreck });
  }
  /* roof: tilted 16°, lowest rim resting on the ground at y 0.05 */
  const tilt = (16 * Math.PI) / 180, roofPivot = put(W, new THREE.Group(), 4, 0.05 + (TANK.r + 0.05) * Math.sin(tilt), 11);
  roofPivot.rotation.set(tilt, 0.5, 0);
  mesh(roofPivot, domeGeo(TANK.r + 0.05, 2.2), std('#8FA6BA', 0.55, { side: THREE.DoubleSide }));
  const rail2 = mesh(roofPivot, new THREE.TorusGeometry(TANK.r + 0.3, 0.05, 6, 48), std('#2F3B4A', 0.5)); rail2.rotation.x = Math.PI / 2;
  phys.addSolid({ set, type: 'cylinder', cx: TANK.x + 4, cz: TANK.z + 11, r: TANK.r * 0.9, topY: 2.2 + 2 * TANK.r * Math.sin(tilt), dynamicObj: wreck });
  const pool = mesh(W, new THREE.CircleGeometry(1, 48), getMolassesMaterial(), 0, 0.03, 4, false); pool.rotation.x = -Math.PI / 2; pool.scale.set(16, 12, 1);

  /* flying rivets (analytic ballistic, deterministic pool) */
  const rivetG = new THREE.Group(); rivetG.name = 'rivets'; rivetG.visible = false; S.add(rivetG);
  const rivets = [];
  for (let i = 0; i < 64; i++) {
    const a = (rnd() - 0.5) * 2.2, y = 1 + rnd() * 13, sp = 9 + rnd() * 14;
    const m = sph(rivetG, 0.07, rivetMat(), 0, 0, 0, 6);
    rivets.push({ m, p0: V3(TANK.x + Math.sin(a) * TANK.r, y, TANK.z + Math.cos(a) * TANK.r), v: V3(Math.sin(a) * sp, 2 + rnd() * 7, Math.cos(a) * sp), delay: rnd() * 0.35, spin: rnd() * 20 });
  }
  const st = { burstT: null, power: 1 };
  return {
    intact, wreck, patch, rivetG,
    setTankState(s) { const w = s === 'wrecked'; intact.visible = !w; wreck.visible = w; return this; },
    setPaintPatch(on) { patch.visible = !!on; return this; },
    popRivets(t0, power = 0.55) { st.burstT = t0; st.power = power; return this; },
    burstAt(t0) { st.burstT = t0; st.power = 1; return this; },
    clearRivets() { st.burstT = null; return this; },
    update(t) {
      for (const L of leaks) {
        L.tex.offset.y = -t * 0.35;
        L.drips.forEach((d, i) => { const u = ((t * 0.32 + L.ph + i / 3) % 1 + 1) % 1; d.position.y = L.top * (1 - u); d.visible = intact.visible; });
      }
      const u0 = st.burstT == null ? -1 : t - st.burstT;
      rivetG.visible = u0 >= 0 && u0 < 6;
      if (rivetG.visible) for (const r of rivets) {
        const u = Math.max(0, u0 - r.delay * st.power), vx = r.v.x * st.power, vz = r.v.z * st.power, vy = r.v.y * st.power;
        const tLand = (vy + Math.sqrt(vy * vy + 2 * 9.8 * Math.max(0, r.p0.y - 0.05))) / 9.8, uu = Math.min(u, tLand);
        r.m.position.set(r.p0.x + vx * uu, Math.max(0.05, r.p0.y + vy * uu - 4.9 * uu * uu), r.p0.z + vz * uu);
        r.m.rotation.set(uu * r.spin, uu * r.spin * 0.7, 0); r.m.visible = u0 >= r.delay * st.power;
      }
    },
  };
}

/* ═══════════════════════ REAL LIQUID BARREL WAVE + SPLASH TENDRILS ═══════════════════════
 * Parametric deforming grid mesh (NO rigid extrusion, NO chocolate-ball spheres):
 *  • Curving, undulating leading liquid tongue on the road (never a straight edge)
 *  • Multi-octave boiling swells rolling continuously up the back and over the curling lip
 *  • Glossy wet clearcoat + scrolling fluid-streak diffuse & bump maps + amber-caramel lip translucency
 *  • Velocity-aligned flying liquid teardrops/ribbons whipping off the crest + low basal churn apron
 */
const WAVE_CTRL = [
  [-18.0, 0.32], [-14.0, 0.95], [-10.0, 2.35], [-6.6, 4.75],
  [-3.8, 6.85],  [-1.9, 7.60],  [-0.55, 7.10], [-0.15, 5.85],
  [-0.95, 4.75], [-1.95, 3.20], [-1.65, 1.55], [-0.70, 0.48], [0.0, 0.03],
];
function buildWave(C) {
  const { S, rnd } = C;
  const WIDTH = 9.4, NU = 44, NV = 42;
  const wave = toggleGroup(S, 'molassesWave', false);
  wave.rotation.y = Math.PI / 2;                 // local +Z (travel) → world +X
  wave.position.set(-40, 0, -3.5);               // position = front line; spans z −8.2 … 1.2
  wave.userData.crestY = 7.6; wave.userData.clearance = 4.0;

  /* Sample smooth Catmull-Rom profile curve */
  const curve = new THREE.SplineCurve(WAVE_CTRL.map(([z, y]) => new THREE.Vector2(z, y)));
  const profZ = new Float32Array(NU + 1), profY = new Float32Array(NU + 1);
  for (let iu = 0; iu <= NU; iu++) {
    const pt = curve.getPoint(iu / NU);
    profZ[iu] = pt.x; profY[iu] = pt.y;
  }

  /* Build parametric grid geometry (with vertex colors for deep-trough → caramel-lip / seafoam gradient) */
  const vCount = (NU + 1) * (NV + 1);
  const posArr = new Float32Array(vCount * 3);
  const uvArr = new Float32Array(vCount * 2);
  const colArr = new Float32Array(vCount * 3);
  const idx = [];
  for (let iu = 0; iu <= NU; iu++) {
    const u = iu / NU;
    for (let iv = 0; iv <= NV; iv++) {
      const v = iv / NV, k = iu * (NV + 1) + iv;
      uvArr[2 * k] = v * 2.2;
      uvArr[2 * k + 1] = u * 3.0;
    }
  }
  for (let iu = 0; iu < NU; iu++) {
    for (let iv = 0; iv < NV; iv++) {
      const a = iu * (NV + 1) + iv, b = a + 1, c = (iu + 1) * (NV + 1) + iv, d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvArr, 2));
  geo.setAttribute('color', new THREE.BufferAttribute(colArr, 3));
  geo.setIndex(idx);

  /* Dual glossy liquid materials (molasses & turquoise water) with scrolling fluid streaks + bump */
  const bump = fluidBumpTex().clone(); bump.needsUpdate = true; bump.repeat.set(2.5, 3.0);
  const molMap = makeFluidStreakTex('molasses');
  const watMap = makeFluidStreakTex('water');
  const molWaveMat = new THREE.MeshPhysicalMaterial({
    map: molMap, bumpMap: bump, bumpScale: 0.22,
    vertexColors: true, roughness: 0.14, metalness: 0,
    clearcoat: 1.0, clearcoatRoughness: 0.1, reflectivity: 0.95,
    side: THREE.DoubleSide,
  });
  const watWaveMat = new THREE.MeshPhysicalMaterial({
    map: watMap, bumpMap: bump, bumpScale: 0.18,
    vertexColors: true, roughness: 0.09, metalness: 0,
    clearcoat: 1.0, clearcoatRoughness: 0.06, reflectivity: 0.95,
    emissive: new THREE.Color('#0B5E78'), emissiveIntensity: 0.18,
    side: THREE.DoubleSide,
  });

  const body = mesh(wave, geo, molWaveMat, 0, 0, 0, true);

  /* Leading churn / frothy surge apron hugging the irregular toe */
  const apronGeo = new THREE.PlaneGeometry(WIDTH * 0.98, 2.2, NV, 6);
  apronGeo.rotateX(-Math.PI / 2);
  const apronBase = Float32Array.from(apronGeo.attributes.position.array);
  const apronMolMat = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color('#5A260C'), roughness: 0.22, clearcoat: 0.85, clearcoatRoughness: 0.15,
    transparent: true, opacity: 0.88, depthWrite: false,
  });
  const apronWatMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color('#ECFFFF'), roughness: 0.35, transparent: true, opacity: 0.88, depthWrite: false,
  });
  const apron = mesh(wave, apronGeo, apronMolMat, 0, 0.04, -0.5, false);

  /* Dynamic velocity-aligned flying liquid teardrops / splash ribbons (NO static spheres!) */
  const dropGeo = new THREE.ConeGeometry(0.14, 0.85, 8, 1);
  dropGeo.translate(0, -0.1, 0);
  const dropMolMat = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color('#4E1F09'), roughness: 0.12, clearcoat: 1.0, clearcoatRoughness: 0.08,
  });
  const dropWatMat = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color('#DFFBFF'), roughness: 0.15, clearcoat: 1.0, clearcoatRoughness: 0.08,
  });
  const splashes = [];
  for (let i = 0; i < 28; i++) {
    const m = new THREE.Mesh(dropGeo, dropMolMat);
    m.castShadow = false;
    wave.add(m);
    splashes.push({
      m,
      x0: (rnd() - 0.5) * (WIDTH - 1.0),
      y0: 5.8 + rnd() * 1.6,
      z0: -1.1 + rnd() * 0.8,
      vx: (rnd() - 0.5) * 1.4,
      vy: 1.4 + rnd() * 3.2,
      vz: 2.2 + rnd() * 3.8,
      dur: 0.65 + rnd() * 0.55,
      ph: rnd(),
      sx: 0.55 + rnd() * 0.9,
      sy: 0.7 + rnd() * 1.15,
    });
  }

  /* Paint vertex colors per style (deep glossy dark troughs → warm translucent caramel / frothy white crest & toe) */
  const cDeep = new THREE.Color(), cMid = new THREE.Color(), cRim = new THREE.Color(), cTmp = new THREE.Color();
  function paintColors(sty) {
    if (sty === 'water') {
      cDeep.set('#4AC7DB'); cMid.set('#84E6F2'); cRim.set('#FFFFFF');
    } else {
      cDeep.set('#4D3224'); cMid.set('#825036'); cRim.set('#D68A52'); // multiplies with dark molMap → dark espresso body + rich amber-caramel lip
    }
    const cAttr = geo.attributes.color;
    for (let iu = 0; iu <= NU; iu++) {
      const u = iu / NU;
      // Crest lip (u ~ 0.54..0.74) and surging leading foam edge (u > 0.88) get translucent rim tint
      const lip = Math.exp(-Math.pow((u - 0.64) / 0.10, 2));
      const toe = smoothstep(0.84, 1.0, u);
      const rimAmt = clamp(lip * 0.85 + toe * 0.75, 0, 1);
      for (let iv = 0; iv <= NV; iv++) {
        const v = iv / NV, k = iu * (NV + 1) + iv;
        const streak = 0.5 + 0.5 * Math.sin(v * 23.0 + u * 7.0);
        cTmp.copy(cDeep).lerp(cMid, smoothstep(0.15, 0.55, u) * (0.65 + 0.35 * streak)).lerp(cRim, rimAmt);
        cAttr.setXYZ(k, cTmp.r, cTmp.g, cTmp.b);
      }
    }
    cAttr.needsUpdate = true;
  }

  const _vel = new THREE.Vector3(), _up = new THREE.Vector3(0, 1, 0);
  function deform(t) {
    const pAttr = geo.attributes.position;
    for (let iu = 0; iu <= NU; iu++) {
      const u = iu / NU, bz = profZ[iu], by = profY[iu];
      const crestMask = smoothstep(0.08, 0.45, u) * (1 - smoothstep(0.82, 1.0, u));
      const lipMask = Math.exp(-Math.pow((u - 0.65) / 0.11, 2));
      const toeMask = smoothstep(0.45, 1.0, u);
      const rollPhase = u * 13.0 - t * 5.4;

      for (let iv = 0; iv <= NV; iv++) {
        const v = iv / NV, k = iu * (NV + 1) + iv;
        const x = (v - 0.5) * WIDTH;
        // Soft natural taper at street edges (curbs) so sides curve down organically instead of cutting off flat
        const edgeEnv = 0.80 + 0.20 * Math.sin(v * Math.PI);
        const sideDrop = (iv === 0 || iv === NV) ? 0.0 : 1.0;

        // Curved, surging liquid front & sinuous wavy ridge
        const frontLobe = (0.85 * Math.sin(v * Math.PI) + 0.38 * Math.sin(v * 11.0 + t * 2.4) + 0.22 * Math.cos(v * 19.0 - t * 3.1)) * toeMask;
        const ridgeWave = (0.42 * Math.sin(v * 8.5 - t * 2.1) + 0.24 * Math.cos(v * 16.0 + t * 3.0)) * crestMask;
        const boilY = (0.28 * Math.sin(rollPhase + v * 7.5) + 0.16 * Math.cos(rollPhase * 1.6 - v * 13.0 + t * 1.7)) * crestMask;
        const boilZ = (0.32 * Math.cos(rollPhase + v * 6.0) + 0.18 * Math.sin(rollPhase * 1.8 + v * 12.0)) * (crestMask + lipMask * 0.6);
        const lipHeave = (0.35 * Math.sin(t * 3.8 + v * 10.5)) * lipMask;

        const y = Math.max(0.03, (by * edgeEnv + ridgeWave + boilY) * sideDrop);
        const z = bz - 1.15 + frontLobe + boilZ + lipHeave;
        pAttr.setXYZ(k, x, y, z);
      }
    }
    pAttr.needsUpdate = true;
    geo.computeVertexNormals();

    /* Match leading foam/churn apron to the irregular front tongue */
    const aAttr = apronGeo.attributes.position;
    for (let i = 0; i < aAttr.count; i++) {
      const bx = apronBase[3 * i], bz = apronBase[3 * i + 2];
      const v = clamp(bx / WIDTH + 0.5, 0, 1);
      const frontLobe = 0.85 * Math.sin(v * Math.PI) + 0.38 * Math.sin(v * 11.0 + t * 2.4) + 0.22 * Math.cos(v * 19.0 - t * 3.1);
      const frothH = 0.06 + 0.18 * (0.5 + 0.5 * Math.sin(v * 24.0 + t * 6.0 + bz * 3.0)) * (1 - Math.abs(bz) / 1.3);
      aAttr.setXYZ(i, bx, Math.max(0.03, frothH), bz - 0.55 + frontLobe);
    }
    aAttr.needsUpdate = true;
    apronGeo.computeVertexNormals();

    /* Scroll fluid textures & bump continuously forward over the barrel */
    molMap.offset.set(t * 0.08, -t * 0.85);
    watMap.offset.set(t * 0.12, -t * 1.15);
    bump.offset.set(-t * 0.06, -t * 0.9);

    /* Ballistic crest splash ribbons aligned to flight velocity */
    for (const sp of splashes) {
      const u = ((t / sp.dur + sp.ph) % 1 + 1) % 1;
      const dt = u * sp.dur;
      const px = sp.x0 + sp.vx * dt;
      const py = sp.y0 + sp.vy * dt - 5.2 * dt * dt;
      const pz = sp.z0 + sp.vz * dt;
      sp.m.visible = py > 0.12;
      if (!sp.m.visible) continue;
      sp.m.position.set(px, py, pz);
      _vel.set(sp.vx, sp.vy - 10.4 * dt, sp.vz).normalize();
      sp.m.quaternion.setFromUnitVectors(_up, _vel);
      const fade = Math.sin(Math.PI * u);
      sp.m.scale.set(sp.sx * (0.5 + 0.5 * fade), sp.sy * (0.7 + 0.9 * fade), sp.sx * (0.5 + 0.5 * fade));
    }
  }

  const run = { t0: null, x0: -40, speed: 15.6, x1: 40 };
  let style = 'molasses';
  paintColors('molasses');
  deform(0);

  return {
    wave,
    setWaveStyle(sty = 'molasses') {
      style = sty === 'water' ? 'water' : 'molasses';
      body.material = style === 'water' ? watWaveMat : molWaveMat;
      apron.material = style === 'water' ? apronWatMat : apronMolMat;
      const dm = style === 'water' ? dropWatMat : dropMolMat;
      for (const sp of splashes) sp.m.material = dm;
      paintColors(style);
      return this;
    },
    setWave(on) { wave.visible = !!on; return this; },
    setWaveFront(x) { run.t0 = null; wave.position.x = x; return this; },
    /** analytic run: front x = x0 + speed·(t − t0), clamped at x1 (35 mph ≈ 15.6 m/s) */
    runWave(t0, { x0 = -40, x1 = 40, speed = 15.6 } = {}) { Object.assign(run, { t0, x0, x1, speed }); wave.visible = true; return this; },
    update(t) {
      if (run.t0 != null) wave.position.x = t < run.t0 ? run.x0 : Math.min(run.x1, run.x0 + run.speed * (t - run.t0));
      if (!wave.visible) return;
      deform(t);
    },
  };
}

function buildFlood(C) {
  const { S, phys, set } = C;
  const flood = toggleGroup(S, 'floodPlane', false);
  const swirl = makeFluidStreakTex('molasses');
  swirl.repeat.set(16, 2.5);
  const bump = fluidBumpTex().clone(); bump.needsUpdate = true; bump.repeat.set(18, 3);
  const mat = new THREE.MeshPhysicalMaterial({
    map: swirl, bumpMap: bump, bumpScale: 0.14,
    color: new THREE.Color('#B88462'),
    roughness: 0.16, metalness: 0,
    clearcoat: 1.0, clearcoatRoughness: 0.12, reflectivity: 0.9,
  });
  const plane = mesh(flood, new THREE.PlaneGeometry(150, 18), mat, -15, 0.45, -3, false); plane.rotation.x = -Math.PI / 2;
  const liquid = phys.addLiquid({ set, type: 'box', min: [-90, -12], max: [60, 6], surfaceY: 0.45, floorY: 0, viscosity: 6, ringColor: 0x8a4820, dynamicObj: flood });
  return {
    flood, liquid,
    setFlood(on) { flood.visible = !!on; return this; },
    setFloodLevel(y) { plane.position.y = y; liquid.surfaceY = y; return this; },
    update(t) { swirl.offset.set(t * 0.02, t * 0.008); bump.offset.set(t * 0.015, -t * 0.006); },
  };
}

/* ═══════════════════════ ENGINE 31 FIREHOUSE ═══════════════════════ */
const FH = { x: -20, z: -12, w: 12, d: 12, h: 9.2 };
let _fhBrick = null;
const fhBrick = () => (_fhBrick ??= new THREE.MeshStandardMaterial({ roughness: 0.9, map: (() => { const t = canvasTex(256, 256, (g, w, h) => {
  const r = mulberry32(31); g.fillStyle = '#E8D5C4'; g.fillRect(0, 0, w, h);
  for (let y = 0; y < 8; y++) for (let x = -1; x < 5; x++) { g.fillStyle = ['#C8402F', '#D24A35', '#BF3B2C', '#D85840'][(r() * 4) | 0]; g.fillRect(x * 64 + (y % 2) * 32 + 2, y * 32 + 2, 60, 28); }
}); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(4, 3); return t; })() }));
function firehouseFront(withDoors, rnd) {
  const g = new THREE.Group(), AW = 2.3, AH = 2.6;
  const sh = new THREE.Shape(); sh.moveTo(-FH.w / 2, 0); sh.lineTo(FH.w / 2, 0); sh.lineTo(FH.w / 2, FH.h); sh.lineTo(-FH.w / 2, FH.h); sh.lineTo(-FH.w / 2, 0);
  const hole = new THREE.Path(); hole.moveTo(-AW, 0); hole.lineTo(AW, 0); hole.lineTo(AW, AH); hole.absarc(0, AH, AW, 0, Math.PI, false); hole.lineTo(-AW, 0); sh.holes.push(hole);
  const wallGeo = new THREE.ExtrudeGeometry(sh, { depth: 0.45, bevelEnabled: false }); wallGeo.translate(0, 0, -0.45);
  const uv = wallGeo.attributes.uv; for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) / 3, uv.getY(i) / 3);
  mesh(g, wallGeo, fhBrick());
  const stone = std('#F2E6CC', 0.8);
  const archTrim = mesh(g, new THREE.TorusGeometry(AW + 0.15, 0.18, 8, 32, Math.PI), stone, 0, AH, 0.05); archTrim.scale.z = 0.6;
  for (const s of [-1, 1]) box(g, 0.36, AH, 0.3, stone, s * (AW + 0.15), AH / 2, 0.05);
  box(g, 0.6, 0.7, 0.35, stone, 0, AH + AW + 0.2, 0.08);
  box(g, FH.w + 0.6, 0.45, 0.8, stone, 0, FH.h + 0.1, 0.2); box(g, FH.w + 0.3, 0.25, 0.4, stone, 0, FH.h - 0.45, 0.12);
  box(g, FH.w + 0.1, 0.25, 0.3, stone, 0, 5.7 - 0.85, 0.1);
  const sign = canvasTex(1024, 200, (c, w, h) => { c.fillStyle = '#1E1E24'; c.fillRect(0, 0, w, h); c.strokeStyle = '#FFD166'; c.lineWidth = 12; c.strokeRect(10, 10, w - 20, h - 20); c.fillStyle = '#FFD166'; c.font = 'bold 130px Georgia, serif'; c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText('ENGINE 31', w / 2, h / 2 + 6, w - 60); });
  box(g, 5.2, 1.0, 0.15, new THREE.MeshStandardMaterial({ map: sign, roughness: 0.55 }), 0, 5.75, 0.12);
  for (const x of [-3.6, 0, 3.6]) { box(g, 1.3, 1.7, 0.12, stone, x, 7.25, 0.04); box(g, 1.0, 1.4, 0.08, glow('#FFE2A8', 0.6), x, 7.25, 0.08, false); box(g, 1.5, 0.18, 0.3, stone, x, 6.35, 0.12); }
  for (const s of [-1, 1]) { box(g, 1.1, 2.0, 0.12, stone, s * 4.4, 1.8, 0.04); box(g, 0.8, 1.7, 0.08, std('#8EC3E8', 0.25), s * 4.4, 1.8, 0.08, false); }
  if (withDoors) {
    const doorTex = canvasTex(512, 512, (c, w, h) => { c.fillStyle = '#9C5B2E'; c.fillRect(0, 0, w, h); c.fillStyle = '#7A4421'; for (let x = 0; x < w; x += 32) c.fillRect(x, 0, 4, h); c.strokeStyle = '#5A3015'; c.lineWidth = 14; c.beginPath(); c.moveTo(w / 2, 0); c.lineTo(w / 2, h); c.stroke(); c.strokeRect(40, h * 0.55, w / 2 - 70, h * 0.35); c.strokeRect(w / 2 + 30, h * 0.55, w / 2 - 70, h * 0.35); c.fillStyle = '#FFE2A8'; c.fillRect(60, h * 0.18, w / 2 - 110, h * 0.22); c.fillRect(w / 2 + 50, h * 0.18, w / 2 - 110, h * 0.22); });
    const ds = new THREE.Shape(); ds.moveTo(-AW, 0); ds.lineTo(AW, 0); ds.lineTo(AW, AH); ds.absarc(0, AH, AW, 0, Math.PI, false); ds.lineTo(-AW, 0);
    const dg = new THREE.ShapeGeometry(ds, 24), duv = dg.attributes.uv, dp = dg.attributes.position;
    for (let i = 0; i < duv.count; i++) duv.setXY(i, (dp.getX(i) + AW) / (2 * AW), dp.getY(i) / (AH + AW));
    mesh(g, dg, new THREE.MeshStandardMaterial({ map: doorTex, roughness: 0.7, side: THREE.DoubleSide }), 0, 0, -0.25, false);
  }
  return g;
}
function buildFirehouse(C) {
  const { S, phys, set, rnd } = C;
  const intact = toggleGroup(S, 'firehouseIntact', true), collapsed = toggleGroup(S, 'firehouseCollapsed', false);
  const I = put(intact, new THREE.Group(), FH.x, 0, FH.z);
  I.add(firehouseFront(true, rnd));
  box(I, FH.w, FH.h, FH.d - 0.45, fhBrick(), 0, FH.h / 2, -0.45 - (FH.d - 0.45) / 2);
  box(I, FH.w + 0.2, 0.3, FH.d, std('#5A4A42', 0.7), 0, FH.h + 0.35, -FH.d / 2);
  cyl(I, 0.05, 0.05, 3, std('#C8CDD3', 0.4), 4.5, FH.h + 1.8, -1, 8);
  const flag = box(I, 1.1, 0.7, 0.02, std('#E63946', 0.7), 5.05, FH.h + 2.9, -1, false); flag.name = 'flag';
  phys.addSolid({ set, type: 'box', min: [FH.x - FH.w / 2, FH.z - FH.d], max: [FH.x + FH.w / 2, FH.z], topY: FH.h + 0.6, dynamicObj: intact });
  const K = put(collapsed, new THREE.Group(), FH.x, 0, FH.z);
  const lean = put(K, new THREE.Group(), 0, 0, 0); lean.rotation.set(0.17, 0, 0.06);
  lean.add(firehouseFront(false, rnd));
  const ds = put(lean, new THREE.Group(), 1.6, 2.4, 0.05); ds.rotation.set(0, -0.9, 0.12);
  box(ds, 2.2, 4.2, 0.12, std('#9C5B2E', 0.7), 1.1, 0, 0);
  box(K, FH.w - 0.4, 6, 0.2, std('#1E1414', 0.95), 0, 3, -6, false);
  box(K, 0.45, 6.2, FH.d - 1, fhBrick(), -FH.w / 2 + 0.22, 3.1, -FH.d / 2 - 0.3);
  box(K, 0.45, 4.0, FH.d - 1, fhBrick(), FH.w / 2 - 0.22, 2.0, -FH.d / 2 - 0.3);
  box(K, FH.w, 3.0, 0.45, fhBrick(), 0, 1.5, -FH.d + 0.3);
  const roofA = box(K, FH.w * 0.55, 0.25, FH.d - 1, std('#5A4A42', 0.7), -2.8, 4.4, -6); roofA.rotation.z = -0.42;
  const roofB = box(K, FH.w * 0.55, 0.25, FH.d - 1, std('#5A4A42', 0.7), 3.0, 3.3, -6.5); roofB.rotation.set(0.12, 0, 0.55);
  const timber = std('#8A5A30', 0.75);
  for (let i = 0; i < 9; i++) { const t = box(K, 0.22, 0.22, 3 + rnd() * 3, timber, (rnd() - 0.5) * 10, 3.5 + rnd() * 3, -2 - rnd() * 8); t.rotation.set((rnd() - 0.5) * 1.2, rnd() * 3, (rnd() - 0.5) * 1.4); }
  for (const s of [-1, 1]) for (let i = 0; i < 14; i++) { const b = box(K, 0.3 + rnd() * 0.5, 0.2 + rnd() * 0.3, 0.3 + rnd() * 0.4, fhBrick(), s * (4.3 + rnd() * 2.2), 0.15 + rnd() * 0.6, 0.6 + rnd() * 1.6); b.rotation.set(rnd(), rnd() * 3, rnd()); }
  phys.addSolid({ set, type: 'box', min: [FH.x - FH.w / 2, FH.z - FH.d], max: [FH.x + FH.w / 2, FH.z - 0.3], topY: 6.4, dynamicObj: collapsed });
  for (const s of [-1, 1]) phys.addSolid({ set, type: 'cylinder', cx: FH.x + s * 5.4, cz: FH.z + 1.4, r: 1.3, topY: 0.9, dynamicObj: collapsed });
  return {
    intact, collapsed, trappedSpot: V3(FH.x, 0.15, FH.z + 1),
    setFirehouse(s) { const c = s === 'collapsed'; intact.visible = !c; collapsed.visible = c; return this; },
    update(t) { const f = intact.getObjectByName('flag'); if (f) f.rotation.y = Math.sin(t * 3) * 0.25; },
  };
}

/* ═══════════════════════ STREET WRECKAGE + SCENT WISPS ═══════════════════════ */
function buildWreckage(C) {
  const { S, phys, set, rnd, seed } = C;
  const wreck = toggleGroup(S, 'wreckage', false), steel = std('#5E7FA8', 0.6), dark = std('#3E5574', 0.6);
  for (const [a, b] of [[V3(-40, 6.0, -5.8), V3(-34, 4.8, -5.8)], [V3(-34, 4.8, -5.8), V3(-28, 6.0, -5.8)]]) {
    const d = new THREE.Vector3().subVectors(b, a), seg = box(wreck, d.length(), 0.45, 3.2, steel, (a.x + b.x) / 2, (a.y + b.y) / 2, -5.8);
    seg.rotation.z = Math.atan2(d.y, d.x);
    for (const z of [-7.2, -4.4]) { const r = box(wreck, d.length(), 0.7, 0.2, dark, (a.x + b.x) / 2, (a.y + b.y) / 2 - 0.4, z); r.rotation.z = seg.rotation.z; }
  }
  tube(wreck, V3(-35, 0, -4.2), V3(-35.7, 2.8, -4.0), 0.2, steel, 10); tube(wreck, V3(-35.7, 2.8, -4.0), V3(-34.6, 4.8, -4.3), 0.2, steel, 10);
  phys.addSolid({ set, type: 'cylinder', cx: -35.3, cz: -4.1, r: 0.6, topY: 4.8, dynamicObj: wreck });
  const car = put(wreck, new THREE.Group(), -34, 5.0, -5.8); car.rotation.set(0.08, 0, 0.12);
  box(car, 14, 2.9, 2.6, std('#2E9E6A', 0.55), 0, 1.45, 0); box(car, 14.05, 0.5, 2.62, std('#FFF1C9', 0.7), 0, 1.9, 0, false); box(car, 14.2, 0.25, 2.8, std('#6B7A8F', 0.6), 0, 3.0, 0);
  for (let k = -5; k <= 5; k++) for (const s of [1, -1]) box(car, 0.8, 0.7, 0.04, std('#BFE3F2', 0.3), k * 1.2, 1.9, s * 1.32, false);
  const tc = makeCar('#E1AD01', seed + 31);
  tc.userData.driver.root.removeFromParent();
  tc.traverse((o) => { if (o.isSprite || (o.isMesh && o.geometry?.type === 'PlaneGeometry')) o.visible = false; });
  const yaw = put(wreck, new THREE.Group(), -24, 0.86, -4.6); yaw.rotation.y = 0.45; yaw.add(tc); tc.rotation.x = Math.PI / 2;
  phys.addSolid({ set, type: 'cylinder', cx: -24, cz: -4.6, r: 1.9, topY: 1.75, dynamicObj: wreck });
  const sf = put(wreck, new THREE.Group(), -68, 0, -15.5); sf.rotation.set(-0.32, 0.25, 0.05);
  const wood = std('#C98A4B', 0.75), trim = std('#FFF4D6', 0.7);
  box(sf, 6.5, 5.2, 0.25, wood, 0, 2.6, 0); box(sf, 3.6, 2.4, 0.1, std('#20262E', 0.6), -1, 1.8, 0.14, false); box(sf, 1.1, 2.4, 0.1, std('#5A3423', 0.7), 2.1, 1.2, 0.14, false);
  for (const [w2, y] of [[6.8, 5.25], [6.6, 3.3]]) box(sf, w2, 0.2, 0.35, trim, 0, y, 0.12);
  const sgn = canvasTex(768, 128, (c, w, h) => { c.fillStyle = '#264653'; c.fillRect(0, 0, w, h); c.fillStyle = '#FFE8A3'; c.font = 'bold 84px Georgia, serif'; c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText('DRY GOODS', w / 2, h / 2 + 4); });
  box(sf, 5, 0.8, 0.1, new THREE.MeshStandardMaterial({ map: sgn, roughness: 0.6 }), 0, 4.2, 0.2);
  phys.addSolid({ set, type: 'box', min: [-71.5, -17.5], max: [-64.5, -14.8], topY: 4.5, dynamicObj: wreck });
  for (let i = 0; i < 22; i++) { const b = box(wreck, 1.2 + rnd() * 1.8, 0.06, 0.22, std('#B07A48', 0.8), -60 + rnd() * 50, 0.18 + rnd() * 0.04, -11 + rnd() * 10.5, false); b.rotation.set(0, rnd() * 3.1, (rnd() - 0.5) * 0.08); }
  return { wreck, setWreckage(on) { wreck.visible = !!on; return this; } };
}
function buildWisps(C) {
  const { S, rnd } = C;
  const wisps = toggleGroup(S, 'scentWisps', false);
  const fade = canvasTex(64, 256, (g, w, h) => { const gr = g.createLinearGradient(0, 0, 0, h); gr.addColorStop(0, 'rgba(255,255,255,0)'); gr.addColorStop(0.5, 'rgba(255,255,255,1)'); gr.addColorStop(1, 'rgba(255,255,255,0)'); g.fillStyle = gr; g.fillRect(0, 0, w, h); });
  const list = [];
  for (let i = 0; i < 8; i++) {
    const geo = new THREE.PlaneGeometry(0.32, 0.75, 1, 16), base = Float32Array.from(geo.attributes.position.array);
    const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: '#FFB347', map: fade, transparent: true, opacity: 0.22, depthWrite: false, side: THREE.DoubleSide, toneMapped: false }));
    put(wisps, m, -12 + i * 3.3 + (rnd() - 0.5), 1.5, 2 + rnd() * 2); m.renderOrder = 5;
    list.push({ m, base, ph: rnd() * 6, x0: m.position.x });
  }
  return {
    wisps, setScentWisps(on) { wisps.visible = !!on; return this; },
    update(t) {
      if (!wisps.visible) return;
      for (const w of list) {
        const u = (((t * 0.12 + w.ph / 6) % 1) + 1) % 1;
        w.m.position.y = 1.5 + u * 0.7; w.m.material.opacity = 0.22 * Math.sin(Math.PI * u);
        w.m.position.x = w.x0 + Math.sin(t * 0.5 + w.ph) * 0.3; w.m.rotation.y = Math.sin(t * 0.3 + w.ph) * 0.4;
        const p = w.m.geometry.attributes.position;
        for (let j = 0; j < p.count; j++) { const y0 = w.base[3 * j + 1]; p.setX(j, w.base[3 * j] + Math.sin(y0 * 7 + t * 2.2 + w.ph) * 0.07); p.setZ(j, Math.cos(y0 * 5 + t * 1.7 + w.ph) * 0.05); }
        p.needsUpdate = true;
      }
    },
  };
}

/* ═══════════════════════ HARBOR CARD TABLE ═══════════════════════ */
function buildCardTable(harbor, world, rnd) {
  const H = harbor.group, set = harbor.name, phys = world.physics, X = -8, Z = 4.2;
  const table = put(H, makeTable(1.1, 0.9), X, 0, Z);
  phys.addSolid({ set, type: 'box', cx: X, cz: Z, hx: 0.56, hz: 0.46, topY: SCALE.table });
  const seats = [];
  for (const s of [-1, 1]) {
    const c = put(H, makeCrate(0.5, SCALE.seat), X + s * 0.95, 0, Z); c.rotation.y = (rnd() - 0.5) * 0.3; seats.push(c);
    phys.addSolid({ set, type: 'box', cx: X + s * 0.95, cz: Z, hx: 0.27, hz: 0.27, topY: SCALE.seat });
  }
  const back = canvasTex(64, 90, (g, w, h) => { g.fillStyle = '#FFFFFF'; rr(g, 0, 0, w, h, 8); g.fill(); g.fillStyle = '#C8102E'; rr(g, 5, 5, w - 10, h - 10, 5); g.fill(); g.strokeStyle = '#FFFFFF'; g.lineWidth = 2; for (let i = -h; i < w + h; i += 9) { g.beginPath(); g.moveTo(i, 5); g.lineTo(i + h, h - 5); g.stroke(); } });
  const face = (pip, red) => canvasTex(64, 90, (g, w, h) => { g.fillStyle = '#FFFFFF'; rr(g, 0, 0, w, h, 8); g.fill(); g.fillStyle = red ? '#C8102E' : '#1E1E24'; g.font = 'bold 30px Georgia, serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(pip, w / 2, h / 2); g.font = 'bold 16px Georgia, serif'; g.fillText(pip, 12, 14); });
  const faces = [face('A♠', false), face('K♥', true), face('7♦', true), face('Q♣', false)];
  for (let i = 0; i < 11; i++) {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(0.063, 0.088), new THREE.MeshStandardMaterial({ map: i < 4 ? faces[i] : back, roughness: 0.6 }));
    m.rotation.set(-Math.PI / 2, 0, rnd() * 6.28); put(H, m, X + (rnd() - 0.5) * 0.7, SCALE.table + 0.002 + i * 0.0004, Z + (rnd() - 0.5) * 0.5);
  }
  for (let i = 0; i < 5; i++) cyl(H, 0.012, 0.012, 0.004, std('#D9A441', 0.35), X + 0.32, SCALE.table + 0.002 + i * 0.004, Z - 0.15, 12, false);
  return { table, seats, seatSpots: seats.map((c) => ({ x: c.position.x, z: c.position.z, seatHeight: SCALE.seat })) };
}

/* ═══════════════════════ GAG STAGE ICONS ═══════════════════════ */
const ICONS = {
  monster(g, w, h) {
    g.fillStyle = '#3FB54A';
    g.beginPath(); g.moveTo(-w * 0.32, h * 0.45); g.lineTo(-w * 0.28, -h * 0.05); g.quadraticCurveTo(-w * 0.25, -h * 0.42, w * 0.02, -h * 0.42); g.quadraticCurveTo(w * 0.3, -h * 0.4, w * 0.28, -h * 0.05); g.lineTo(w * 0.34, h * 0.45); g.closePath(); g.fill();
    g.beginPath(); g.moveTo(w * 0.28, h * 0.25); g.quadraticCurveTo(w * 0.5, h * 0.3, w * 0.48, h * 0.05); g.lineTo(w * 0.4, h * 0.35); g.fill();
    g.fillStyle = '#2D8A3A'; for (let i = 0; i < 5; i++) { const x = -w * 0.2 + i * w * 0.1, y = -h * 0.42 + Math.abs(i - 2) * h * 0.04; g.beginPath(); g.moveTo(x - 18, y + 6); g.lineTo(x, y - 34); g.lineTo(x + 18, y + 6); g.fill(); }
    g.fillStyle = '#FFFFFF'; for (const x of [-0.1, 0.1]) { g.beginPath(); g.arc(x * w, -h * 0.2, 22, 0, Math.PI * 2); g.fill(); }
    g.fillStyle = '#1E1E24'; for (const x of [-0.1, 0.1]) { g.beginPath(); g.arc(x * w + 5, -h * 0.19, 10, 0, Math.PI * 2); g.fill(); }
    g.fillStyle = '#FFFFFF'; g.fillRect(-w * 0.12, -h * 0.05, w * 0.24, 16); g.fillStyle = '#1E1E24'; for (let i = 0; i < 6; i++) g.fillRect(-w * 0.12 + i * w * 0.045, -h * 0.05, 3, 16);
  },
  hurricane(g, w, h) {
    g.lineCap = 'round';
    for (let k = 0; k < 3; k++) {
      g.strokeStyle = ['#FFFFFF', '#BDE8FF', '#7FD1FF'][k]; g.lineWidth = 26 - k * 6; g.beginPath();
      for (let a = 0; a < Math.PI * 4.2; a += 0.08) { const r = 10 + a * (w * 0.032), x = Math.cos(a + k * 2.1) * r, y = Math.sin(a + k * 2.1) * r * 0.9; a === 0 ? g.moveTo(x, y) : g.lineTo(x, y); }
      g.stroke();
    }
    g.fillStyle = '#FFFFFF'; g.beginPath(); g.arc(0, 0, 16, 0, Math.PI * 2); g.fill();
  },
  molasses(g, w, h) {
    g.fillStyle = '#8C5A3C';
    g.beginPath(); g.moveTo(-w * 0.18, -h * 0.3); g.lineTo(w * 0.18, -h * 0.3); g.quadraticCurveTo(w * 0.34, -h * 0.1, w * 0.3, h * 0.38); g.lineTo(-w * 0.3, h * 0.38); g.quadraticCurveTo(-w * 0.34, -h * 0.1, -w * 0.18, -h * 0.3); g.fill();
    g.fillRect(-w * 0.09, -h * 0.44, w * 0.18, h * 0.16);
    g.strokeStyle = '#8C5A3C'; g.lineWidth = 22; g.beginPath(); g.arc(w * 0.3, -h * 0.02, w * 0.12, -1.2, 1.2); g.stroke();
    g.fillStyle = '#FFF4D6'; g.fillRect(-w * 0.2, -h * 0.06, w * 0.4, h * 0.16); g.fillStyle = '#2F2A44'; g.font = 'bold 34px Georgia, serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('MOLASSES', 0, h * 0.02, w * 0.36);
    g.fillStyle = '#2A1107';
    g.beginPath(); g.moveTo(-w * 0.12, -h * 0.44); g.quadraticCurveTo(-w * 0.2, -h * 0.25, -w * 0.15, -h * 0.05); g.quadraticCurveTo(-w * 0.12, h * 0.05, -w * 0.08, -h * 0.05); g.quadraticCurveTo(-w * 0.06, -h * 0.3, w * 0.0, -h * 0.44); g.fill();
    g.beginPath(); g.ellipse(0, h * 0.44, w * 0.45, h * 0.06, 0, 0, Math.PI * 2); g.fill();
    for (const x of [-0.2, 0.05, 0.22]) { g.beginPath(); g.ellipse(x * w, h * 0.38, 14, 34, 0, 0, Math.PI * 2); g.fill(); }
  },
};
function buildGag(gag) {
  const pancakes = gag.addPedestalProp('pancakes', makePancakeStack());
  gag.addFlipCard('monster', { title: 'MONSTER?', bg: '#7B2CBF', drawIcon: ICONS.monster, slot: 0 });
  gag.addFlipCard('hurricane', { title: 'HURRICANE?', bg: '#1F6F8B', drawIcon: ICONS.hurricane, slot: 1 });
  gag.addFlipCard('molasses', { title: 'MOLASSES!', bg: '#E9A33C', drawIcon: ICONS.molasses, slot: 2 });
  const meter = gag.addMeter('syrupMeter', { title: 'SYRUP-O-METER', labels: ['DRIZZLE', 'WAFFLE', 'STICKY', 'FLOOD!'], color: '#4A1B0A' });
  return {
    pancakes, meter,
    setPancakePour(t0, dur = 3) { pancakes.userData.pourT = t0; pancakes.userData.pourDur = dur; return this; },
    update(t) {
      const U = pancakes.userData, u = U.pourT == null ? -1 : t - U.pourT, on = u >= 0 && u < U.pourDur + 0.6;
      U.jug.visible = on; U.stream.visible = on && u < U.pourDur; U.drop.visible = on && u >= U.pourDur;
      if (!on) return;
      const spoutY = U.top + 1.25, tipK = smoothstep(0, 1, Math.min(u, 0.4) / 0.4) * (u < U.pourDur ? 1 : 1 - smoothstep(0, 1, (u - U.pourDur) / 0.5));
      U.jug.rotation.z = 1.9 * tipK;
      const len = (spoutY - U.top) * clamp(u / 0.4, 0, 1);
      U.stream.scale.set(1 + 0.12 * Math.sin(t * 9), Math.max(0.001, len), 1 + 0.12 * Math.sin(t * 9));
      U.stream.position.set(0.02, spoutY - len / 2, 0);
      if (U.drop.visible) { const k = ((u - U.pourDur) * 1.6) % 1; U.drop.position.set(0.02, spoutY - k * (spoutY - U.top), 0); }
    },
  };
}

/* ═══════════════════════ INSTALL ═══════════════════════ */
export function installMolassesProps(world, { street, harbor = null, gag = null, seed = 1919 } = {}) {
  if (!street) throw new Error('installMolassesProps: street set required');
  const rnd = mulberry32(seed >>> 0);
  const C = { world, street, S: street.group, phys: world.physics, set: street.name, rnd, seed };
  const tank = buildTankLot(C), wv = buildWave(C), fl = buildFlood(C), fh = buildFirehouse(C), wr = buildWreckage(C), ws = buildWisps(C);
  const table = harbor ? buildCardTable(harbor, world, rnd) : null;
  const gg = gag ? buildGag(gag) : null;
  const clockTick = (t) => { const a = (Math.floor(t) % 60) / 60 * Math.PI * 2; for (const s of _clocks) s.rotation.z = -a; };
  const P = {
    /* landmarks / hazards */
    tankIntact: tank.intact, tankWreck: tank.wreck, paintPatch: tank.patch, rivets: tank.rivetG,
    wave: wv.wave, floodPlane: fl.flood, floodLiquid: fl.liquid,
    firehouseIntact: fh.intact, firehouseCollapsed: fh.collapsed, trappedSpot: fh.trappedSpot,
    wreckage: wr.wreck, scentWisps: ws.wisps,
    cardTable: table, pancakes: gg?.pancakes ?? null, syrupMeter: gg?.meter ?? null,
    TANK: { ...TANK }, FIREHOUSE: { ...FH },
    /* toggles */
    setTankState: (s) => (tank.setTankState(s), P), setPaintPatch: (on) => (tank.setPaintPatch(on), P),
    popRivets: (t0, power) => (tank.popRivets(t0, power), P), burstAt: (t0) => (tank.burstAt(t0), P), clearRivets: () => (tank.clearRivets(), P),
    setWaveStyle: (s) => (wv.setWaveStyle(s), P), setWave: (on) => (wv.setWave(on), P), setWaveFront: (x) => (wv.setWaveFront(x), P), runWave: (t0, o) => (wv.runWave(t0, o), P),
    setFlood: (on) => (fl.setFlood(on), P), setFloodLevel: (y) => (fl.setFloodLevel(y), P),
    setFirehouse: (s) => (fh.setFirehouse(s), P), setWreckage: (on) => (wr.setWreckage(on), P), setScentWisps: (on) => (ws.setScentWisps(on), P),
    setPancakePour: (t0, dur) => (gg?.setPancakePour(t0, dur), P),
    /** Intact, sunny-day Boston: every disaster/aftermath prop hidden, colliders off. Call in shot.enter. */
    resetIntact() {
      tank.setTankState('intact'); tank.setPaintPatch(false); tank.clearRivets();
      wv.setWave(false); wv.setWaveFront(-40); wv.setWaveStyle('molasses'); fl.setFlood(false); fl.setFloodLevel(0.45);
      fh.setFirehouse('intact'); wr.setWreckage(false); ws.setScentWisps(false);
      if (gg) gg.pancakes.userData.pourT = null;
      return P;
    },
    /** Aftermath preset: wrecked tank, collapsed firehouse, wreckage, flood on. */
    setAftermath(flood = true) { tank.setTankState('wrecked'); fh.setFirehouse('collapsed'); wr.setWreckage(true); fl.setFlood(flood); wv.setWave(false); return P; },
    /** Pure function of t — safe on dt === 0 prime frames. */
    updateProps(dt, t) {
      tank.update(t); wv.update(t); fl.update(t); fh.update(t); ws.update(t); gg?.update(t); clockTick(t);
    },
  };
  return P.resetIntact();
}
