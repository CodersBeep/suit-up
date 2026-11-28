#!/usr/bin/env node
// Suit Up hero pipeline. Every hero is its own 3D outfit fitted onto the standard male or female skeleton
// (65 bones, 3-joint fingers). It turns source files into small web-ready assets and registers them in
// frontend/assets/heroes.json. See tools/README.md.
//
//   node hero.mjs add <id> --name "Name" --body <male|female> --outfit model.glb|.gltf|.fbx
//        [--texture tex.png] [--hair "#c8a165"] [--rig rig.json --style ironman] --colors "#c4142b,#1c3f9e"
//        --power web|repulsor|none --move "tip" --scene nyc|corridor|reactor|blur --thumb pic.jpg --photo ref.jpg
//   node hero.mjs check <file>                              size, triangles, skeleton report
//   node hero.mjs list | remove <id>
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { NodeIO, getBounds } from "@gltf-transform/core";
import { ALL_EXTENSIONS, EXTMeshoptCompression } from "@gltf-transform/extensions";
import { dedup, prune, weld, reorder, quantize, textureCompress } from "@gltf-transform/functions";
import { MeshoptDecoder, MeshoptEncoder } from "meshoptimizer";
import sharp from "sharp";

const FRONTEND = path.resolve(import.meta.dirname, "..", "frontend");
const ASSETS = path.join(FRONTEND, "assets");
const MANIFEST = path.join(ASSETS, "heroes.json");
const BODIES = ["male", "female"];
// the standard skeletons every outfit is fitted onto
const BODY_SOURCES = { male: "sources/bodies/Superhero_Male_FullBody.gltf", female: "sources/bodies/Superhero_Female_FullBody.gltf" };
const TEX_SIZE = 1024;      // the canvas is ≤960px wide; bigger textures are never seen
const WEBP_Q = 85;          // visually lossless at that size
const THUMB = 160;
// what a body keeps; extra UV sets / vertex colours from the source are dropped
const KEEP_ATTRS = new Set(["POSITION", "NORMAL", "TEXCOORD_0", "JOINTS_0", "WEIGHTS_0"]);

await MeshoptDecoder.ready; await MeshoptEncoder.ready;
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS)
  .registerDependencies({ "meshopt.decoder": MeshoptDecoder, "meshopt.encoder": MeshoptEncoder });

// ---------- small helpers ----------
const rel = p => path.relative(FRONTEND, p).split(path.sep).join("/");
// path written to heroes.json, with a content fingerprint: a rebuilt file gets a new URL, so browsers and
// the service worker never show a stale copy
const url = p => `${rel(p)}?v=${crypto.createHash("sha1").update(fs.readFileSync(p)).digest("hex").slice(0, 8)}`;
const kb = n => `${(n / 1024).toFixed(0)} KB`;
const die = m => { console.error("✖ " + m); process.exit(1); };
const ok = m => console.log("✔ " + m);
const warn = m => console.log("⚠ " + m);
const readManifest = () => JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
const writeManifest = m => fs.writeFileSync(MANIFEST, JSON.stringify(m, null, 2) + "\n");
const bodyArg = b => { if (!BODIES.includes(b)) die(`body must be one of: ${BODIES.join(", ")} (got "${b}")`); return b; };

function args(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) { pos.push(argv[i]); continue; }
    const k = argv[i].slice(2), v = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
    if (k === "attach") (flags.attach ||= []).push(v); else flags[k] = v;
  }
  return { pos, flags };
}

// ---------- bones ----------
// The app (js/avatar3d.js) uses Mixamo bone names. Bodies are renamed to them at build time, so the app
// never needs per-rig tables. Known source rigs: Mixamo ("mixamorig:LeftArm") and Unreal / Quaternius /
// MakeHuman "Game engine" ("upperarm_l").
const SIDE = { l: "Left", r: "Right" };
const BIPED = { Pelvis: "Hips", Spine: "Spine", Spine1: "Spine1", Spine2: "Spine2", Neck: "Neck", Head: "Head", Thigh: "UpLeg", Calf: "Leg", Foot: "Foot", Toe0: "ToeBase", Clavicle: "Shoulder", UpperArm: "Arm", Forearm: "ForeArm", Hand: "Hand" };
function canonical(raw) {
  // rig prefixes: "mixamorig:LeftArm", "Base_LeftArm"
  const n = raw.replace(/\s/g, "_").replace(/^(?:mixamorig\d*[:_]?|Base_)/, "");
  // 3ds Max Biped: Bip001_L_UpperArm or Bip001-L-UpperArm. Fingers: Finger1 (+ Finger11, Finger12 for
  // more joints) = index joints 1, 2, 3; a trailing _end marks the tip (the joint after the last one)
  const bip = /^Bip\d+[-_](?:([LR])[-_])?(.+)$/.exec(n);
  if (bip) {
    const side = bip[1] ? SIDE[bip[1].toLowerCase()] : "", fm = /^Finger(\d)(\d)?(_end)?$/.exec(bip[2]);
    if (fm) return `${side}Hand${["Thumb", "Index", "Middle", "Ring", "Pinky"][+fm[1]]}${(fm[2] ? +fm[2] + 1 : 1) + (fm[3] ? 1 : 0)}`;
    if (BIPED[bip[2]]) return side + BIPED[bip[2]];
  }
  const ue = /^([a-z]+)_(\d\d)(?:_leaf)?_([lr])$/i.exec(n);           // index_01_l, thumb_04_leaf_r
  if (ue) {
    const f = { thumb: "Thumb", index: "Index", middle: "Middle", ring: "Ring", pinky: "Pinky" }[ue[1].toLowerCase()];
    if (f) return `${SIDE[ue[3].toLowerCase()]}Hand${f}${+ue[2]}`;
  }
  const simple = /^([a-z]+)_([lr])$/i.exec(n);                       // upperarm_l
  if (simple) {
    const p = { clavicle: "Shoulder", upperarm: "Arm", lowerarm: "ForeArm", hand: "Hand", thigh: "UpLeg", calf: "Leg", foot: "Foot", ball: "ToeBase" }[simple[1].toLowerCase()];
    if (p) return SIDE[simple[2].toLowerCase()] + p;
  }
  return { pelvis: "Hips", spine_01: "Spine", spine_02: "Spine1", spine_03: "Spine2", neck_01: "Neck", head: "Head" }[n.toLowerCase()] || n;
}

const ARMS = ["Spine", "Neck", "Head", "LeftArm", "LeftForeArm", "LeftHand", "RightArm", "RightForeArm", "RightHand"];
// a base body must have every finger with 3 joints, or fingers can't curl (the Spider-Woman problem)
const FINGERS = ["Left", "Right"].flatMap(s => ["Thumb", "Index", "Middle", "Ring", "Pinky"].flatMap(f => [1, 2, 3].map(j => `${s}Hand${f}${j}`)));

function skeletonReport(doc) {
  const joints = doc.getRoot().listSkins().flatMap(s => s.listJoints().map(j => canonical(j.getName())));
  const have = new Set(joints);
  return { skinned: joints.length > 0, joints: joints.length, missingArms: ARMS.filter(b => !have.has(b)), missingFingers: FINGERS.filter(b => !have.has(b)) };
}

