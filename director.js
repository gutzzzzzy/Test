/**
 * director.js — Reusable Shot, Timeline, Camera Glide & Contact-Sheet Engine
 * Story-agnostic. Pairs with engine.js (WorldPhysics, Cast, PuffSystem, resolveCamera) and world.js.
 *
 * Determinism contract (shard-safe):
 *  • Time is an integer frame grid: frame f ↔ t = f / fps. Every step uses dt = 1/fps exactly.
 *  • Entering a shot = exit(prev) → set/mood/clear → enter(ctx, tEnter) → one PRIME step (dt = 0)
 *    at the shot's first grid frame. The prime consumes PearFolk pose snaps + coat cold-settles.
 *  • A seek replays from the shot's first grid frame, so frame N renders identically whether it was
 *    reached sequentially or by a shard jumping straight to it.
 *  • shot.enter must fully establish its state (placeAt, setAction(..., { cut: true }), props, liquids).
 *    shot.exit is cleanup only — a shard never runs the previous shot's exit.
 */
import * as THREE from 'three';
import { clamp, lerp, smoothstep, resolveCamera } from './engine.js';

const _pos = new THREE.Vector3();
const _p0 = new THREE.Vector3();
const _p1 = new THREE.Vector3();
const _l0 = new THREE.Vector3();
const _l1 = new THREE.Vector3();
const _look = new THREE.Vector3();

function toVec3(v, out) {
  if (!v) return out.set(0, 1.4, 0);
  if (v.isVector3) return out.copy(v);
  if (Array.isArray(v)) return out.set(v[0], v[1], v[2]);
  if (v.head && v.head.isObject3D) return v.head.getWorldPosition(out);   // PearFolk
  if (v.isObject3D) return v.getWorldPosition(out);
  if (v.root && v.root.isObject3D) return v.root.getWorldPosition(out);
  return out.set(v.x ?? 0, v.y ?? 0, v.z ?? 0);
}

const EASINGS = {
  linear: (u) => u,
  smooth: (u) => smoothstep(0, 1, u),
  out: (u) => 1 - Math.pow(1 - u, 3),
  in: (u) => u * u * u,
  inOut: (u) => (u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2),
};

