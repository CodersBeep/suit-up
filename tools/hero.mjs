#!/usr/bin/env node
// Suit Up hero pipeline — turns source models/textures into small web-ready hero assets and registers
// them in frontend/assets/heroes.json. See tools/README.md for the workflow.
//
//   node hero.mjs base  <body.glb|.fbx>                       set the shared base body (+ UV template)
//   node hero.mjs template                                     re-draw the base body's UV template
//   node hero.mjs add <id> --name "Name" --suit suit.png [--attach helmet.glb:Head ...]   base body + suit
//   node hero.mjs add <id> --name "Name" --model hero.fbx [--texture tex.png]             own model
//        common: --colors "#c4142b,#1c3f9e" --power web|repulsor|none --move "tip" --scene nyc|corridor|reactor|blur
//                --thumb picture.jpg --photo reference.jpg --accent "#..." --glow "#..."
//   node hero.mjs check <file.glb|.fbx>                        size, triangles, skeleton report
//   node hero.mjs list | remove <id>
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS, EXTMeshoptCompression } from "@gltf-transform/extensions";
import { dedup, prune, weld, reorder, quantize } from "@gltf-transform/functions";
import { MeshoptDecoder, MeshoptEncoder } from "meshoptimizer";
import sharp from "sharp";

const FRONTEND = path.resolve(import.meta.dirname, "..", "frontend");
const ASSETS = path.join(FRONTEND, "assets");
const MANIFEST = path.join(ASSETS, "heroes.json");
const BASE_GLB = path.join(ASSETS, "base", "body.glb");
const OUT = path.join(import.meta.dirname, "out");          // local-only outputs (UV template), not deployed
const TEX_SIZE = 1024;      // the canvas is ≤960px wide; bigger textures are never seen
const WEBP_Q = 85;          // visually lossless at that size
const THUMB = 160;

await MeshoptDecoder.ready; await MeshoptEncoder.ready;
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS)
  .registerDependencies({ "meshopt.decoder": MeshoptDecoder, "meshopt.encoder": MeshoptEncoder });

// ---------- small helpers ----------
const rel = p => path.relative(FRONTEND, p).split(path.sep).join("/");
// path written to heroes.json, with a content fingerprint: a rebuilt file gets a new URL, so browsers and
// the service worker never show a stale copy
const url = p => `${rel(p)}?v=${crypto.createHash("sha1").update(fs.readFileSync(p)).digest("hex").slice(0, 8)}`;
const onDisk = u => path.join(FRONTEND, u.split("?")[0]);
const kb = n => `${(n / 1024).toFixed(0)} KB`;
const die = m => { console.error("✖ " + m); process.exit(1); };
const ok = m => console.log("✔ " + m);
const warn = m => console.log("⚠ " + m);
const readManifest = () => JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
const writeManifest = m => fs.writeFileSync(MANIFEST, JSON.stringify(m, null, 2) + "\n");

function args(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) { pos.push(argv[i]); continue; }
    const k = argv[i].slice(2), v = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
    if (k === "attach") (flags.attach ||= []).push(v); else flags[k] = v;
  }
  return { pos, flags };
}

// ---------- bones: same names the app looks for (js/avatar3d.js) ----------
const REQUIRED = ["Spine", "Neck", "Head", "LeftArm", "LeftForeArm", "LeftHand", "RightArm", "RightForeArm", "RightHand"];
const NICE = ["HeadTop_End", "LeftHandMiddle1", "RightHandMiddle1", "LeftHandIndex1", "LeftHandPinky1", "RightHandIndex1", "RightHandPinky1"];
// 3ds Max Biped -> Mixamo (kept in sync with BIPED in js/avatar3d.js)
const BIPED = {
  Bip001_Spine: "Spine", Bip001_Neck: "Neck", Bip001_Head: "Head",
  Bip001_L_UpperArm: "LeftArm", Bip001_L_Forearm: "LeftForeArm", Bip001_L_Hand: "LeftHand", Bip001_L_Finger2: "LeftHandMiddle1",
  Bip001_R_UpperArm: "RightArm", Bip001_R_Forearm: "RightForeArm", Bip001_R_Hand: "RightHand", Bip001_R_Finger2: "RightHandMiddle1",
  Bip001_L_Finger1: "LeftHandIndex1", Bip001_L_Finger4: "LeftHandPinky1", Bip001_R_Finger1: "RightHandIndex1", Bip001_R_Finger4: "RightHandPinky1",
};
const boneName = n => { const s = n.replace(/\s/g, "_"); return BIPED[s] || s.replace(/^mixamorig:?/, ""); };