function stats(doc) {
  let tris = 0;
  for (const m of doc.getRoot().listMeshes()) for (const p of m.listPrimitives()) {
    const idx = p.getIndices(), pos = p.getAttribute("POSITION");
    tris += (idx ? idx.getCount() : pos.getCount()) / 3;
  }
  return { tris: Math.round(tris) };
}

function printReport(label, doc, bytes) {
  const s = stats(doc), r = skeletonReport(doc);
  console.log(`  ${label}: ${bytes != null ? kb(bytes) + ", " : ""}${s.tris.toLocaleString()} triangles, ${r.skinned ? r.joints + " bones" : "no skeleton"}`);
  if (!r.skinned) warn("no skeleton: rig it at mixamo.com (upload as OBJ, auto-rig, download FBX)");
  else {
    if (r.missingArms.length) warn(`missing body bones: ${r.missingArms.join(", ")}`);
    if (r.missingFingers.length) warn(`fingers without full 3-joint chains: ${[...new Set(r.missingFingers.map(n => n.replace(/\d$/, "")))].join(", ")}`);
    if (!r.missingArms.length && !r.missingFingers.length) console.log("  skeleton: complete (arms, head, 3-joint fingers on both hands)");
  }
  if (s.tris > 80000) warn(`${s.tris.toLocaleString()} triangles is heavy for phones; aim for under ~60k`);
  return r;
}

// ---------- reading sources ----------
// a real normal map is bluish (about 128,128,255 on average); FBX files sometimes put a grey specular or
// gloss map in the normal slot, which would make the surface look dented
async function isNormalMap(f) {
  const [r, g, b] = (await sharp(f).stats()).channels.map(c => c.mean);
  const ok = b > 170 && Math.abs(r - 128) < 45 && Math.abs(g - 128) < 45;
  if (!ok) console.log(`  ${path.basename(f)} is in the normal-map slot but isn't a normal map: skipped`);
  return ok;
}
// colour for untextured hair (--hair); near-black by default
let hairColor = "#161212";
// FBX -> GLB via three.js. Node has no images, so textures aren't decoded here: each material's colour
// texture file is found next to the model (by the name the FBX records, or else by the material's name,
// e.g. CA_BODY_020_M -> CA_BODY_020_C.png) and returned so readModel can attach it.
async function fbxToGlb(file) {
  const THREE = await import("three");
  THREE.TextureLoader.prototype.load = url => Object.assign(new THREE.Texture(), { userData: { url } });
  globalThis.window ??= { URL: { createObjectURL: () => "embedded" } };   // FBX files with images packed inside
  globalThis.FileReader ??= class {                                  // GLTFExporter (binary) needs a FileReader
    readAsArrayBuffer(b) { b.arrayBuffer().then(r => { this.result = r; this.onloadend?.(); this.onload?.(); }); }
  };
  const { FBXLoader } = await import("three/examples/jsm/loaders/FBXLoader.js");
  const { GLTFExporter } = await import("three/examples/jsm/exporters/GLTFExporter.js");
  const b = fs.readFileSync(file);
  const obj = new FBXLoader().parse(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength), path.dirname(file) + path.sep);
  const dir = path.dirname(file), images = fs.readdirSync(dir).filter(f => /\.(png|jpe?g)$/i.test(f));
  const stem = f => path.basename(f).replace(/\.\w+$/, "").toLowerCase();
  const findImage = (m) => {
    const url = m.map?.userData?.url;
    const byFile = url && url !== "embedded" && images.find(f => stem(f) === stem(decodeURIComponent(url).split(/[\\/]/).pop()));
    if (byFile) return byFile;
    if (m.map?.name) { const byTex = images.find(f => stem(f) === stem(m.map.name)); if (byTex) return byTex; }
    // material name without its last part (_M, _mat), matched to a colour map (_C, _D, _diffuse, _albedo)
    const base = m.name.toLowerCase().replace(/[_-][a-z]+$/, "");
    return images.find(f => stem(f).startsWith(base) && /[_-](c|d|col|color|diffuse|albedo|basecolor)$/.test(stem(f)));
  };
  // normal map (surface detail: muscles, seams): the FBX's own, or the colour map's name with _N
  const findNormal = (m, color) => {
    const url = m.normalMap?.userData?.url;
    const byFile = url && url !== "embedded" && images.find(f => stem(f) === stem(decodeURIComponent(url).split(/[\\/]/).pop()));
    if (byFile) return byFile;
    const base = color ? stem(color).replace(/[_-][a-z]+$/, "") : m.name.toLowerCase().replace(/[_-][a-z]+$/, "");
    return images.find(f => stem(f).startsWith(base) && /[_-](n|nrm|normal)$/.test(stem(f)));
  };
  const maps = {}, normals = {};
  obj.traverse(o => {
    if (!o.isMesh) return;
    const plain = m => {
      const img = findImage(m);
      if (img) maps[m.name] = path.join(dir, img);
      const nrm = findNormal(m, img);
      if (nrm) normals[m.name] = path.join(dir, nrm);
      // untextured hair would come out white: give it a dark colour instead
      const color = img ? new THREE.Color(1, 1, 1) : /hair/i.test(m.name) ? new THREE.Color(hairColor) : m.color ?? new THREE.Color(1, 1, 1);
      return new THREE.MeshStandardMaterial({ color, name: m.name });
    };
    o.material = Array.isArray(o.material) ? o.material.map(plain) : plain(o.material);
  });
  obj.animations = [];
  return { glb: new Uint8Array(await new GLTFExporter().parseAsync(obj, { binary: true })), maps, normals };
}

// .gltf exports reference texture files that often weren't copied along, so texture references are
// dropped here instead of failing (an outfit's texture is passed with --texture).
// The .bin with the geometry must be next to the .gltf though.
async function readGltf(file) {
  const json = JSON.parse(fs.readFileSync(file, "utf8")), dir = path.dirname(file), resources = {};
  for (const b of json.buffers || []) {
    if (!b.uri || b.uri.startsWith("data:")) continue;
    const p = path.join(dir, decodeURIComponent(b.uri));
    if (!fs.existsSync(p)) die(`${path.basename(file)} needs ${b.uri} next to it (the geometry lives there)`);
    resources[b.uri] = new Uint8Array(fs.readFileSync(p));
  }
  const stripTextures = o => { for (const k of Object.keys(o)) { if (/Texture$/.test(k)) delete o[k]; else if (o[k] && typeof o[k] === "object") stripTextures(o[k]); } };
  for (const m of json.materials || []) stripTextures(m);
  delete json.textures; delete json.images; delete json.samplers;
  return io.readJSON({ json, resources });
}

