// Live 3D hero: an outfit on the standard skeleton (built by tools/hero.mjs) whose bones follow your
// tracked body every frame.
//
//   MediaPipe pose (3D world points) ──> torso + upper arm + forearm + hand directions
//   MediaPipe face mesh             ──> head orientation
//   each bone is rotated so it points the same way as your matching body part,
//   then the whole model is scaled/positioned so its head sits on your head in the camera image.
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";

const COVER = 1.12;     // hero head drawn this much bigger than yours, so it covers you
// how quickly bones catch up with your (already filtered) tracking, in ms — lower = snappier
const TAU = 45, TAU_BODY = 70, TAU_HAND = 35, TAU_FINGER = 30;

// MediaPipe pose indices
const L_SH = 11, R_SH = 12, L_EL = 13, R_EL = 14, L_WR = 15, R_WR = 16, L_PI = 17, R_PI = 18, L_IN = 19, R_IN = 20, L_HIP = 23, R_HIP = 24;

const name = n => n.replace(/^mixamorig:?/, "");
// finger -> MediaPipe hand landmarks (base knuckle … tip). Bone j points from landmark j to j+1.
const FINGERS = [["Thumb", [1, 2, 3, 4]], ["Index", [5, 6, 7, 8]], ["Middle", [9, 10, 11, 12]], ["Ring", [13, 14, 15, 16]], ["Pinky", [17, 18, 19, 20]]];
// MediaPipe world (x right, y down, z away-from-camera is +) -> three.js (x right, y up, z toward camera)
const world = p => new THREE.Vector3(p.x, -p.y, -p.z);

// rotation taking the basis (rest lateral, rest up) onto (target lateral, target up)
function basisQuat(lat, up) {
  const x = lat.clone().normalize();
  const z = new THREE.Vector3().crossVectors(x, up).normalize();
  const y = new THREE.Vector3().crossVectors(z, x).normalize();
  return new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, z));
}

// ---------- one WebGL renderer for every hero ----------
// Each WebGLRenderer is its own GL context; iOS allows only a few and drops the oldest, so heroes share one.
// No preserveDrawingBuffer: the compositor copies the canvas in the same frame it's rendered, which is
// allowed without it, and skipping it saves a full-frame GPU copy every frame on mobile.
let _shared = null;
function shared() {
  if (_shared) return _shared;
  const renderer = new THREE.WebGLRenderer({ canvas: document.createElement("canvas"), alpha: true, antialias: true });
  renderer.setPixelRatio(1);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setClearColor(0x000000, 0);
  // soft studio reflections so metal (Iron Man) reads as metal — built once, shared by all scenes
  const pm = new THREE.PMREMGenerator(renderer);
  const environment = pm.fromScene(new RoomEnvironment(), 0.04).texture;
  pm.dispose();
  return (_shared = { renderer, environment });
}

const gltf = url => new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).loadAsync(url);

export class Avatar3D {
  // cfg (from heroes.js avatarConfig): { model } — the hero's outfit.glb
  static async load(cfg) {
    const obj = (await gltf(cfg.model)).scene;
    // skinned outfits move far from their bind pose (arms up), so the bind-pose bounds can't be trusted for culling
    obj.traverse(o => { if (o.isMesh) o.frustumCulled = false; });
    return new Avatar3D(obj);
  }

  // free this hero's GPU memory (geometry, textures, materials)
  dispose() {
    this.scene.traverse(o => {
      if (!o.isMesh) return;
      o.geometry.dispose();
      for (const m of [].concat(o.material)) {
        for (const v of Object.values(m)) if (v?.isTexture) v.dispose();
        m.dispose();
      }
    });
    this.scene.remove(this.group);
  }