export function createDirector({
  scene,
  camera,
  renderer,
  cast,
  puffs = null,
  physics = null,
  world = null,
  hazards = [],
  fps = 30,
  defaultMood = null,     // applied when a shot has no mood → no lighting leaks between shards
  extraCtx = {},
} = {}) {
  const fixedDt = 1 / fps;
  let shots = [];
  let activeShot = null;
  let activeSet = null;
  let currentFrame = null;

  const ctx = {
    scene,
    camera,
    renderer,
    cast,
    puffs,
    physics,
    world,
    hazards,
    fps,
    ...extraCtx,
    get activeSet() { return activeSet; },
  };

  const frameOf = (t) => Math.round(t * fps);
  const timeOf = (f) => f / fps;
  /** first grid frame inside a shot */
  const firstFrame = (shot) => Math.ceil(shot.start * fps - 1e-6);

  function loadShots(list) {
    shots = list.map((s, idx) => ({
      id: s.id ?? `shot_${String(idx + 1).padStart(2, '0')}`,
      moodBlend: 0,
      indoorCeilingY: null,
      ...s,
    }));
    shots.sort((a, b) => a.start - b.start);
    activeShot = null;
    currentFrame = null;
    return api;
  }

  /** Latest shot whose start ≤ t (holds through gaps); before the first shot → first shot. */
  function findShot(t) {
    if (!shots.length) return null;
    for (let i = shots.length - 1; i >= 0; i--) if (t >= shots[i].start - 1e-9) return shots[i];
    return shots[0];
  }

  function applyShake(vec, shake, t) {
    if (!shake) return;
    const list = Array.isArray(shake) ? shake : [shake];
    for (const sh of list) {
      const dt = t - sh.at;
      const dur = sh.dur ?? 0.25; // ~7 frames at 30fps
      if (dt < 0 || dt > dur) continue;
      const decay = Math.exp(-dt * (sh.decay ?? 11)) * (1 - dt / dur);
      const amp = (sh.amp ?? 0.22) * decay;
      const freq = sh.freq ?? 55;
      vec.x += Math.sin(dt * freq) * amp;
      vec.y += Math.cos(dt * freq * 1.31) * amp * 0.85;
      vec.z += Math.sin(dt * freq * 0.77 + 1.1) * amp * 0.5;
    }
  }

  function evalCamera(shot, u, t, dt) {
    const camDef = shot.cam;
    if (!camDef) return;

    let lookTarget = null;
    if (typeof camDef === 'function') {
      const res = camDef(u, t, dt, ctx);
      if (!res) return;
      toVec3(res.pos, _pos);
      lookTarget = res.look ?? null;
      if (res.shake) applyShake(_pos, res.shake, t);
    } else {
      const easeFn = EASINGS[camDef.ease || 'smooth'] || EASINGS.smooth;
      const k = easeFn(clamp(u, 0, 1));
      toVec3(camDef.from ?? camDef.pos, _p0);
      toVec3(camDef.to ?? camDef.from ?? camDef.pos, _p1);
      _pos.lerpVectors(_p0, _p1, k);

      if (camDef.lookFrom || camDef.lookTo) {
        toVec3(camDef.lookFrom ?? camDef.lookTo, _l0);
        toVec3(camDef.lookTo ?? camDef.lookFrom, _l1);
        lookTarget = _look.lerpVectors(_l0, _l1, k);
      } else if (camDef.look) {
        lookTarget = camDef.look;   // PearFolk / Object3D / Vector3 — resolveCamera reads all three
      }

      if (camDef.shake) applyShake(_pos, camDef.shake, t);
    }

    resolveCamera(camera, _pos, lookTarget, {
      physics,
      cast,
      hazards: shot.hazards ?? hazards,
      wave: shot.wave ?? null,
      activeSet,
      indoorCeilingY: shot.indoorCeilingY ?? (world?.getCeilingY?.(activeSet) ?? null),
    });
  }

  function enterShot(shot, t) {
    if (activeShot && activeShot !== shot && activeShot.exit) activeShot.exit(ctx);
    activeShot = shot;
    activeSet = shot.set ?? null;                       // no set leak between shards
    if (shot.set && world?.showSet) world.showSet(shot.set);
    const mood = shot.mood ?? defaultMood;
    if (mood && world?.setMoodLighting) world.setMoodLighting(mood, shot.moodBlend ?? 0);
    if (puffs && shot.clearPuffs !== false) puffs.clear();
    if (physics && shot.clearRings !== false) physics.clearRings?.();
    if (shot.enter) shot.enter(ctx, t);
  }

  function stepFrame(t, dt = fixedDt) {
    const shot = activeShot;
    if (!shot) return;
    const dur = Math.max(1e-4, shot.end - shot.start);
    const u = clamp((t - shot.start) / dur, 0, 1);

    if (shot.update) shot.update(u, t, dt, ctx);
    if (world?.updateWorld) world.updateWorld(dt, t, cast);
    if (cast) cast.update(dt, t, physics, activeSet);
    if (physics) physics.update(dt);
    if (puffs) puffs.update(dt);

    evalCamera(shot, u, t, dt);
  }

  /** Enter `shot` at its first grid frame and prime it (dt = 0). */
  function primeShot(shot) {
    const f0 = firstFrame(shot);
    enterShot(shot, timeOf(f0));
    stepFrame(timeOf(f0), 0);
    currentFrame = f0;
  }

  /**
   * Shard-safe deterministic seek to an integer frame. Sequential frames step once;
   * anything else (new shot, backward, skip) replays from the shot's first grid frame.
   */
  function seekFrame(frame) {
    const shot = findShot(timeOf(frame));
    if (!shot) return api;
    const f0 = firstFrame(shot);
    const sequential = shot === activeShot && currentFrame != null && frame === currentFrame + 1;
    if (sequential) {
      stepFrame(timeOf(frame), fixedDt);
      currentFrame = frame;
    } else if (!(shot === activeShot && frame === currentFrame)) {
      activeShot = activeShot === shot ? null : activeShot;   // re-entering the same shot: no exit() of itself
      primeShot(shot);
      for (let f = f0 + 1; f <= frame; f++) stepFrame(timeOf(f), fixedDt);
      currentFrame = Math.max(f0, frame);
    }
    return api;
  }

  function renderFrame(frame) {
    seekFrame(frame);
    if (renderer) renderer.render(scene, camera);
    return api;
  }

  /** Back-compat: seconds → nearest grid frame. */
  function seekAndRender(t) { return renderFrame(frameOf(t)); }

  /** Renders 1 still per shot at uSample (returns [{ id, t, frame, dataUrl }]) for fast QA checks. */
  function captureContactStills(uSample = 0.5, quality = 0.88) {
    const out = [];
    for (const shot of shots) {
      const f0 = firstFrame(shot), f1 = Math.max(f0, Math.ceil(shot.end * fps - 1e-6) - 1);
      const frame = Math.round(lerp(f0, f1, clamp(uSample, 0, 1)));
      renderFrame(frame);   // toDataURL in the same task as render → works without preserveDrawingBuffer
      out.push({ id: shot.id, t: timeOf(frame), frame, dataUrl: renderer.domElement.toDataURL('image/jpeg', quality) });
    }
    return out;
  }

  const api = {
    loadShots,
    stepFrame,
    seekFrame,
    renderFrame,
    seekAndRender,
    captureContactStills,
    frameOf,
    timeOf,
    get duration() { return shots.reduce((m, s) => Math.max(m, s.end), 0); },
    get frameCount() { return Math.ceil(this.duration * fps - 1e-6); },
    get activeShot() { return activeShot; },
    get activeSet() { return activeSet; },
    get currentFrame() { return currentFrame; },
    ctx,
  };
  return api;
}