async function readModel(file) {
  if (!fs.existsSync(file)) die(`not found: ${file}`);
  const ext = path.extname(file).toLowerCase();
  if (ext === ".fbx") {
    const { glb, maps, normals } = await fbxToGlb(file);
    const doc = await io.readBinary(glb);
    // attach each material's colour texture; FBX images are stored upside down relative to glTF
    const tex = {};
    for (const m of doc.getRoot().listMaterials()) {
      const load = f => (tex[f] ||= doc.createTexture(path.basename(f)).setImage(new Uint8Array(fs.readFileSync(f))).setMimeType(/\.png$/i.test(f) ? "image/png" : "image/jpeg"));
      if (maps[m.getName()]) m.setBaseColorTexture(load(maps[m.getName()]));
      if (normals[m.getName()] && await isNormalMap(normals[m.getName()])) m.setNormalTexture(load(normals[m.getName()]));
    }
    if (Object.keys(tex).length) { doc.getRoot().setExtras({ ...doc.getRoot().getExtras(), fbxTextures: true }); console.log(`  textures: ${Object.keys(tex).map(f => path.basename(f)).join(", ")}`); }
    return doc;
  }
  if (ext === ".gltf") return readGltf(file);
  if (ext === ".glb") return io.read(file);
  die(`unsupported model type ${ext} (use .gltf, .glb or .fbx)`);
}

// ---------- writing ----------
// Geometry: weld + reorder + quantize + meshopt — no visible change, a fraction of the size.
// Textures become WebP, no bigger than the canvas ever shows them.
async function writeModel(doc, out) {
  for (const a of doc.getRoot().listAnimations()) a.dispose();
  const tex = textureCompress({ encoder: sharp, targetFormat: "webp", resize: [TEX_SIZE, TEX_SIZE], quality: WEBP_Q });
  await doc.transform(dedup(), weld(), prune({ keepLeaves: true, keepAttributes: true }), tex, reorder({ encoder: MeshoptEncoder, target: "size" }), quantize());
  doc.createExtension(EXTMeshoptCompression).setRequired(true)
    .setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.QUANTIZE });
  fs.mkdirSync(path.dirname(out), { recursive: true });
  await io.write(out, doc);
  return fs.statSync(out).size;
}

// the standard skeleton's body: just the skinned body mesh (eyes, eyebrows, hair dropped),
// bones renamed to the app's names, unused vertex data removed
function prepareBody(doc) {
  const root = doc.getRoot();
  const verts = m => m.listPrimitives().reduce((a, p) => a + p.getAttribute("POSITION").getCount(), 0);
  const skinnedNodes = root.listNodes().filter(n => n.getMesh() && n.getSkin());
  if (!skinnedNodes.length) die("no skinned mesh in this file");
  const body = skinnedNodes.reduce((a, b) => (verts(b.getMesh()) > verts(a.getMesh()) ? b : a));
  for (const n of root.listNodes()) if (n.getMesh() && n !== body) { console.log(`  dropping mesh "${n.getMesh().getName()}"`); n.getMesh().dispose(); n.dispose(); }
  for (const p of body.getMesh().listPrimitives()) {
    for (const s of p.listSemantics()) if (!KEEP_ATTRS.has(s)) p.setAttribute(s, null);
  }
  for (const s of root.listSkins()) for (const j of s.listJoints()) j.setName(canonical(j.getName()));
  for (const m of root.listMaterials()) m.setBaseColorFactor([1, 1, 1, 1]);
  addHeadTop(doc);
}

// The app sizes the hero to your head using Head -> HeadTop_End. Rigs without that marker made it guess
// from shoulder width, which shrank broad-shouldered bodies. Put it at the real top of the head instead.
function addHeadTop(doc) {
  const root = doc.getRoot();
  if (root.listNodes().some(n => n.getName() === "HeadTop_End")) return;
  const head = root.listNodes().find(n => n.getName() === "Head");
  if (!head) die("no Head bone");
  const top = getBounds(root.listScenes()[0]).max[1];   // body stands upright in its rest pose: highest point = top of head
  const hw = head.getWorldTranslation();
  const local = transformPoint(invert4(head.getWorldMatrix()), [hw[0], top, hw[2]]);
  head.addChild(doc.createNode("HeadTop_End").setTranslation(local));
  console.log(`  head top marker added (${(top - hw[1]).toFixed(3)} above the Head bone)`);
}
const transformPoint = (m, [x, y, z]) => [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]];
function invert4(a) {   // column-major 4x4 inverse
  const [a00, a01, a02, a03, a10, a11, a12, a13, a20, a21, a22, a23, a30, a31, a32, a33] = a;
  const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10, b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12, b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30, b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
  const d = 1 / (b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06);
  return [
    (a11 * b11 - a12 * b10 + a13 * b09) * d, (a02 * b10 - a01 * b11 - a03 * b09) * d, (a31 * b05 - a32 * b04 + a33 * b03) * d, (a22 * b04 - a21 * b05 - a23 * b03) * d,
    (a12 * b08 - a10 * b11 - a13 * b07) * d, (a00 * b11 - a02 * b08 + a03 * b07) * d, (a32 * b02 - a30 * b05 - a33 * b01) * d, (a20 * b05 - a22 * b02 + a23 * b01) * d,
    (a10 * b10 - a11 * b08 + a13 * b06) * d, (a01 * b08 - a00 * b10 - a03 * b06) * d, (a30 * b04 - a31 * b02 + a33 * b00) * d, (a21 * b02 - a20 * b04 - a23 * b00) * d,
    (a11 * b07 - a10 * b09 - a12 * b06) * d, (a00 * b09 - a01 * b07 + a02 * b06) * d, (a31 * b01 - a30 * b03 - a32 * b00) * d, (a20 * b03 - a21 * b01 + a22 * b00) * d,
  ];
}

// ---------- outfits: a hero's own 3D model fitted onto a base body's skeleton ----------
// Every part of the outfit is moved onto the matching bone of the body (shoulder onto shoulder, each finger
// joint onto its finger joint), scaled to the body, and re-weighted to the body's skeleton. The result is
// the outfit alone (the body isn't included), skinned to the standard 65-bone skeleton with full fingers,
// keeping the outfit's own textures and materials.
const v3 = {
  sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], add: (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]],
  scl: (a, k) => [a[0] * k, a[1] * k, a[2] * k], dot: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
  cross: (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
  len: a => Math.hypot(a[0], a[1], a[2]),
};
v3.norm = a => v3.scl(a, 1 / (v3.len(a) || 1));
function mul4(a, b) {   // column-major
  const o = new Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  return o;
}
const xfDir = (m, v) => [m[0] * v[0] + m[4] * v[1] + m[8] * v[2], m[1] * v[0] + m[5] * v[1] + m[9] * v[2], m[2] * v[0] + m[6] * v[1] + m[10] * v[2]];
// rotation (3x3, row-major) turning unit vector a onto unit vector b
function rotBetween(a, b) {
  const c = v3.dot(a, b);
  if (c > 0.99999) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  let ax = v3.cross(a, b);
  if (v3.len(ax) < 1e-6) ax = Math.abs(a[0]) < 0.9 ? v3.cross(a, [1, 0, 0]) : v3.cross(a, [0, 1, 0]);
  const [x, y, z] = v3.norm(ax), s = Math.sqrt(Math.max(0, 1 - c * c)), t = 1 - c;
  return [t * x * x + c, t * x * y - s * z, t * x * z + s * y, t * x * y + s * z, t * y * y + c, t * y * z - s * x, t * x * z - s * y, t * y * z + s * x, t * z * z + c];
}
const rot = (m, v) => [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]];