  constructor(obj) {
    const { renderer, environment } = shared();
    this.renderer = renderer;
    this.canvas = renderer.domElement;

    this.scene = new THREE.Scene();
    this.scene.environment = environment;
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x404050, 1.6));
    const key = new THREE.DirectionalLight(0xffffff, 2.2); key.position.set(0.4, 1, 1.2); this.scene.add(key);
    const rim = new THREE.DirectionalLight(0x88aaff, 1.0); rim.position.set(-1, 0.5, -1); this.scene.add(rim);

    this.group = new THREE.Group();
    this.group.add(obj);
    this.scene.add(this.group);
    this.camera = new THREE.OrthographicCamera(0, 1, 0, -1, -1e5, 1e5);   // set to pixel units in render()

    // bones by short name (Hips, Spine, LeftArm, ...)
    this.b = {};
    // (glTF loads unskinned end markers like HeadTop_End as plain nodes, not bones — include those too)
    obj.traverse(o => { if (o.isBone || /_End$/.test(o.name)) this.b[name(o.name)] = o; });
    const need = ["Spine", "Neck", "Head", "HeadTop_End", "LeftArm", "LeftForeArm", "LeftHand", "RightArm", "RightForeArm", "RightHand", "LeftHandMiddle1", "RightHandMiddle1"];
    const missing = need.filter(n => !this.b[n]);
    if (missing.length) console.warn("Avatar3D: missing bones", missing);

    // rest pose: world rotation of every driven bone + the direction it points (to its child)
    this.group.updateMatrixWorld(true);
    const wp = n => this.b[n].getWorldPosition(new THREE.Vector3());
    const wq = n => this.b[n].getWorldQuaternion(new THREE.Quaternion());
    this.rest = {};
    for (const [bone, child] of [["LeftArm", "LeftForeArm"], ["LeftForeArm", "LeftHand"], ["LeftHand", "LeftHandMiddle1"],
                                 ["RightArm", "RightForeArm"], ["RightForeArm", "RightHand"], ["RightHand", "RightHandMiddle1"]]) {
      this.rest[bone] = { q: wq(bone), dir: wp(child).sub(wp(bone)).normalize() };
    }
    this.rest.Spine = { q: wq("Spine"), lat: wp("LeftArm").sub(wp("RightArm")).normalize(), up: wp("Neck").sub(wp("Spine")).normalize() };
    this.rest.Head = { q: wq("Head") };

    // fingers
    this.fingers = [];
    for (const side of ["Left", "Right"]) {
      for (const [F, idx] of FINGERS) for (let j = 0; j < 3; j++) {
        const n = `${side}Hand${F}${j + 1}`, bone = this.b[n];
        const child = bone?.children.find(c => c.isBone || /Finger|Hand|Nub|End/i.test(c.name));
        if (!child) continue;
        const d = child.getWorldPosition(new THREE.Vector3()).sub(wp(n));
        if (d.lengthSq() < 1e-12) continue;
        this.rest[n] = { q: wq(n), dir: d.normalize(), local: bone.quaternion.clone() };
        this.fingers.push({ side, name: n, a: idx[j], b: idx[j + 1] });
      }
      // full hand orientation (incl. twist) when the rig has index + pinky + middle knuckles
      const k = f => this.b[`${side}Hand${f}1`];
      if (k("Index") && k("Pinky") && k("Middle"))
        this.rest[`${side}HandBasis`] = basisQuat(wp(`${side}HandIndex1`).sub(wp(`${side}HandPinky1`)), wp(`${side}HandMiddle1`).sub(wp(`${side}Hand`)));
    }
    this.restBasis = { Spine: basisQuat(this.rest.Spine.lat, this.rest.Spine.up), Head: basisQuat(new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0)) };    // relaxed arm direction (used when an arm isn't visible): hanging down, slightly out
    this.relaxed = { Left: new THREE.Vector3(0.18, -1, 0).normalize(), Right: new THREE.Vector3(-0.18, -1, 0).normalize() };

    // ----- whole body: hips + legs (standard skeleton; skipped on rigs without them) -----
    const FWD = new THREE.Vector3(0, 0, 1);   // the model faces +z
    this.restLocal = {};                         // rest local rotations, to ease untracked parts back
    for (const n of ["Hips", "LeftUpLeg", "LeftLeg", "LeftFoot", "RightUpLeg", "RightLeg", "RightFoot"]) if (this.b[n]) this.restLocal[n] = this.b[n].quaternion.clone();
    if (this.b.Hips && this.b.LeftUpLeg && this.b.RightUpLeg) {
      this.rest.Hips = { q: wq("Hips"), lat: wp("LeftUpLeg").sub(wp("RightUpLeg")).normalize(), up: wp("Spine").sub(wp("Hips")).normalize() };
      this.restBasis.Hips = basisQuat(this.rest.Hips.lat, this.rest.Hips.up);
    }
    for (const [bone, child] of [["LeftUpLeg", "LeftLeg"], ["LeftLeg", "LeftFoot"], ["LeftFoot", "LeftToeBase"], ["RightUpLeg", "RightLeg"], ["RightLeg", "RightFoot"], ["RightFoot", "RightToeBase"]])
      if (this.b[bone] && this.b[child]) this.rest[bone] = { q: wq(bone), dir: wp(child).sub(wp(bone)).normalize() };
    // hinge axes at rest: elbows bend the forearm forward, knees bend the shin back
    for (const [bone, sign] of [["LeftArm", 1], ["RightArm", 1], ["LeftUpLeg", -1], ["RightUpLeg", -1]])
      if (this.rest[bone]) this.rest[bone].hinge = new THREE.Vector3().crossVectors(this.rest[bone].dir, FWD.clone().multiplyScalar(sign)).normalize();
    // forearm twist axis (bone-local) — the forearm takes half the hand's twist, so wrists don't "candy-wrap"
    for (const side of ["Left", "Right"]) {
      const r = this.rest[`${side}ForeArm`];
      if (r) r.axisLocal = r.dir.clone().applyQuaternion(r.q.clone().invert()).normalize();
      // each finger's rest direction in the hand's own frame (index/pinky/middle basis)
      const hb = this.rest[`${side}HandBasis`];
      if (hb) for (const f of this.fingers) if (f.side === side) this.rest[f.name].handDir = this.rest[f.name].dir.clone().applyQuaternion(hb.clone().invert());
    }
    this.vis = {};        // per-limb visibility with hysteresis (no flicker at the frame edge)
    this.last = 0;        // time of the last render, for time-based smoothing
    this.dt = 33;
    this.fit = null;
  }

  // ---------- retargeting: your tracked body -> the hero's bones ----------

  // time-based smoothing: same feel at 20 or 60 fps (tau = how quickly a bone catches up, ms)
  _alpha(tau = TAU) { return 1 - Math.exp(-this.dt / tau); }

  // rotate bone so its world rotation becomes qWorld (smoothed)
  _setWorld(bone, qWorld, tau = TAU) {
    const parentQ = bone.parent.getWorldQuaternion(new THREE.Quaternion());
    const local = parentQ.invert().multiply(qWorld);
    bone.quaternion.slerp(local, this._alpha(tau));
    bone.updateMatrixWorld(true);
  }

  // ease a bone back to its rest pose (limb out of view)
  _relax(name, tau = 250) {
    const b = this.b[name], r = this.restLocal[name];
    if (!b || !r) return;
    b.quaternion.slerp(r, this._alpha(tau)); b.updateMatrixWorld(true);
  }

  // point bone along a world direction (shortest turn from its rest direction)
  _aim(boneName, dir, tau) {
    const r = this.rest[boneName];
    if (!r || !this.b[boneName]) return;
    const q = new THREE.Quaternion().setFromUnitVectors(r.dir, dir.clone().normalize()).multiply(r.q);
    this._setWorld(this.b[boneName], q, tau);
  }

  // upper arm / thigh: point along `dir` AND turn so the elbow/knee hinge matches yours (no rolling limbs).
  // When the joint is nearly straight the hinge is undefined, so it blends back to a plain aim.
  _aimHinge(boneName, dir, next) {
    const r = this.rest[boneName];
    if (!r || !this.b[boneName]) return;
    const d = dir.clone().normalize(), n = next.clone().normalize();
    const bend = Math.acos(THREE.MathUtils.clamp(d.dot(n), -1, 1));
    const w = THREE.MathUtils.smoothstep(bend, 0.25, 0.6);                    // ~15°..35°
    const plain = new THREE.Quaternion().setFromUnitVectors(r.dir, d).multiply(r.q);
    if (!r.hinge || w <= 0) return this._setWorld(this.b[boneName], plain);
    const hinge = new THREE.Vector3().crossVectors(d, n).normalize();
    const hinged = basisQuat(hinge, d).multiply(basisQuat(r.hinge, r.dir).invert()).multiply(r.q);
    this._setWorld(this.b[boneName], plain.slerp(hinged, w));
  }

  // One limb segment (a -> b) with its depth rebuilt. The tracker's side-to-side and up-down are good,
  // but its depth is weak: a forearm pointing at the camera came out pointing sideways or up, and a
  // flipped depth sign bent elbows backwards. The segment's length doesn't change, so the depth size
  // follows from it; the depth sign comes from the tracker when it's clear, otherwise from anatomy:
  // upper arms point forward rather than behind you, and elbows only bend forward (parent = upper arm).
  _limb(key, a, b, fwd, parent, prefer = null) {
    const d = world(b).sub(world(a));
    const len = d.length();
    this.len ||= {};
    const L = this.len[key] = this.len[key] ? (len > this.len[key] ? this.len[key] + (len - this.len[key]) * 0.1 : this.len[key] - (this.len[key] - len) * 0.003) : len;
    const flat = Math.hypot(d.x, d.y);
    const depth = Math.sqrt(Math.max(0, L * L - flat * flat));
    const pick = sgn => new THREE.Vector3(d.x, d.y, sgn * depth);
    const front = pick(1), back = pick(-1);
    if (prefer) return (prefer === "back") === (front.dot(fwd) >= back.dot(fwd)) ? back : front;
    if (Math.abs(d.z) > 0.5 * depth) return d.set(d.x, d.y, Math.sign(d.z) * depth);   // the tracker is sure
    if (!parent) return front.dot(fwd) >= back.dot(fwd) ? front : back;
    // the elbow bends toward the front: compare where each choice puts the forearm across the upper arm
    const u = parent.clone().normalize();
    const bendF = front.clone().sub(u.clone().multiplyScalar(front.dot(u))).dot(fwd);
    const bendB = back.clone().sub(u.clone().multiplyScalar(back.dot(u))).dot(fwd);
    return bendF >= bendB ? front : back;
  }

  // limb visibility with hysteresis: on above 0.6, off below 0.4
  _visible(key, ...pts) {
    const v = Math.min(...pts.map(p => p.visibility ?? 1));
    this.vis[key] = this.vis[key] ? v > 0.4 : v > 0.6;
    return this.vis[key];
  }

  // which tracked hand belongs to which arm: nearest pose wrist in the image
  _sideHands(tracker) {
    const P = tracker.pose, out = {};
    if (!P) return out;
    tracker.hands.forEach((h, i) => {
      const Hw = tracker.handsWorld?.[i];
      if (!Hw) return;
      const dl = Math.hypot(h[0].x - P[L_WR].x, h[0].y - P[L_WR].y), dr = Math.hypot(h[0].x - P[R_WR].x, h[0].y - P[R_WR].y);
      const side = dl < dr ? "Left" : "Right";
      if (Math.min(dl, dr) < 0.2 && !out[side]) { out[side] = Hw; out[side + "2d"] = h; }
    });
    return out;
  }

  // hand + fingers from the hand tracker (much finer than the body tracker's wrist)
  _hand(side, Hw) {
    const v = i => world(Hw[i]);
    const hb = this.rest[`${side}HandBasis`], hand = this.b[`${side}Hand`];
    if (!hb) { this._aim(`${side}Hand`, v(9).sub(v(0))); for (const f of this.fingers) if (f.side === side) this._aim(f.name, v(f.b).sub(v(f.a)), TAU_FINGER); return; }

    // hand orientation (incl. roll) from index/pinky knuckles + middle finger direction
    const live = basisQuat(v(5).sub(v(17)), v(9).sub(v(0)));
    const delta = live.clone().multiply(hb.clone().invert());                  // rest hand frame -> your hand frame
    const qHand = delta.clone().multiply(this.rest[`${side}Hand`].q);

    // forearm takes half of the hand's twist around the forearm axis
    const fa = this.b[`${side}ForeArm`], fr = this.rest[`${side}ForeArm`];
    if (fa && fr?.axisLocal) {
      const qFa = fa.getWorldQuaternion(new THREE.Quaternion());
      const rel = qFa.clone().invert().multiply(qHand);
      const ax = fr.axisLocal, p = new THREE.Vector3(rel.x, rel.y, rel.z).projectOnVector(ax);
      const twist = new THREE.Quaternion(p.x, p.y, p.z, rel.w).normalize();
      const half = new THREE.Quaternion().slerp(twist, 0.5);
      this._setWorld(fa, qFa.multiply(half), TAU);
    }
    this._setWorld(hand, qHand, TAU_HAND);

    // fingers: work in the hand's own frame so they never roll; joints 2-3 are hinges (no sideways bend),
    // the knuckle joint may spread a little
    const inv = live.clone().invert();
    for (const f of this.fingers) {
      if (f.side !== side) continue;
      const r = this.rest[f.name];
      const t = v(f.b).sub(v(f.a)).normalize().applyQuaternion(inv);           // your finger, hand frame
      const thumb = /Thumb/.test(f.name), j = +f.name.slice(-1);
      if (!thumb && r.handDir) {
        const spread = j === 1 ? 0.35 : 0;                                      // how much sideways the knuckle may follow
        t.x = r.handDir.x + (t.x - r.handDir.x) * spread;
        t.normalize();
      }
      const target = t.applyQuaternion(hb);                                     // into the rest-pose frame
      const q = delta.clone().multiply(new THREE.Quaternion().setFromUnitVectors(r.dir, target).multiply(r.q));
      this._setWorld(this.b[f.name], q, TAU_FINGER);
    }
  }

  _pose(tracker, W, H) {
    const P = tracker.pose, Pw = tracker.poseWorld, F = tracker.face;
    const hands = this._sideHands(tracker);

    if (P && Pw) {
      const sh = world(Pw[L_SH]).add(world(Pw[R_SH])).multiplyScalar(0.5);
      const hp = world(Pw[L_HIP]).add(world(Pw[R_HIP])).multiplyScalar(0.5);
      const up = sh.clone().sub(hp);
      // hips: turn and tilt with yours (moves the legs too)
      if (this.rest.Hips && this._visible("hips", P[L_HIP], P[R_HIP])) {
        const q = basisQuat(world(Pw[L_HIP]).sub(world(Pw[R_HIP])), up).multiply(this.restBasis.Hips.clone().invert()).multiply(this.rest.Hips.q);
        this._setWorld(this.b.Hips, q, TAU_BODY);
      } else this._relax("Hips");
      // torso: shoulder line + spine direction
      const q = basisQuat(world(Pw[L_SH]).sub(world(Pw[R_SH])), up).multiply(this.restBasis.Spine.clone().invert()).multiply(this.rest.Spine.q);
      this._setWorld(this.b.Spine, q, TAU_BODY);
    }

    // head: from the face mesh (pixel-space 3D: x right, y up, z toward camera)
    if (F) {
      const f = i => new THREE.Vector3(F[i].x * W, -F[i].y * H, -F[i].z * W);
      const lat = f(454).sub(f(234));          // your left cheek (image right) minus right cheek
      const up = f(10).sub(f(152));            // forehead minus chin
      const q = basisQuat(lat, up).multiply(this.restBasis.Head.clone().invert()).multiply(this.rest.Head.q);
      this._setWorld(this.b.Head, q);
    }

    if (P && Pw) {
      // which way your chest faces (the hero faces +z at rest), to settle depth the tracker is unsure about
      const fwd = new THREE.Vector3().crossVectors(world(Pw[L_SH]).sub(world(Pw[R_SH])), world(Pw[L_SH]).add(world(Pw[R_SH])).sub(world(Pw[L_HIP])).sub(world(Pw[R_HIP]))).normalize();
      // your head's width in the image (ear to ear), for spotting hands behind the head
      const earW = Math.hypot(P[7].x - P[8].x, (P[7].y - P[8].y) * H / W) || 0.08;
      const now = performance.now();
      // arms: upper arm with an elbow hinge, forearm, then hand (+ fingers when the hand tracker sees it)
      for (const [side, sh, el, wr, pi, ix] of [["Left", L_SH, L_EL, L_WR, L_PI, L_IN], ["Right", R_SH, R_EL, R_WR, R_PI, R_IN]]) {
        const ok1 = this._visible(side + "Upper", P[sh], P[el]), ok2 = ok1 && this._visible(side + "Fore", P[wr]);
        const upper = ok1 ? this._limb(side + "Upper", Pw[sh], Pw[el], fwd, null) : this.relaxed[side];
        // hand behind your head: elbow up, wrist by your head, and the hand tracker can't see that hand
        // (a hand in front of your face would be in plain view). The tracker's up-down / side-to-side guess
        // for the wrist is kept (hands on top of the head stay on top); only the depth goes behind the head.
        const h2 = hands[side + "2d"];
        const overFace = h2 && Math.abs(h2[9].x - P[0].x) < 0.6 * earW;             // a visible hand covering your face
        const earLevel = P[wr].y < (P[9].y + P[10].y) / 2;                         // wrist above your mouth
        const behind = ok1 && !overFace && (!h2 || earLevel) && P[el].y < P[sh].y && Math.hypot(P[wr].x - P[0].x, (P[wr].y - P[0].y) * H / W) < 2 * earW;
        let fore;
        if (behind) fore = this._limb(side + "Fore", Pw[el], Pw[wr], fwd, upper, "back");
        else if (ok2) fore = this._limb(side + "Fore", Pw[el], Pw[wr], fwd, upper);
        else if (ok1 && this.lastFore?.[side] && now - this.lastFore[side].t < 1000) fore = this.lastFore[side].v;   // wrist lost: hold
        else fore = this.relaxed[side];
        if (ok2 || behind) (this.lastFore ||= {})[side] = { v: fore.clone(), t: now };
        this._aimHinge(`${side}Arm`, upper, fore);
        this._aim(`${side}ForeArm`, fore);
        if (hands[side]) this._hand(side, hands[side]);
        else this._aim(`${side}Hand`, ok2 ? world(Pw[pi]).add(world(Pw[ix])).multiplyScalar(0.5).sub(world(Pw[wr])) : this.relaxed[side]);
      }
      // legs: thigh with a knee hinge, shin, foot — when in view; otherwise ease back to standing
      for (const [side, hip, knee, ankle, toe] of [["Left", L_HIP, 25, 27, 31], ["Right", R_HIP, 26, 28, 32]]) {
        if (!this.rest[`${side}UpLeg`]) continue;
        if (this._visible(side + "Leg", P[hip], P[knee], P[ankle])) {
          const thigh = world(Pw[knee]).sub(world(Pw[hip])), shin = world(Pw[ankle]).sub(world(Pw[knee]));
          this._aimHinge(`${side}UpLeg`, thigh, shin);
          this._aim(`${side}Leg`, shin, TAU_BODY);
          if (this._visible(side + "Foot", P[toe])) this._aim(`${side}Foot`, world(Pw[toe]).sub(world(Pw[ankle])), TAU_BODY);
          else this._relax(`${side}Foot`);
        } else for (const n of ["UpLeg", "Leg", "Foot"]) this._relax(side + n);
      }
    }
    // fingers of an untracked hand ease back to their rest pose
    for (const f of this.fingers) if (!hands[f.side]) { const b = this.b[f.name]; b.quaternion.slerp(this.rest[f.name].local, this._alpha(200)); b.updateMatrixWorld(true); }
  }

  // canvas (W×H, transparent) with the posed hero drawn over you, or null if you're not tracked
  render(tracker, W, H) {
    if (!tracker.face && !tracker.pose) {
      // tracking dropped for a moment: redraw the last pose (the shared canvas isn't kept between frames)
      if (!this.fit) return null;
      if (this.canvas.width !== W || this.canvas.height !== H) this.renderer.setSize(W, H, false);
      this.renderer.render(this.scene, this.camera);
      return this.canvas;
    }
    // the renderer + canvas are shared by every hero; only one hero renders per frame
    if (this.canvas.width !== W || this.canvas.height !== H) this.renderer.setSize(W, H, false);
    if (this.camera.right !== W || this.camera.bottom !== -H) {
      Object.assign(this.camera, { left: 0, right: W, top: 0, bottom: -H }); this.camera.updateProjectionMatrix();
    }

    const now = performance.now();
    this.dt = this.last ? Math.min(100, now - this.last) : 33;
    this.last = now;

    // pose at unit scale, then measure the hero's head in model space
    this.group.position.set(0, 0, 0); this.group.scale.setScalar(1); this.group.updateMatrixWorld(true);
    this._pose(tracker, W, H);
    const head = this.b.Head.getWorldPosition(new THREE.Vector3());
    const top = this.b.HeadTop_End.getWorldPosition(new THREE.Vector3());
    // true 3D head length: measured on screen it shrinks when the head nods, which blew the hero up
    const heroHead = head.distanceTo(top) || 1;
    const heroEye = head.clone().lerp(top, 0.45);

    // your head: eye midpoint + chin->forehead length, in 3D (face z is in the same units as x), so
    // nodding or tilting doesn't change your size
    let target = null, faceLen = 0, poseLen = 0;
    const P = tracker.pose;
    if (P) { const ls = P[L_SH], rs = P[R_SH]; poseLen = Math.hypot((ls.x - rs.x) * W, (ls.y - rs.y) * H); }
    if (tracker.face) {
      const F = tracker.face, px = i => ({ x: F[i].x * W, y: F[i].y * H, z: F[i].z * W });
      const a = px(33), b = px(263), chin = px(152), brow = px(10);
      faceLen = Math.hypot(brow.x - chin.x, brow.y - chin.y, brow.z - chin.z) * 1.15;
      target = { eye: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, len: faceLen * COVER };
      // learn how your head compares to your shoulder width, for when the face is lost
      if (poseLen > 1) { const r = faceLen / poseLen; this.headToShoulders = this.headToShoulders ? this.headToShoulders + (r - this.headToShoulders) * 0.05 : r; }
    } else if (P) {
      const eL = P[2], eR = P[5];
      target = { eye: { x: (eL.x + eR.x) / 2 * W, y: (eL.y + eR.y) / 2 * H }, len: poseLen * (this.headToShoulders || 0.62) * COVER };
    }
    let s = target.len / heroHead;
    const k = this._alpha(60), f = this.fit;
    // a single bad frame (face half out of view, a hand over it) can't suddenly blow the hero up or shrink it
    if (f) s = Math.min(f.s * 1.08, Math.max(f.s / 1.08, s));
    this.fit = f ? { s: f.s + (s - f.s) * k, x: f.x + (target.eye.x - f.x) * k, y: f.y + (target.eye.y - f.y) * k }
                 : { s, x: target.eye.x, y: target.eye.y };

    // place: hero eye -> your eye (screen y = -world y)
    this.group.scale.setScalar(this.fit.s);
    this.group.position.set(this.fit.x - heroEye.x * this.fit.s, -this.fit.y - heroEye.y * this.fit.s, 0);
    this.renderer.render(this.scene, this.camera);
    return this.canvas;
  }
}