function skeletonReport(doc) {
  const joints = doc.getRoot().listSkins().flatMap(s => s.listJoints().map(j => boneName(j.getName())));
  // end markers (HeadTop_End) are often plain nodes, not joints
  const nodes = doc.getRoot().listNodes().map(n => boneName(n.getName()));
  const have = new Set([...joints, ...nodes]);
  return { skinned: joints.length > 0, joints: joints.length, missing: REQUIRED.filter(b => !have.has(b)), missingNice: NICE.filter(b => !have.has(b)) };
}

function stats(doc) {
  let tris = 0;
  for (const m of doc.getRoot().listMeshes()) for (const p of m.listPrimitives()) {
    const idx = p.getIndices(), pos = p.getAttribute("POSITION");
    tris += (idx ? idx.getCount() : pos.getCount()) / 3;
  }
  return { tris: Math.round(tris), textures: doc.getRoot().listTextures().length };
}

// ---------- reading sources ----------
async function fbxToGlb(file) {
  const THREE = await import("three");
  THREE.TextureLoader.prototype.load = () => new THREE.Texture();   // no DOM images in Node; textures come from --texture
  globalThis.FileReader ??= class {                                  // GLTFExporter (binary) needs a FileReader
    readAsArrayBuffer(b) { b.arrayBuffer().then(r => { this.result = r; this.onloadend?.(); this.onload?.(); }); }
  };
  const { FBXLoader } = await import("three/examples/jsm/loaders/FBXLoader.js");
  const { GLTFExporter } = await import("three/examples/jsm/exporters/GLTFExporter.js");
  const b = fs.readFileSync(file);
  const obj = new FBXLoader().parse(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength), path.dirname(file) + path.sep);
  // keep each material's colour (Iron Man-style repaints key off it) but drop its texture slots
  obj.traverse(o => {
    if (!o.isMesh) return;
    const plain = m => new THREE.MeshStandardMaterial({ color: m.color ?? new THREE.Color(1, 1, 1), name: m.name });
    o.material = Array.isArray(o.material) ? o.material.map(plain) : plain(o.material);
  });
  obj.animations = [];
  return new Uint8Array(await new GLTFExporter().parseAsync(obj, { binary: true }));
}

async function readModel(file) {
  if (!fs.existsSync(file)) die(`not found: ${file}`);
  const ext = path.extname(file).toLowerCase();
  if (ext === ".fbx") return io.readBinary(await fbxToGlb(file));
  if (ext === ".glb" || ext === ".gltf") return io.read(file);
  die(`unsupported model type ${ext} (use .glb, .gltf or .fbx — export OBJ/DAE to one of those first)`);
}

// ---------- writing ----------
// Geometry: weld + reorder + quantize + meshopt — no visible change, a fraction of the size.
// Textures are stripped here: the app loads them as separate files (shared body, swappable suits).
async function writeModel(doc, out, { keepColours = true } = {}) {
  for (const t of doc.getRoot().listTextures()) t.dispose();
  if (!keepColours) for (const m of doc.getRoot().listMaterials()) m.setBaseColorFactor([1, 1, 1, 1]);
  for (const a of doc.getRoot().listAnimations()) a.dispose();
  await doc.transform(dedup(), weld(), prune({ keepLeaves: true, keepAttributes: true }), reorder({ encoder: MeshoptEncoder, target: "size" }), quantize());
  doc.createExtension(EXTMeshoptCompression).setRequired(true)
    .setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.QUANTIZE });
  fs.mkdirSync(path.dirname(out), { recursive: true });
  await io.write(out, doc);
  return fs.statSync(out).size;
}