// the next joint a bone points at (its direction is matched between outfit and body)
function childJoint(n) {
  let m;
  if ((m = /^(Left|Right)Hand(Thumb|Index|Middle|Ring|Pinky)(\d)$/.exec(n))) return `${m[1]}Hand${m[2]}${+m[3] + 1}`;
  if ((m = /^(Left|Right)(Shoulder|Arm|ForeArm|Hand|UpLeg|Leg|Foot)$/.exec(n))) return m[1] + { Shoulder: "Arm", Arm: "ForeArm", ForeArm: "Hand", Hand: "HandMiddle1", UpLeg: "Leg", Leg: "Foot", Foot: "ToeBase" }[m[2]];
  return { Hips: "Spine", Spine: "Spine1", Spine1: "Spine2", Spine2: "Neck", Neck: "Head", Head: "HeadTop_End" }[n] || null;
}

// rest-pose (skinned) geometry of every skinned mesh in a document, in world space
function skinnedGeometry(doc) {
  const out = [];
  for (const node of doc.getRoot().listNodes()) {
    const skin = node.getSkin(), mesh = node.getMesh();
    if (!skin || !mesh) continue;
    const joints = skin.listJoints(), ibm = skin.getInverseBindMatrices().getArray();
    const skinM = joints.map((j, i) => mul4(j.getWorldMatrix(), Array.from(ibm.subarray(i * 16, i * 16 + 16))));
    for (const prim of mesh.listPrimitives()) {
      const P = prim.getAttribute("POSITION"), N = prim.getAttribute("NORMAL"), UV = prim.getAttribute("TEXCOORD_0");
      const JI = prim.getAttribute("JOINTS_0"), W = prim.getAttribute("WEIGHTS_0"), I = prim.getIndices();
      if (!P || !JI || !W) continue;
      const g = { material: prim.getMaterial(), pos: [], nrm: [], uv: [], infl: [], idx: [] };
      const v = [], n = [0, 1, 0], t = [0, 0], j4 = [], w4 = [];
      for (let i = 0; i < P.getCount(); i++) {
        P.getElement(i, v); if (N) N.getElement(i, n); if (UV) UV.getElement(i, t); JI.getElement(i, j4); W.getElement(i, w4);
        let p = [0, 0, 0], q = [0, 0, 0];
        const infl = [];
        for (let k = 0; k < 4; k++) {
          if (!w4[k]) continue;
          p = v3.add(p, v3.scl(transformPoint(skinM[j4[k]], v), w4[k]));
          q = v3.add(q, v3.scl(xfDir(skinM[j4[k]], n), w4[k]));
          infl.push([canonical(joints[j4[k]].getName()), w4[k], joints[j4[k]]]);
        }
        g.pos.push(p); g.nrm.push(v3.norm(q)); g.uv.push([t[0], t[1]]); g.infl.push(infl);
      }
      if (I) for (let i = 0; i < I.getCount(); i++) g.idx.push(I.getScalar(i)); else for (let i = 0; i < P.getCount(); i++) g.idx.push(i);
      out.push(g);
    }
  }
  return out;
}

// Models made of rigid pieces with no skeleton (armour): joints come from a front-view pose file
// (rig.json: 33 MediaPipe pose points measured on a front render, x/y in 0..1 of the model's frame) and
// every piece is pinned whole to the bone of the body segment it's nearest to — plates never stretch.
function rigidGeometry(doc, rigPoints, style) {
  const root = doc.getRoot();
  const bounds = getBounds(root.listScenes()[0]);
  const c = bounds.min.map((v, i) => (v + bounds.max[i]) / 2), size = bounds.max.map((v, i) => v - bounds.min[i]);
  const viewH = size[1] * 1.05, viewW = viewH * 500 / 800;                     // same frame as js/avatar3d.js rigFrame
  const J = i => [c[0] + (rigPoints[i].x - 0.5) * viewW, c[1] + (0.5 - rigPoints[i].y) * viewH, c[2]];
  const lerp = (a, b, t) => v3.add(a, v3.scl(v3.sub(b, a), t));
  const shL = J(11), shR = J(12), hipL = J(23), hipR = J(24), nose = J(0);
  const shMid = lerp(shL, shR, 0.5), hipMid = lerp(hipL, hipR, 0.5);
  const JO = {
    Hips: hipMid, Spine: lerp(hipMid, shMid, 0.15), Spine1: lerp(hipMid, shMid, 0.45), Spine2: lerp(hipMid, shMid, 0.75),
    Neck: lerp(shMid, nose, 0.2), Head: lerp(shMid, nose, 0.55),
  };
  JO.HeadTop_End = v3.add(nose, v3.scl(v3.sub(nose, JO.Head), 1.1));
  for (const [S, sh, el, wr, hp, kn, an] of [["Left", 11, 13, 15, 23, 25, 27], ["Right", 12, 14, 16, 24, 26, 28]]) {
    JO[S + "Arm"] = J(sh); JO[S + "ForeArm"] = J(el); JO[S + "Hand"] = J(wr);
    JO[S + "HandMiddle1"] = v3.add(J(wr), v3.scl(v3.sub(J(wr), J(el)), 0.45));
    JO[S + "UpLeg"] = J(hp); JO[S + "Leg"] = J(kn); JO[S + "Foot"] = J(an);
  }
  // segments a piece can belong to (front-plane distance), and the bone it's pinned to
  const segs = [
    ["Spine1", JO.Hips, JO.Spine2], ["Spine2", JO.Spine2, JO.Neck], ["Head", JO.Neck, JO.HeadTop_End],
    ...["Left", "Right"].flatMap(S => [
      [S + "Arm", JO[S + "Arm"], JO[S + "ForeArm"]], [S + "ForeArm", JO[S + "ForeArm"], JO[S + "Hand"]], [S + "Hand", JO[S + "Hand"], JO[S + "HandMiddle1"]],
      [S + "UpLeg", JO[S + "UpLeg"], JO[S + "Leg"]], [S + "Leg", JO[S + "Leg"], JO[S + "Foot"]],
      [S + "Foot", JO[S + "Foot"], v3.add(JO[S + "Foot"], [0, -0.05 * size[1], 0])],
    ]),
  ];
  const segDist = (p, a, b) => {
    const ax = b[0] - a[0], ay = b[1] - a[1], t = Math.max(0, Math.min(1, ((p[0] - a[0]) * ax + (p[1] - a[1]) * ay) / (ax * ax + ay * ay || 1)));
    return Math.hypot(p[0] - (a[0] + ax * t), p[1] - (a[1] + ay * t));
  };
  // Iron Man paint job, keyed by the model's original colours (it ships untextured)
  const paint = style === "ironman" ? {
    red: doc.createMaterial("red").setBaseColorFactor([0.5, 0.02, 0.04, 1]).setMetallicFactor(0.8).setRoughnessFactor(0.28),
    gold: doc.createMaterial("gold").setBaseColorFactor([0.75, 0.42, 0.06, 1]).setMetallicFactor(0.85).setRoughnessFactor(0.25),
    dark: doc.createMaterial("dark").setBaseColorFactor([0.03, 0.03, 0.035, 1]).setMetallicFactor(0.8).setRoughnessFactor(0.35),
    glow: doc.createMaterial("glow").setBaseColorFactor([0.8, 0.98, 1, 1]).setEmissiveFactor([0.62, 0.96, 1]).setMetallicFactor(0).setRoughnessFactor(0.5),
  } : null;
  // colour as three.js reports it (linear factor -> exact sRGB hex), the key the old in-app paint job used
  const srgb = x => (x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055);
  const hex = m => { const f = m?.getBaseColorFactor() || [1, 1, 1]; return f.slice(0, 3).map(x => Math.round(srgb(x) * 255).toString(16).padStart(2, "0")).join(""); };

  const geo = [];
  for (const node of root.listNodes()) {
    const mesh = node.getMesh(); if (!mesh) continue;
    const M = node.getWorldMatrix();
    for (const prim of mesh.listPrimitives()) {
      const P = prim.getAttribute("POSITION"), N = prim.getAttribute("NORMAL"), UV = prim.getAttribute("TEXCOORD_0"), I = prim.getIndices();
      const g = { material: prim.getMaterial(), pos: [], nrm: [], uv: [], infl: [], idx: [] };
      const v = [], n = [0, 1, 0], t = [0, 0];
      let ctr = [0, 0, 0];
      for (let i = 0; i < P.getCount(); i++) {
        P.getElement(i, v); if (N) N.getElement(i, n); if (UV) UV.getElement(i, t);
        const wp = transformPoint(M, v); g.pos.push(wp); g.nrm.push(v3.norm(xfDir(M, n))); g.uv.push([t[0], t[1]]);
        ctr = v3.add(ctr, wp);
      }
      ctr = v3.scl(ctr, 1 / P.getCount());
      let best = segs[0][0], bd = Infinity;
      for (const [name, a, b] of segs) { const d = segDist(ctr, a, b); if (d < bd) { bd = d; best = name; } }
      g.infl = g.pos.map(() => [[best, 1, null]]);
      if (I) for (let i = 0; i < I.getCount(); i++) g.idx.push(I.getScalar(i)); else for (let i = 0; i < P.getCount(); i++) g.idx.push(i);
      if (paint) {
        const h = hex(g.material);
        g.material = h === "5accbb" ? paint.glow : h === "380000" ? paint.red : best === "Head" && ctr[2] > c[2] ? paint.gold : paint.dark;
      }
      geo.push(g);
    }
  }
  return { geo, JO };
}

