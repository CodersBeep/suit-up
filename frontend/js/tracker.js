// Motion capture: hands, body pose, face mesh, and (only when needed) a person segmentation mask.
// All landmarks are kept in normalised, UN-mirrored video coordinates.
import { FilesetResolver, HandLandmarker, PoseLandmarker, FaceLandmarker, ImageSegmenter }
  from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs";

const V = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm";
const G = "https://storage.googleapis.com/mediapipe-models";
const MODELS = {
  hand: `${G}/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task`,
  pose: `${G}/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task`,
  face: `${G}/face_landmarker/face_landmarker/float16/1/face_landmarker.task`,
  // person-vs-background only (0.25 MB). Was selfie_multiclass (16 MB) but only its background mask was used.
  seg:  `${G}/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite`,
};

const smooth = v => { const k = Math.min(1, Math.max(0, (v - 0.25) / 0.5)); return k * k * (3 - 2 * k); };

// 0..1 "is a person" per pixel. selfie_segmenter gives one mask (person); multi-class models give
// background first — handle both so the model can be swapped without touching the callers.
function personConfidence(r) {
  const masks = r.confidenceMasks;
  if (masks.length === 1) return masks[0].getAsFloat32Array();
  const bg = masks[0].getAsFloat32Array(), out = new Float32Array(bg.length);
  for (let i = 0; i < bg.length; i++) out[i] = 1 - bg[i];
  return out;
}

function maskCanvas() {
  const c = document.createElement("canvas");
  return { c, g: c.getContext("2d", { willReadFrequently: false }) };
}

// ---------- landmark smoothing: One Euro filter (Casiez et al. 2012) ----------
// Low jitter when you hold still, little lag when you move fast: the cutoff rises with speed.
class OneEuro {
  constructor(minCutoff, beta, dCutoff = 1) { Object.assign(this, { minCutoff, beta, dCutoff, x: null, dx: 0, t: 0 }); }
  static a(cutoff, dt) { const r = 2 * Math.PI * cutoff * dt; return r / (r + 1); }
  filter(x, t) {
    if (this.x === null || t - this.t > 0.3) { this.x = x; this.dx = 0; this.t = t; return x; }   // first sample / after a gap
    const dt = Math.max(1e-3, t - this.t);
    this.dx += OneEuro.a(this.dCutoff, dt) * ((x - this.x) / dt - this.dx);
    this.x += OneEuro.a(this.minCutoff + this.beta * Math.abs(this.dx), dt) * (x - this.x);
    this.t = t;
    return this.x;
  }
}
const F2D = [1.0, 20];   // normalised image coords: min cutoff (Hz), speed coefficient
const F3D = [1.0, 10];   // metres
// one set of filters per landmark stream (body, face, each hand by handedness)
class LandmarkFilters {
  constructor() { this.s = new Map(); }
  run(key, pts, t, [minCutoff, beta]) {
    let f = this.s.get(key);
    if (!f || f.length !== pts.length) this.s.set(key, (f = pts.map(() => [new OneEuro(minCutoff, beta), new OneEuro(minCutoff, beta), new OneEuro(minCutoff, beta)])));
    return pts.map((p, i) => ({ x: f[i][0].filter(p.x, t), y: f[i][1].filter(p.y, t), z: f[i][2].filter(p.z, t), visibility: p.visibility }));
  }
}
const LITE_CYCLE = [["hands"], ["pose"], ["hands"], ["pose"], ["hands"], ["face"]];

export class Tracker {
  constructor() {
    this.hands = [];         // array of 21-point hands
    this.handsWorld = [];    // same hands in 3D metres (same order)
    this.pose = null;        // 33 points
    this.face = null;        // 478 points
    this.person = maskCanvas(); // alpha = person
    this.maskReady = false;
    this.frame = 0;
    this.full = true;        // desktop schedule; app.js sets false on phones
    this.filters = new LandmarkFilters();
  }

  async load(progress = () => {}) {
    const fs = await FilesetResolver.forVisionTasks(V);
    const build = async delegate => {
      const base = p => ({ modelAssetPath: p, delegate });
      progress("hands");
      // lower thresholds than MediaPipe's 0.5: hands seen side-on (an L frame shows the edge or back of the
      // hand) scored below it and were dropped
      this.handLm = await HandLandmarker.createFromOptions(fs, { baseOptions: base(MODELS.hand), runningMode: "VIDEO", numHands: 2,
        minHandDetectionConfidence: 0.3, minHandPresenceConfidence: 0.3, minTrackingConfidence: 0.3 });
      progress("body");
      this.poseLm = await PoseLandmarker.createFromOptions(fs, { baseOptions: base(MODELS.pose), runningMode: "VIDEO", numPoses: 1 });
      progress("face");
      this.faceLm = await FaceLandmarker.createFromOptions(fs, { baseOptions: base(MODELS.face), runningMode: "VIDEO", numFaces: 1 });
    };
    try { await build("GPU"); this.delegate = "GPU"; }
    catch (e) { console.warn("GPU delegate failed, falling back to CPU", e); await build("CPU"); this.delegate = "CPU"; }
    this.fs = fs;
  }

  // The person segmenter is only needed for the drawn-suit fallback and for cutting out hero photos,
  // so it's created the first time one of those asks for it, never at boot.
  async segmenter() {
    return this._seg ||= ImageSegmenter.createFromOptions(this.fs, {
      baseOptions: { modelAssetPath: MODELS.seg, delegate: this.delegate }, runningMode: "VIDEO",
      outputConfidenceMasks: true, outputCategoryMask: false,
    }).then(s => (this.seg = s));
  }