async function writeTexture(src, out) {
  if (!fs.existsSync(src)) die(`not found: ${src}`);
  await sharp(src).resize(TEX_SIZE, TEX_SIZE, { fit: "inside", withoutEnlargement: true }).webp({ quality: WEBP_Q }).toFile(out);
  return fs.statSync(out).size;
}

async function writeThumb(src, out) {
  await sharp(src).resize(THUMB, THUMB, { fit: "cover", position: "attention" }).webp({ quality: 80 }).toFile(out);
}

// UV layout of the base body as a PNG: paint or AI-texture a suit on top of this so it lines up.
// The app loads suit textures with flipY (like today's Spider-Man), so v maps to image row (1 - v).
async function uvTemplate(doc, out, size = 2048) {
  const lines = [];
  const frac = x => x - Math.floor(x);
  for (const m of doc.getRoot().listMeshes()) for (const p of m.listPrimitives()) {
    const uv = p.getAttribute("TEXCOORD_0"); if (!uv) continue;
    const idx = p.getIndices(), n = idx ? idx.getCount() : uv.getCount(), t = [0, 0];
    const at = i => { uv.getElement(idx ? idx.getScalar(i) : i, t); return [frac(t[0]) * size, (1 - frac(t[1])) * size]; };
    for (let i = 0; i + 2 < n; i += 3) {
      const [a, b, c] = [at(i), at(i + 1), at(i + 2)];
      // skip triangles that straddle the wrap seam (they'd draw across the whole sheet)
      if (Math.max(a[0], b[0], c[0]) - Math.min(a[0], b[0], c[0]) > size / 2 || Math.max(a[1], b[1], c[1]) - Math.min(a[1], b[1], c[1]) > size / 2) continue;
      lines.push(`M${a[0].toFixed(1)} ${a[1].toFixed(1)}L${b[0].toFixed(1)} ${b[1].toFixed(1)}L${c[0].toFixed(1)} ${c[1].toFixed(1)}Z`);
    }
  }
  if (!lines.length) die("base body has no UVs (TEXCOORD_0) — it can't take suit textures");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><rect width="100%" height="100%" fill="#fff"/>` +
    `<path d="${lines.join("")}" fill="#e8e8ef" stroke="#30304a" stroke-width="1"/></svg>`;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  await sharp(Buffer.from(svg)).png().toFile(out);
}

function printReport(label, doc, bytes) {
  const s = stats(doc), r = skeletonReport(doc);
  console.log(`  ${label}: ${bytes != null ? kb(bytes) + ", " : ""}${s.tris.toLocaleString()} triangles, ${r.skinned ? r.joints + " bones" : "no skeleton"}`);
  if (!r.skinned) warn("no skeleton: rig it at mixamo.com (upload, auto-rig, download FBX) — or, for rigid armour pieces, use autoRig like Iron Man");
  else if (r.missing.length) warn(`missing bones the app needs: ${r.missing.join(", ")} — re-rig at mixamo.com for standard names`);
  else if (r.missingNice.length) console.log(`  (optional bones not found: ${r.missingNice.join(", ")} — fingers / head top are estimated)`);
  if (s.tris > 80000) warn(`${s.tris.toLocaleString()} triangles is heavy for phones; aim for under ~60k`);
  return r;
}

// ---------- commands ----------
const COMMANDS = {
  async base([file]) {
    if (!file) die("usage: base <body.glb|.fbx>");
    const doc = await readModel(file);
    const r = printReport("source", doc);
    if (!r.skinned || r.missing.length) die("the base body must be rigged with the standard bones (see above)");
    await uvTemplate(doc, path.join(OUT, "uv-template.png"));
    const size = await writeModel(doc, BASE_GLB, { keepColours: false });
    const m = readManifest(), before = m.base; m.base = url(BASE_GLB); writeManifest(m);
    ok(`base body -> ${rel(BASE_GLB)} (${kb(size)})`);
    ok(`UV template -> ${path.relative(process.cwd(), path.join(OUT, "uv-template.png"))} (paint suits on this layout)`);
    const suits = Object.values(m.heroes).filter(h => h.suit).map(h => h.id);
    if (suits.length && before && before !== m.base) warn(`existing suit heroes were painted for the previous body and may need repainting: ${suits.join(", ")}`);
  },

  async template() {
    if (!fs.existsSync(BASE_GLB)) die("no base body yet — run: base <body.glb|.fbx>");
    await uvTemplate(await io.read(BASE_GLB), path.join(OUT, "uv-template.png"));
    ok(`UV template -> ${path.relative(process.cwd(), path.join(OUT, "uv-template.png"))}`);
  },

  async add([id], f) {
    if (!id || !/^[a-z0-9-]+$/.test(id)) die("usage: add <id> (lowercase letters, digits, dashes) --name \"Name\" (--suit tex | --model file)");
    if (!f.name) die("--name is required");
    if (!!f.suit === !!f.model) die("give exactly one of --suit (base body + suit texture) or --model (its own model)");
    const m = readManifest(), dir = path.join(ASSETS, "heroes", id);
    fs.mkdirSync(dir, { recursive: true });
    const [c1, c2] = String(f.colors || "#888888,#333333").split(",").map(s => s.trim());
    const entry = {
      id, name: f.name, swatch: [c1, c2 || c1],
      scene: f.scene || "blur", accent: f.accent || c1, glow: f.glow || c2 || c1,
      power: f.power && f.power !== "none" ? f.power : null,
    };
    if (f.move) entry.move = f.move;

    let total = 0;
    if (f.suit) {
      if (!m.base || !fs.existsSync(onDisk(m.base))) die("no base body yet — run: base <body.glb|.fbx>");
      const out = path.join(dir, "suit.webp");
      total += await writeTexture(f.suit, out);
      entry.suit = { texture: url(out) };
      for (const a of f.attach || []) {
        const [file, bone] = String(a).split(":");
        if (!file || !bone) die(`--attach needs file:Bone, e.g. helmet.glb:Head (got "${a}")`);
        const doc = await readModel(file);
        const out2 = path.join(dir, `attach-${path.basename(file, path.extname(file)).toLowerCase()}.glb`);
        const size = await writeModel(doc, out2);
        total += size;
        (entry.suit.attach ||= []).push({ model: url(out2), bone });
        console.log(`  attachment ${path.basename(out2)} -> ${bone} (${kb(size)})`);
      }
    } else {
      const doc = await readModel(f.model);
      const r = printReport("source", doc);
      if (r.skinned && r.missing.length) die("fix the skeleton first (see above)");
      const out = path.join(dir, "model.glb");
      const size = await writeModel(doc, out, { keepColours: !f.texture });
      total += size;
      entry.model = { model: url(out) };
      if (!r.skinned) { entry.model.autoRig = true; warn("no skeleton: added with autoRig (works for rigid armour pieces only)"); }
      if (f.texture) { const t = path.join(dir, "texture.webp"); total += await writeTexture(f.texture, t); entry.model.texture = url(t); }
      printReport("optimised", await io.read(out), size);
    }
    if (f.photo) { const p = path.join(dir, "photo.jpg"); await sharp(f.photo).resize(1080, 1620, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 82 }).toFile(p); entry.photo = url(p); }
    if (f.thumb || f.photo) { const t = path.join(dir, "thumb.webp"); await writeThumb(f.thumb || f.photo, t); entry.thumb = url(t); }

    const existed = !!m.heroes[id];
    m.heroes[id] = { ...(m.heroes[id] || {}), ...entry };
    if (f.suit) delete m.heroes[id].model; else delete m.heroes[id].suit;
    writeManifest(m);
    ok(`${existed ? "updated" : "added"} ${f.name} (${id}): ${kb(total)} to download when picked`);
    if (!f.thumb && !f.photo) console.log("  tip: --thumb picture.jpg gives it a picker thumbnail");
  },

  async check([file]) {
    if (!file) die("usage: check <file.glb|.fbx>");
    printReport(path.basename(file), await readModel(file), fs.statSync(file).size);
  },

  async list() {
    const m = readManifest();
    console.log(`base body: ${m.base || "(none)"}`);
    for (const h of Object.values(m.heroes)) console.log(`  ${h.id.padEnd(14)} ${h.name.padEnd(16)} ${h.suit ? "suit" : h.model ? "model" : "photo"}${h.power ? "  · " + h.power : ""}`);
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