function fitOutfit(bodyDoc, outfitDoc, { texture, textureFlip = true, rig, style, headScale = 1, fit = "outfit" } = {}) {
  const broot = bodyDoc.getRoot(), oroot = outfitDoc.getRoot();
  const rigid = !oroot.listSkins().length;
  if (rigid && !rig) die("this outfit has no skeleton: rig it at mixamo.com, or pass --rig rig.json for rigid armour pieces");
  const bodyNode = broot.listNodes().find(n => n.getSkin() && n.getMesh());
  const bskin = bodyNode.getSkin(), bjoints = bskin.listJoints(), bibm = bskin.getInverseBindMatrices().getArray();
  const JB = {}; for (const n of broot.listNodes()) JB[n.getName()] = n.getWorldTranslation();
  // Turn the outfit to face the way the body faces. Some exports face sideways (3ds Max Biped models often
  // face +x): the torso then got turned to the camera, but the head, driven by your face against the rest
  // pose, stayed 90° off. Judged from the shoulder line, turning about the vertical axis only.
  if (!rigid) {
    const at = nm => oroot.listNodes().find(n => canonical(n.getName()) === nm)?.getWorldTranslation();
    const oL = at("LeftArm"), oR = at("RightArm");
    if (oL && oR && JB.LeftArm && JB.RightArm) {
      const a = v3.norm([oL[0] - oR[0], 0, oL[2] - oR[2]]), b = v3.norm([JB.LeftArm[0] - JB.RightArm[0], 0, JB.LeftArm[2] - JB.RightArm[2]]);
      const angle = Math.atan2(a[2] * b[0] - a[0] * b[2], v3.dot(a, b));
      if (Math.abs(angle) > 0.35) {
        const turn = outfitDoc.createNode("face-forward").setRotation([0, Math.sin(angle / 2), 0, Math.cos(angle / 2)]);
        for (const scene of oroot.listScenes()) for (const n of scene.listChildren()) { scene.removeChild(n); turn.addChild(n); }
        oroot.listScenes()[0].addChild(turn);
        console.log(`  turned ${Math.round(angle * 180 / Math.PI)}° to face forward`);
      }
    }
  }
  let JO = {}, geo;
  if (rigid) ({ geo, JO } = rigidGeometry(outfitDoc, rig, style));
  else for (const n of oroot.listNodes()) JO[canonical(n.getName())] = n.getWorldTranslation();
  const bIndex = new Map(bjoints.map((j, i) => [j.getName(), i]));
  for (const need of ["Hips", "Head", "LeftArm", "RightArm"]) if (!JO[need]) die(`the outfit's skeleton has no ${need} bone (rig it at mixamo.com first)`);

  // body-space transform of each outfit joint: scale to the body, then rotate the bone onto the body's bone
  const s = (JB.Head[1] - JB.Hips[1]) / (JO.Head[1] - JO.Hips[1]);
  // per bone: rotation onto the body's bone, plus a stretch along the bone so its length matches the body's
  // (bodies have different proportions — without this, thighs and shins don't meet at the knee)
  const R = {}, STRETCH = {};
  const rotOf = n => {
    if (R[n]) return R[n];
    const c = childJoint(n);
    if (c && JO[c] && JB[c] && JO[n] && JB[n]) {
      let o = v3.sub(JO[c], JO[n]), b = v3.sub(JB[c], JB[n]);
      // feet: match only where the foot points, not its tilt (toe joints sit at different heights per rig,
      // and tilting the shoe shows its sole)
      if (/Foot$/.test(n)) { o = [o[0], 0, o[2]]; b = [b[0], 0, b[2]]; }
      if (!/Hand(Thumb|Index|Middle|Ring|Pinky)/.test(n)) STRETCH[n] = { axis: v3.norm(o), k: Math.min(1.6, Math.max(0.6, v3.len(b) / (s * v3.len(o) || 1))) };
      return (R[n] = rotBetween(v3.norm(o), v3.norm(b)));
    }
    return (R[n] = [1, 0, 0, 0, 1, 0, 0, 0, 1]);
  };
  const place = (n, p, o) => {   // outfit point p, attached to joint n (outfit position o) -> body space
    let d = v3.scl(v3.sub(p, o), s);
    const st = STRETCH[n];
    // the head keeps its shape: scaled evenly (stretching it along the bone made it tall and narrow)
    if (n === "Head") d = v3.scl(d, (st ? st.k : 1) * headScale);
    else if (n === "Neck") d = v3.scl(d, st ? st.k : 1);    // same for the neck: a lengthened neck went thin
    else if (st) { const along = v3.dot(d, st.axis); if (along > 0) d = v3.add(d, v3.scl(st.axis, along * (st.k - 1))); }
    return v3.add(JB[n], rot(R[n], d));
  };
  // outfit joints the body doesn't have (twist bones, knee/hood helpers…) follow the body bone they physically
  // lie along. (Not the hierarchy: some rigs hang forearm twist bones off the upper arm.)
  const bones = [...bIndex.keys()].filter(n => JO[n] && childJoint(n) && JO[childJoint(n)]).map(n => [n, JO[n], JO[childJoint(n)]]);
  const nearestBone = p => {
    let best = "Hips", bd = Infinity;
    for (const [n, a, b] of bones) {
      const ab = v3.sub(b, a), t = Math.max(0, Math.min(1, v3.dot(v3.sub(p, a), ab) / (v3.dot(ab, ab) || 1)));
      const d = v3.len(v3.sub(p, v3.add(a, v3.scl(ab, t))));
      if (d < bd) { bd = d; best = n; }
    }
    nearestDist = bd;
    return best;
  };
  // props parked away from the body in the rest pose (a game shield or weapon an animation moves into the
  // hand) have no place to go on a live body: their parts are dropped
  let nearestDist = 0;
  const oParent = new Map(); for (const n of oroot.listNodes()) for (const c of n.listChildren()) oParent.set(c, n);
  const far = new Set(), reach = JO.Head && JO.Hips ? v3.len(v3.sub(JO.Head, JO.Hips)) * 0.55 : Infinity;
  const extra = new Map();
  const target = (name, node) => {
    if (bIndex.has(name)) return name;
    if (!extra.has(node)) {
      // face rigs (eye, lip, cheek, jaw bones under the head) move with the head: by distance alone, parts
      // of the face went to the neck or chest and the face tore apart when the head turned
      let underHead = false;
      for (let n = node && oParent.get(node); n; n = oParent.get(n)) { const c = canonical(n.getName()); if (c === "Head") { underHead = true; break; } if (bIndex.has(c)) break; }
      extra.set(node, underHead ? "Head" : nearestBone(node ? node.getWorldTranslation() : JO.Hips));
      if (underHead) return "Head";
      // far from the body AND far from its own parent (a cape's lower bones are far from the body, but each
      // hangs close to the one above it)
      const par = node && oParent.get(node);
      if (node && nearestDist > reach && (!par || v3.len(v3.sub(node.getWorldTranslation(), par.getWorldTranslation())) > reach * 1.3)) far.add(node);
    }
    return extra.get(node);
  };

  if (!rigid) geo = skinnedGeometry(outfitDoc);
  if (!geo.length) die("no mesh found in the outfit");
  // fingers the outfit rigs with fewer than 3 joints (game rigs use 1 or 2): the last one is spread over
  // the body's remaining joints by where each point sits along the finger, so the whole finger can curl.
  // shortFinger(name) = that joint's number (1 or 2) when it's the finger's last rigged joint, else 0.
  const weighted = new Set(); for (const g of geo) for (const infl of g.infl) for (const [nm] of infl) weighted.add(nm);
  const shortFinger = nm => {
    const m = /^(.*Hand(?:Thumb|Index|Middle|Ring|Pinky))([12])$/.exec(nm);
    if (!m) return 0;
    for (let j = +m[2] + 1; j <= 3; j++) if (weighted.has(m[1] + j)) return 0;
    return +m[2];
  };
  let split = 0;
  const splitFinger = (nm, p, weight, w, J = JB) => {
    const k0 = shortFinger(nm), last = 3 - k0;                                // chain index of joint 3
    const chain = [];
    for (let k = k0; k <= 4; k++) { const x = nm.slice(0, -1) + k; if (!J[x]) break; chain.push(x); }
    let best = 0, bd = Infinity, bt = 0;
    for (let k = 0; k + 1 < chain.length; k++) {
      const a = J[chain[k]], b = J[chain[k + 1]], ab = v3.sub(b, a);
      const t = Math.max(0, Math.min(1, v3.dot(v3.sub(p, a), ab) / (v3.dot(ab, ab) || 1)));
      const d = v3.len(v3.sub(p, v3.add(a, v3.scl(ab, t))));
      if (d < bd) { bd = d; best = k; bt = t; }
    }
    const j0 = chain[Math.min(best, last)], j1 = chain[Math.min(best + 1, last)];
    const blend = best < last ? Math.max(0, (bt - 0.75) / 0.5) : 0;          // soften the crease at each knuckle
    for (const [j, f] of [[j0, 1 - blend], [j1, blend]]) if (f > 0 && bIndex.has(j)) w.set(j, (w.get(j) || 0) + weight * f);
  };
  const B = mul4(bjoints[0].getWorldMatrix(), Array.from(bibm.subarray(0, 16))), Binv = invert4(B);

  // fit "outfit" (default): keep the hero's own shape and move the standard skeleton's joints into it —
  // the outfit isn't deformed at all; only the bone names, hierarchy and 3-joint fingers come from the body.
  // fit "body": reshape the outfit to the body's proportions instead (every hero the same build).
  const toBody = p => v3.add(JB.Hips, v3.scl(v3.sub(p, JO.Hips), s));
  const JN = {};
  if (fit === "outfit") {
    for (const j of bjoints) if (JO[j.getName()]) JN[j.getName()] = toBody(JO[j.getName()]);
    // short fingers: put the missing knuckles along the outfit's own finger. The tip is the farthest point
    // of the mesh the last joint owns: game rigs' "_end" nodes often point sideways rather than down the
    // finger, which made fingers bend backwards. The end node is used only when the joint owns no mesh.
    const tipOf = {};
    for (const g of geo) g.infl.forEach((infl, i) => {
      const d = infl.reduce((a, x) => (x[1] > a[1] ? x : a), ["", 0]);
      if (d[1] < 0.5 || !shortFinger(d[0]) || !JO[d[0]]) return;
      const dist = v3.len(v3.sub(g.pos[i], JO[d[0]]));
      if (!tipOf[d[0]] || dist > tipOf[d[0]].dist) tipOf[d[0]] = { dist, p: g.pos[i] };
    });
    for (const S of ["Left", "Right"]) for (const F of ["Thumb", "Index", "Middle", "Ring", "Pinky"]) {
      const x = k => `${S}Hand${F}${k}`;
      for (const k of [1, 2]) {
        const tipO = tipOf[x(k)]?.p || JO[x(k + 1)];
        if (!JN[x(k)] || shortFinger(x(k)) !== k || !tipO) continue;
        const a = JN[x(k)], tip = toBody(tipO), lerp = t => v3.add(a, v3.scl(v3.sub(tip, a), t));
        if (k === 1) { JN[x(2)] = lerp(0.42); JN[x(3)] = lerp(0.72); } else JN[x(3)] = lerp(0.52);
        JN[x(4)] = tip;
      }
    }
    // top of the head = highest point of the outfit's head (the app sizes the hero to your head with it)
    let top = -Infinity;
    for (const g of geo) g.infl.forEach((infl, i) => { const d = infl.reduce((a, x) => (x[1] > a[1] ? x : a), ["", 0]); if (target(d[0], d[2]) === "Head") top = Math.max(top, toBody(g.pos[i])[1]); });
    if (JN.Head && top > JN.Head[1]) JN.HeadTop_End = [JN.Head[0], top, JN.Head[2]];
    // joints the outfit doesn't define (a rig with no middle finger, one spine bone fewer): turn the body's
    // offset the way the outfit's parent bone is turned, and scale it the same. Keeping the body's offset as
    // it was pointed Superman's hand sideways while his mesh hangs along the forearm: the hand drooped 45°.
    const parent = new Map(); for (const n of broot.listNodes()) for (const c of n.listChildren()) parent.set(c, n);
    broot.listScenes()[0].traverse(node => {
      const x = node.getName(), P = parent.get(node), GP = P && parent.get(P);
      if (JN[x] || !P || !GP || !JB[x]) return;
      const p = P.getName(), gp = GP.getName();
      if (!JN[p] || !JN[gp] || !JB[p] || !JB[gp]) return;
      const bodyBone = v3.sub(JB[p], JB[gp]), outBone = v3.sub(JN[p], JN[gp]);
      if (v3.len(bodyBone) < 1e-6 || v3.len(outBone) < 1e-6) return;
      const R = rotBetween(v3.norm(bodyBone), v3.norm(outBone)), k = v3.len(outBone) / v3.len(bodyBone);
      JN[x] = v3.add(JN[p], v3.scl(rot(R, v3.sub(JB[x], JB[p])), Math.min(1.5, Math.max(0.5, k))));
    });
    // move the nodes, parents first
    broot.listScenes()[0].traverse(node => {
      const want = JN[node.getName()];
      if (!want) return;
      const par = parent.get(node);
      node.setTranslation(par ? transformPoint(invert4(par.getWorldMatrix()), want) : want);
    });
    // bind data for the moved skeleton (every joint * its inverse-bind = the same bind-shape matrix B)
    const ibm = new Float32Array(bjoints.length * 16);
    bjoints.forEach((j, i) => ibm.set(mul4(invert4(j.getWorldMatrix()), B), i * 16));
    bskin.getInverseBindMatrices().setArray(ibm);
  }

  // replace the body's mesh with the fitted outfit
  const bmesh = bodyNode.getMesh();
  for (const prim of bmesh.listPrimitives()) { prim.getMaterial()?.dispose(); prim.dispose(); }
  const buffer = broot.listBuffers()[0] || bodyDoc.createBuffer();
  const texCache = new Map();
  const copyTex = t => {
    if (!t) return null;
    if (!texCache.has(t)) texCache.set(t, bodyDoc.createTexture(t.getName()).setImage(t.getImage()).setMimeType(t.getMimeType()));
    return texCache.get(t);
  };
  const flipV = texture ? textureFlip : !!outfitDoc.getRoot().getExtras()?.fbxTextures;
  let override = null;
  if (texture) override = bodyDoc.createTexture("outfit").setImage(new Uint8Array(fs.readFileSync(texture))).setMimeType(/\.png$/i.test(texture) ? "image/png" : "image/jpeg");
  const matCache = new Map();
  const material = m => {
    if (matCache.has(m)) return matCache.get(m);
    const nm = bodyDoc.createMaterial(m?.getName() || "outfit");
    if (m) {
      nm.setBaseColorFactor(m.getBaseColorFactor()).setMetallicFactor(m.getMetallicFactor()).setRoughnessFactor(m.getRoughnessFactor())
        .setEmissiveFactor(m.getEmissiveFactor()).setDoubleSided(m.getDoubleSided()).setAlphaMode(m.getAlphaMode());
      nm.setBaseColorTexture(copyTex(m.getBaseColorTexture())).setNormalTexture(copyTex(m.getNormalTexture()))
        .setMetallicRoughnessTexture(copyTex(m.getMetallicRoughnessTexture())).setEmissiveTexture(copyTex(m.getEmissiveTexture()));
    }
    if (override) nm.setBaseColorTexture(override).setBaseColorFactor([1, 1, 1, 1]);
    matCache.set(m, nm);
    return nm;
  };

  // props parked away from the body (see `far`), with every bone below them: one held by a hand
  // (Thor's hammer) is moved into that hand and follows it; any other (a shield parked on the back) is dropped
  const propOf = node => { for (let n = node; n; n = oParent.get(n)) { if (!n.listChildren) break; target(canonical(n.getName()), n); if (far.has(n)) return n; } return null; };
  const handOf = node => { for (let n = oParent.get(node); n; n = oParent.get(n)) { const c = canonical(n.getName()); if (/^(Left|Right)Hand/.test(c)) return c.replace(/Hand.*/, "Hand"); } return null; };
  const props = new Map();
  let dropped = 0;
  for (const g of geo) {
    const prop = g.infl.map(infl => { const d = infl.reduce((a, x) => (x[1] > a[1] ? x : a), ["", 0, null]); return d[2] ? propOf(d[2]) : null; });
    prop.forEach((pr, i) => {
      if (!pr) return;
      if (!props.has(pr)) props.set(pr, handOf(pr));
      const hand = props.get(pr);
      if (hand && JO[hand]) { g.pos[i] = v3.add(g.pos[i], v3.sub(JO[hand], pr.getWorldTranslation())); g.infl[i] = [[hand, 1, null]]; }
    });
    const idx = [];
    for (let t = 0; t + 2 < g.idx.length; t += 3) {
      const tri = g.idx.slice(t, t + 3);
      if (tri.some(i => prop[i] && !props.get(prop[i]))) dropped++; else idx.push(...tri);
    }
    g.idx = idx;
  }
  for (const [pr, hand] of props) console.log(`  prop "${pr.getName()}" ${hand ? `moved into the ${hand.replace("Hand", " hand").toLowerCase()}` : "dropped (parked away from the body, not held)"}`);
  // keep only the vertices each part uses (FBX exports give every material the whole mesh's vertex list)
  for (const g of geo) {
    const remap = new Map(), keep = [];
    for (const i of g.idx) if (!remap.has(i)) { remap.set(i, keep.length); keep.push(i); }
    if (keep.length === g.pos.length) continue;
    for (const k of ["pos", "nrm", "uv", "infl"]) g[k] = keep.map(i => g[k][i]);
    g.idx = g.idx.map(i => remap.get(i));
  }
  let verts = 0;
  for (const g of geo) {
    const n = g.pos.length, P = new Float32Array(n * 3), N = new Float32Array(n * 3), T = new Float32Array(n * 2);
    const Jx = new Uint16Array(n * 4), Wx = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) {
      let p = [0, 0, 0], q = [0, 0, 0];
      const w = new Map();
      if (fit === "outfit") {
        p = toBody(g.pos[i]); q = g.nrm[i];
        for (const [name, weight, node] of g.infl[i]) { const t = target(name, node); w.set(t, (w.get(t) || 0) + weight); }
      } else for (const [name, weight, node] of g.infl[i]) {
        const t = target(name, node), r = rotOf(t), o = JO[t] || JO[name];
        p = v3.add(p, v3.scl(place(t, g.pos[i], o), weight));
        q = v3.add(q, v3.scl(rot(r, g.nrm[i]), weight));
        w.set(t, (w.get(t) || 0) + weight);
      }
      for (const [t, weight] of [...w]) if (shortFinger(t)) { w.delete(t); splitFinger(t, p, weight, w, fit === "outfit" ? JN : JB); split++; }
      const lp = transformPoint(Binv, p), ln = v3.norm(xfDir(Binv, q));
      P.set(lp, i * 3); N.set(ln, i * 3);
      T.set([g.uv[i][0], flipV ? 1 - g.uv[i][1] : g.uv[i][1]], i * 2);
      const top = [...w].sort((a, b) => b[1] - a[1]).slice(0, 4), sum = top.reduce((a, x) => a + x[1], 0) || 1;
      top.forEach(([name, weight], k) => { Jx[i * 4 + k] = bIndex.get(name); Wx[i * 4 + k] = weight / sum; });
    }
    const acc = (type, arr) => bodyDoc.createAccessor().setType(type).setArray(arr).setBuffer(buffer);
    const prim = bodyDoc.createPrimitive()
      .setAttribute("POSITION", acc("VEC3", P)).setAttribute("NORMAL", acc("VEC3", N)).setAttribute("TEXCOORD_0", acc("VEC2", T))
      .setAttribute("JOINTS_0", acc("VEC4", Jx)).setAttribute("WEIGHTS_0", acc("VEC4", Wx))
      .setIndices(acc("SCALAR", new Uint32Array(g.idx))).setMaterial(material(g.material));
    bmesh.addPrimitive(prim);
    verts += n;
  }
  if (split) console.log(`  short fingers spread over 3 joints (${split.toLocaleString()} weights) so they can curl`);
  return { verts, scale: s };
}