  // Still-image (IMAGE mode) detectors for hero references. VIDEO-mode detectors carry tracking
  // state between calls, which gets confused when fed unrelated still images back to back.
  async _imageTasks() {
    if (this._imgTasks) return this._imgTasks;
    const base = p => ({ modelAssetPath: p, delegate: this.delegate });
    this._imgTasks = {
      pose: await PoseLandmarker.createFromOptions(this.fs, { baseOptions: base(MODELS.pose), runningMode: "IMAGE", numPoses: 1 }),
      face: await FaceLandmarker.createFromOptions(this.fs, { baseOptions: base(MODELS.face), runningMode: "IMAGE", numFaces: 1 }),
      hand: await HandLandmarker.createFromOptions(this.fs, { baseOptions: base(MODELS.hand), runningMode: "IMAGE", numHands: 2 }),
    };
    return this._imgTasks;
  }

  releaseImageTasks() {
    if (!this._imgTasks) return;
    Object.values(this._imgTasks).forEach(t => t.close());
    this._imgTasks = null;
  }

  // MediaPipe VIDEO mode needs strictly increasing timestamps across every call
  _ts(now) { this.lastTs = Math.max((this.lastTs || 0) + 1, Math.floor(now)); return this.lastTs; }

  // One-off analysis of a still image (hero reference). Returns landmarks + a person-mask canvas.
  async analyzeImage(img) {
    const t = () => this._ts(performance.now());
    const it = await this._imageTasks();
    let pose = it.pose.detect(img).landmarks?.[0] || null;
    // statues / unusual bodies: the video-mode detector sometimes locks on where the still one doesn't
    for (let k = 0; k < 3 && !pose; k++) pose = this.poseLm.detectForVideo(img, t()).landmarks?.[0] || null;
    const face = it.face.detect(img).faceLandmarks?.[0] || null;
    const hands = it.hand.detect(img).landmarks || [];
    let mask = null;
    const seg = await this.segmenter();
    seg.segmentForVideo(img, t(), r => {
      const m = r.confidenceMasks[0], w = m.width, h = m.height, a = personConfidence(r);
      mask = document.createElement("canvas"); mask.width = w; mask.height = h;
      const g = mask.getContext("2d"), im = g.createImageData(w, h);
      for (let i = 0; i < a.length; i++) { im.data[i * 4] = im.data[i * 4 + 1] = im.data[i * 4 + 2] = 255; im.data[i * 4 + 3] = smooth(a[i]) * 255; }
      g.putImageData(im, 0, 0);
      r.confidenceMasks.forEach(m => m.close());
    });
    return { pose, face, hands, mask };
  }

  // Run once per new camera frame.
  //   full (desktop):  hands + body every frame, face every other frame
  //   lite (phones):   one model per frame (running several back to back froze phones), in a cycle that
  //                    gives body and hands 1/2-1/3 of frames each and the face 1/6
  // Every landmark goes through a One Euro filter, and the 3D heroes smooth bones over time, so motion
  // stays fluid between updates. The person mask is only for the drawn-suit fallback.
  update(video, rafNow, { needMask = true } = {}) {
    const now = this._ts(rafNow), t = rafNow / 1000;
    this.frame++;
    const plan = this.full ? (this.frame % 2 ? ["hands", "pose"] : ["hands", "pose", "face"]) : LITE_CYCLE[this.frame % LITE_CYCLE.length];
    try {
      if (plan.includes("hands")) {
        const r = this.handLm.detectForVideo(video, now);
        const keys = (r.landmarks || []).map((_, i) => r.handedness?.[i]?.[0]?.categoryName || String(i));
        this.hands = (r.landmarks || []).map((h, i) => this.filters.run(`h2:${keys[i]}`, h, t, F2D));
        // 3D, metres — drives the 3D heroes' hands + fingers
        this.handsWorld = (r.worldLandmarks || []).map((h, i) => this.filters.run(`h3:${keys[i]}`, h, t, F3D));
      }
      if (plan.includes("pose")) {
        const r = this.poseLm.detectForVideo(video, now);
        const p = r.landmarks?.[0], pw = r.worldLandmarks?.[0];
        this.pose = p ? this.filters.run("p2", p, t, F2D) : null;
        this.poseWorld = pw ? this.filters.run("p3", pw, t, F3D) : null;   // 3D, metres, hip-centred
      }
      if (plan.includes("face")) {
        const f = this.faceLm.detectForVideo(video, now).faceLandmarks?.[0];
        this.face = f ? this.filters.run("f", f, t, F2D) : null;
      }
    } catch (e) { console.warn("tracking", e); }

    if (needMask && this.frame % 2 === 1) {
      if (!this.seg) { if (!this._segAsked) { this._segAsked = true; this.segmenter().catch(e => console.warn("segmenter", e)); } }   // loads once; used when ready
      else try { this.seg.segmentForVideo(video, now, r => this._readMask(r)); }
      catch (e) { console.warn("segment", e); }
    }
  }

  _readMask(r) {
    const m = r.confidenceMasks[0];
    const w = m.width, h = m.height, a = personConfidence(r);
    const { c, g } = this.person;
    if (c.width !== w) { c.width = w; c.height = h; this._img = g.createImageData(w, h); this._img.data.fill(255); }
    const d = this._img.data;
    for (let i = 0; i < a.length; i++) d[i * 4 + 3] = smooth(a[i]) * 255;
    g.putImageData(this._img, 0, 0);
    this.maskReady = true;
    r.confidenceMasks.forEach(m => m.close());
  }
}
