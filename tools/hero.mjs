#!/usr/bin/env node
// Suit Up hero pipeline. Every hero is a suit (a texture) worn by one of two base bodies, male or female.
// It turns source files into small web-ready assets and registers them in frontend/assets/heroes.json.
// See tools/README.md.
//
//   node hero.mjs base <male|female> <body.gltf|.glb|.fbx> [--normal normal.png]   register a base body
//   node hero.mjs template [male|female]                    UV layout to paint suits on -> tools/out/
//   node hero.mjs add <id> --name "Name" --body <male|female> --suit suit.png [--finish metal]
//        [--attach helmet.glb:Head ...] --colors "#c4142b,#1c3f9e" --power web|repulsor|none
//        --move "tip" --scene nyc|corridor|reactor|blur --thumb picture.jpg --photo reference.jpg
//   node hero.mjs check <file>                              size, triangles, skeleton report
//   node hero.mjs list | remove <id>
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { NodeIO, getBounds } from "@gltf-transform/core";
import { ALL_EXTENSIONS, EXTMeshoptCompression } from "@gltf-transform/extensions";
import { dedup, prune, weld, reorder, quantize } from "@gltf-transform/functions";
import { MeshoptDecoder, MeshoptEncoder } from "meshoptimizer";
import sharp from "sharp";

const FRONTEND = path.resolve(import.meta.dirname, "..", "frontend");
const ASSETS = path.join(FRONTEND, "assets");
const MANIFEST = path.join(ASSETS, "heroes.json");
const OUT = path.join(import.meta.dirname, "out");          // local-only outputs (UV templates), not deployed
const BODIES = ["male", "female"];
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
const readManifest = () => { const m = JSON.parse(fs.readFileSync(MANIFEST, "utf8")); m.bodies ||= {}; return m; };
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
function canonical(raw) {
  const n = raw.replace(/\s/g, "_").replace(/^mixamorig[:_]?/, "");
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
async function fbxToGlb(file) {
  const THREE = await import("three");
  THREE.TextureLoader.prototype.load = () => new THREE.Texture();   // no DOM images in Node
  globalThis.FileReader ??= class {                                  // GLTFExporter (binary) needs a FileReader
    readAsArrayBuffer(b) { b.arrayBuffer().then(r => { this.result = r; this.onloadend?.(); this.onload?.(); }); }
  };
  const { FBXLoader } = await import("three/examples/jsm/loaders/FBXLoader.js");
  const { GLTFExporter } = await import("three/examples/jsm/exporters/GLTFExporter.js");
  const b = fs.readFileSync(file);
  const obj = new FBXLoader().parse(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength), path.dirname(file) + path.sep);
  obj.traverse(o => {
    if (!o.isMesh) return;
    const plain = m => new THREE.MeshStandardMaterial({ color: m.color ?? new THREE.Color(1, 1, 1), name: m.name });
    o.material = Array.isArray(o.material) ? o.material.map(plain) : plain(o.material);
  });
  obj.animations = [];
  return new Uint8Array(await new GLTFExporter().parseAsync(obj, { binary: true }));
}

// .gltf exports reference texture files that often weren't copied along. The pipeline strips textures
// anyway (suits are separate files), so texture references are dropped here instead of failing.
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
  if (ext === ".fbx") return io.readBinary(await fbxToGlb(file));
  if (ext === ".gltf") return readGltf(file);
  if (ext === ".glb") return io.read(file);
  die(`unsupported model type ${ext} (use .gltf, .glb or .fbx)`);
}

// ---------- writing ----------
// Geometry: weld + reorder + quantize + meshopt — no visible change, a fraction of the size.
// Textures are stripped: the app loads them as separate files (shared body, swappable suits).
async function writeModel(doc, out) {
  for (const t of doc.getRoot().listTextures()) t.dispose();
  for (const a of doc.getRoot().listAnimations()) a.dispose();
  await doc.transform(dedup(), weld(), prune({ keepLeaves: true, keepAttributes: true }), reorder({ encoder: MeshoptEncoder, target: "size" }), quantize());
  doc.createExtension(EXTMeshoptCompression).setRequired(true)
    .setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.QUANTIZE });
  fs.mkdirSync(path.dirname(out), { recursive: true });
  await io.write(out, doc);
  return fs.statSync(out).size;
}