async function writeThumb(src, out) {
  await sharp(src).resize(THUMB, THUMB, { fit: "cover", position: "attention" }).webp({ quality: 80 }).toFile(out);
}

// ---------- commands ----------
const COMMANDS = {
  async add([id], f) {
    if (!id || !/^[a-z0-9-]+$/.test(id)) die("usage: add <id> (lowercase letters, digits, dashes) --name \"Name\" --body male|female --outfit model.glb");
    if (!f.body) die("--body male|female is required");
    if (!f.outfit) die("--outfit model is required (the hero's own 3D model, fitted onto the body)");
    const body = bodyArg(f.body), m = readManifest();
    const dir = path.join(ASSETS, "heroes", id);
    fs.mkdirSync(dir, { recursive: true });
    // rebuilding an existing hero keeps its name, colours, scene and power unless a flag changes them
    const was = m.heroes[id];
    if (!f.name && !was) die("--name is required");
    const entry = { id, name: f.name || was.name };
    if (f.colors || !was) {
      const [c1, c2] = String(f.colors || "#888888,#333333").split(",").map(s => s.trim());
      Object.assign(entry, { swatch: [c1, c2 || c1], accent: c1, glow: c2 || c1 });
    }
    if (f.accent) entry.accent = f.accent;
    if (f.glow) entry.glow = f.glow;
    if (f.scene || !was) entry.scene = f.scene || "blur";
    if (f.power || !was) entry.power = f.power && f.power !== "none" ? f.power : null;
    if (f.move) entry.move = f.move;

    // the hero's own model, fitted onto the standard skeleton (see fitOutfit)
    const bodyDoc = await readModel(BODY_SOURCES[body] ? path.join(import.meta.dirname, BODY_SOURCES[body]) : die(`no source for the ${body} body`));
    const quiet = console.log; console.log = () => {}; prepareBody(bodyDoc); console.log = quiet;
    if (f.hair) hairColor = f.hair;
    const outfitDoc = await readModel(f.outfit);
    printReport("outfit", outfitDoc);
    const rig = f.rig ? JSON.parse(fs.readFileSync(f.rig, "utf8")) : null;
    const { verts, scale } = fitOutfit(bodyDoc, outfitDoc, { texture: f.texture, textureFlip: !f["texture-gltf"], rig, style: f.style, headScale: f["head-scale"] ? +f["head-scale"] : 1, fit: f.fit || "outfit" });
    const out = path.join(dir, "outfit.glb");
    const total = await writeModel(bodyDoc, out);
    entry.model = { model: url(out) };
    entry.outfit = { body };
    console.log(`  fitted ${verts.toLocaleString()} vertices onto the ${body} skeleton (scale ×${scale.toFixed(3)})`);
    if (f.photo) { const p = path.join(dir, "photo.jpg"); await sharp(f.photo).resize(1080, 1620, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 82 }).toFile(p); entry.photo = url(p); }
    if (f.thumb || f.photo) { const t = path.join(dir, "thumb.webp"); await writeThumb(f.thumb || f.photo, t); entry.thumb = url(t); }

    const existed = !!m.heroes[id];
    const prev = m.heroes[id] || {};
    delete prev.model; delete prev.outfit;
    m.heroes[id] = { ...prev, ...entry };
    writeManifest(m);
    ok(`${existed ? "updated" : "added"} ${entry.name} (${id}) on the ${body} body: ${kb(total)} to download when picked`);
    if (!f.thumb && !f.photo) console.log("  tip: --thumb picture.jpg gives it a picker thumbnail");
  },

  async check([file]) {
    if (!file) die("usage: check <file>");
    printReport(path.basename(file), await readModel(file), fs.statSync(file).size);
  },

  async list() {
    const m = readManifest();
    for (const h of Object.values(m.heroes)) {
      const kind = h.outfit ? `outfit on ${h.outfit.body}` : "photo only";
      console.log(`  ${h.id.padEnd(14)} ${h.name.padEnd(16)} ${kind}${h.power ? "  · " + h.power : ""}`);
    }
  },

  async remove([id]) {
    const m = readManifest();
    if (!m.heroes[id]) die(`no hero "${id}"`);
    delete m.heroes[id]; writeManifest(m);
    ok(`removed ${id} from heroes.json (files in assets/heroes/${id}/ left in place)`);
  },
};

export { readModel, prepareBody, canonical, COMMANDS };

// run as a command only when executed directly (so the helpers above can be imported)
if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
const [cmd, ...rest] = process.argv.slice(2);
if (!COMMANDS[cmd]) { console.log(fs.readFileSync(import.meta.filename, "utf8").split("\n").slice(1, 10).map(l => l.replace(/^\/\/ ?/, "")).join("\n")); process.exit(cmd ? 1 : 0); }
const { pos, flags } = args(rest);
await COMMANDS[cmd](pos, flags);
}