// a base body: just the skinned body mesh (eyes, eyebrows, hair dropped — suits cover the face),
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
    if (!p.getAttribute("TEXCOORD_0")) die("the body has no UVs (TEXCOORD_0) — it can't take suit textures");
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

async function writeTexture(src, out, { size = TEX_SIZE, lossless = false } = {}) {
  if (!fs.existsSync(src)) die(`not found: ${src}`);
  await sharp(src).resize(size, size, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: lossless ? 90 : WEBP_Q }).toFile(out);
  return fs.statSync(out).size;
}

async function writeThumb(src, out) {
  await sharp(src).resize(THUMB, THUMB, { fit: "cover", position: "attention" }).webp({ quality: 80 }).toFile(out);
}

// UV layout of a body as a PNG: paint or AI-texture a suit on top of this so it lines up.
// glTF convention (what AI texturing tools export, and how the app loads suits): v maps to image row v.
async function uvTemplate(doc, out, size = 2048) {
  const lines = [];
  const frac = x => x - Math.floor(x);
  for (const m of doc.getRoot().listMeshes()) for (const p of m.listPrimitives()) {
    const uv = p.getAttribute("TEXCOORD_0"); if (!uv) continue;
    const idx = p.getIndices(), n = idx ? idx.getCount() : uv.getCount(), t = [0, 0];
    const at = i => { uv.getElement(idx ? idx.getScalar(i) : i, t); return [frac(t[0]) * size, frac(t[1]) * size]; };
    for (let i = 0; i + 2 < n; i += 3) {
      const [a, b, c] = [at(i), at(i + 1), at(i + 2)];
      if (Math.max(a[0], b[0], c[0]) - Math.min(a[0], b[0], c[0]) > size / 2 || Math.max(a[1], b[1], c[1]) - Math.min(a[1], b[1], c[1]) > size / 2) continue;
      lines.push(`M${a[0].toFixed(1)} ${a[1].toFixed(1)}L${b[0].toFixed(1)} ${b[1].toFixed(1)}L${c[0].toFixed(1)} ${c[1].toFixed(1)}Z`);
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><rect width="100%" height="100%" fill="#fff"/>` +
    `<path d="${lines.join("")}" fill="#e8e8ef" stroke="#30304a" stroke-width="1"/></svg>`;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  await sharp(Buffer.from(svg)).png().toFile(out);
}
const templatePath = body => path.join(OUT, `uv-template-${body}.png`);
const show = p => path.relative(process.cwd(), p);

// ---------- commands ----------
const COMMANDS = {
  async base([body, file], f) {
    bodyArg(body);
    if (!file) die("usage: base <male|female> <body.gltf|.glb|.fbx> [--normal normal.png]");
    const doc = await readModel(file);
    const r = printReport("source", doc);
    if (!r.skinned || r.missingArms.length || r.missingFingers.length) die("a base body needs a complete skeleton including 3-joint fingers (see above)");
    prepareBody(doc);
    // fingerprint of the UV layout: suits only need repainting when this changes
    const uvHash = crypto.createHash("sha1");
    for (const mesh of doc.getRoot().listMeshes()) for (const prim of mesh.listPrimitives()) uvHash.update(Buffer.from(prim.getAttribute("TEXCOORD_0").getArray().buffer));
    const uv = uvHash.digest("hex").slice(0, 8);
    await uvTemplate(doc, templatePath(body));
    const out = path.join(ASSETS, "base", `${body}.glb`);
    const size = await writeModel(doc, out);
    const m = readManifest(), before = m.bodies[body]?.uv;
    m.bodies[body] = { model: url(out), uv };
    let total = size;
    if (f.normal) {
      // muscle / seam detail under every suit on this body
      const n = path.join(ASSETS, "base", `${body}-normal.webp`);
      total += await writeTexture(f.normal, n, { lossless: true });
      m.bodies[body].normal = url(n);
    }
    writeManifest(m);
    printReport("optimised", await io.read(out), size);
    ok(`${body} body -> ${rel(out)}${f.normal ? " + normal map" : ""} (${kb(total)}, downloaded once for all ${body} heroes)`);
    ok(`UV template -> ${show(templatePath(body))} (paint ${body} suits on this layout)`);
    const suits = Object.values(m.heroes).filter(h => h.suit?.body === body).map(h => h.id);
    if (suits.length && before && before !== uv) warn(`the ${body} body's UV layout changed: these suits were painted for the old one and need repainting: ${suits.join(", ")}`);
  },

  async template([body]) {
    const m = readManifest();
    for (const b of body ? [bodyArg(body)] : BODIES) {
      if (!m.bodies[b]) { warn(`no ${b} body yet — run: base ${b} <file>`); continue; }
      await uvTemplate(await io.read(path.join(FRONTEND, m.bodies[b].model.split("?")[0])), templatePath(b));
      ok(`UV template -> ${show(templatePath(b))}`);
    }
  },

  async add([id], f) {
    if (!id || !/^[a-z0-9-]+$/.test(id)) die("usage: add <id> (lowercase letters, digits, dashes) --name \"Name\" --body male|female --suit suit.png");
    if (!f.name) die("--name is required");
    if (!f.body) die("--body male|female is required");
    if (!f.suit) die("--suit is required (a texture painted on that body's UV template — see: template)");
    const body = bodyArg(f.body), m = readManifest();
    if (!m.bodies[body]) die(`no ${body} body yet — run: base ${body} <file>`);
    const dir = path.join(ASSETS, "heroes", id);
    fs.mkdirSync(dir, { recursive: true });
    const [c1, c2] = String(f.colors || "#888888,#333333").split(",").map(s => s.trim());
    const entry = {
      id, name: f.name, swatch: [c1, c2 || c1],
      scene: f.scene || "blur", accent: f.accent || c1, glow: f.glow || c2 || c1,
      power: f.power && f.power !== "none" ? f.power : null,
    };
    if (f.move) entry.move = f.move;

    const suitOut = path.join(dir, "suit.webp");
    let total = await writeTexture(f.suit, suitOut);
    entry.suit = { body, texture: url(suitOut) };
    if (f.finish && f.finish !== "fabric") {
      if (f.finish !== "metal") die("--finish must be fabric or metal");
      entry.suit.finish = "metal";
    }
    for (const a of f.attach || []) {
      const [file, bone] = String(a).split(":");
      if (!file || !bone) die(`--attach needs file:Bone, e.g. helmet.glb:Head (got "${a}")`);
      const out = path.join(dir, `attach-${path.basename(file, path.extname(file)).toLowerCase()}.glb`);
      const size = await writeModel(await readModel(file), out);
      total += size;
      (entry.suit.attach ||= []).push({ model: url(out), bone });
      console.log(`  attachment ${path.basename(out)} -> ${bone} (${kb(size)})`);
    }
    if (f.photo) { const p = path.join(dir, "photo.jpg"); await sharp(f.photo).resize(1080, 1620, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 82 }).toFile(p); entry.photo = url(p); }
    if (f.thumb || f.photo) { const t = path.join(dir, "thumb.webp"); await writeThumb(f.thumb || f.photo, t); entry.thumb = url(t); }

    const existed = !!m.heroes[id];
    const prev = m.heroes[id] || {};
    delete prev.model;   // legacy own-model entries become suits
    m.heroes[id] = { ...prev, ...entry };
    writeManifest(m);
    ok(`${existed ? "updated" : "added"} ${f.name} (${id}) on the ${body} body: ${kb(total)} to download when picked`);
    if (!f.thumb && !f.photo) console.log("  tip: --thumb picture.jpg gives it a picker thumbnail");
  },

  async check([file]) {
    if (!file) die("usage: check <file>");
    printReport(path.basename(file), await readModel(file), fs.statSync(file).size);
  },

  async list() {
    const m = readManifest();
    for (const b of BODIES) console.log(`${b} body: ${m.bodies[b]?.model || "(none)"}`);
    for (const h of Object.values(m.heroes)) {
      const kind = h.suit ? `suit on ${h.suit.body}${h.suit.finish ? ` (${h.suit.finish})` : ""}` : h.model ? "own model (legacy)" : "photo";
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

const [cmd, ...rest] = process.argv.slice(2);
if (!COMMANDS[cmd]) { console.log(fs.readFileSync(import.meta.filename, "utf8").split("\n").slice(1, 13).map(l => l.replace(/^\/\/ ?/, "")).join("\n")); process.exit(cmd ? 1 : 0); }
const { pos, flags } = args(rest);
await COMMANDS[cmd](pos, flags);
