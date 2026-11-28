import { Tracker } from "./tracker.js";
import { Compositor } from "./compositor.js";
import { HEROES, avatarConfig } from "./heroes.js";
import { palmOpen } from "./gestures.js";
import { health, uploadClip } from "./api.js";
import { HeroTexture } from "./texture.js";
import { Avatar3D } from "./avatar3d.js";

const $ = id => document.getElementById(id);
const cam = $("cam");
const DEBUG = new URLSearchParams(location.search).has("debug");   // ?debug shows fps + tracking chips
const MOBILE = matchMedia("(pointer: coarse)").matches;
const MAX_REC_S = 30;      // clips auto-stop here (short-form length, keeps uploads small)
const COUNTDOWN_S = 3;

const tracker = new Tracker();
const comp = new Compositor($("out"));
const opts = { character: HEROES.spiderman ? "spiderman" : Object.keys(HEROES)[0], mode: "window", world: "auto", format: "9:16" };
let ready = false, running = false;
window.suit = { tracker, comp, opts, HEROES };   // debug handle

const msg = (t, err = false) => { $("msg").textContent = t; $("msg").classList.toggle("err", err); };
const BOOT_STEPS = ["hands", "body", "face", "hero"];
const progress = step => { $("progress").firstElementChild.style.width = `${100 * (BOOT_STEPS.indexOf(step) + 1) / (BOOT_STEPS.length + 1)}%`; };

// ---------- heroes load on demand; only a few stay in GPU memory ----------
// Picking or prefetching a hero downloads it (once — the service worker keeps the files). At most
// MAX_LIVE heroes stay loaded; the least recently used one (never the current hero) is freed, so
// trying many heroes on a phone doesn't run out of GPU memory. Suit heroes share one base body.
const MAX_LIVE = 3;
const loading = {};
let live = [];   // loaded hero ids, least recently used first
const badge = id => document.querySelector(`.heroes [data-id=${id}] small`);
const kindTag = h => (h.model || h.suit ? "3D" : "");

function loadHero(id) {
  return loading[id] ||= (async () => {
    const ch = HEROES[id];
    badge(id)?.classList.add("busy");
    const cfg = avatarConfig(ch);
    if (cfg) {
      try { ch.avatar = await Avatar3D.load(cfg, tracker); }
      catch (e) { console.warn("3D model", id, e); }
    }
    if (!ch.avatar && ch.photo) {
      try { ch.tex = await HeroTexture.load(ch.photo, tracker); }
      catch (e) { console.warn("hero image", id, e); }
    }
    tracker.releaseImageTasks();   // free the still-image detectors once the reference is prepared
    const b = badge(id);
    if (b) { b.classList.remove("busy"); b.textContent = ch.avatar ? "3D" : ch.tex ? "photo" : "drawn"; }
    touch(id);
  })();
}

function touch(id) {
  if (!loading[id]) return;
  live = live.filter(x => x !== id).concat(id);
  while (live.length > MAX_LIVE) {
    const old = live.find(x => x !== opts.character);
    if (!old) break;
    unload(old);
  }
}

function unload(id) {
  const ch = HEROES[id];
  ch.avatar?.dispose();
  ch.avatar = ch.tex = null;
  delete loading[id];
  live = live.filter(x => x !== id);
  const b = badge(id); if (b) b.textContent = kindTag(ch);
}

// start downloading a hero the moment the pointer or focus lands on it, so the switch feels instant
window.suit.heroes = { loadHero: id => loadHero(id), pickHero: id => pickHero(id), live: () => [...live] };
const prefetch = id => { if (ready && !loading[id]) loadHero(id); };

// ---------- controls ----------
function showHero(id) {
  const ch = HEROES[id];
  document.querySelectorAll(".heroes button").forEach(b => b.setAttribute("aria-pressed", b.dataset.id === id));
  document.documentElement.style.setProperty("--hero", ch.accent);
  $("moveHint").innerHTML = "";
  $("moveHint").hidden = !ch.move;
  if (ch.move) { const k = document.createElement("kbd"); k.textContent = ch.power === "web" ? "🤘" : "✋"; $("moveHint").append(k, ch.move); }
}
async function pickHero(id) {
  if (!HEROES[id]) return;
  opts.character = id; showHero(id); coach.heroAt = performance.now();
  if (!ready) return;   // boot loads the selected hero
  await loadHero(id);
  touch(id);
}

// picker: built from heroes.json — thumbnail (or colour swatch), name, 3D tag, shortcut key
const heroIds = Object.keys(HEROES);
heroIds.forEach((id, i) => {
  const h = HEROES[id];
  const b = document.createElement("button");
  b.type = "button"; b.dataset.id = id; b.dataset.name = h.name.toLowerCase();
  let icon;
  if (h.thumb) { icon = document.createElement("img"); icon.src = h.thumb; icon.alt = ""; icon.loading = "lazy"; icon.decoding = "async"; }
  else { icon = document.createElement("i"); icon.style.background = `linear-gradient(135deg,${h.swatch[0]} 55%,${h.swatch[1]} 55%)`; }
  const label = document.createElement("span"); label.textContent = h.name;
  const tag = document.createElement("small"); tag.textContent = kindTag(h);
  const key = document.createElement("kbd"); key.textContent = i < 9 ? i + 1 : "";
  b.append(icon, label, tag, key);
  b.onclick = () => pickHero(id);
  b.onpointerenter = b.onfocus = () => prefetch(id);
  $("heroes").append(b);
});
// many heroes: a search box and a scrolling list
if (heroIds.length > 8) {
  $("heroSearch").hidden = false;
  $("heroes").classList.add("many");
  $("heroSearch").oninput = e => {
    const q = e.target.value.trim().toLowerCase();
    document.querySelectorAll(".heroes button").forEach(b => (b.hidden = q && !b.dataset.name.includes(q)));
  };
}
$("heroKeys").textContent = heroIds.length > 1 ? `${heroIds.length < 9 ? `1–${heroIds.length}` : "1–9"}` : "1";
showHero(opts.character);

function setMode(m) {
  opts.mode = m;
  document.querySelectorAll("[data-mode]").forEach(b => b.setAttribute("aria-pressed", b.dataset.mode === m));
}
document.querySelectorAll("[data-mode]").forEach(b => (b.onclick = () => setMode(b.dataset.mode)));
$("world").onchange = e => (opts.world = e.target.value);
$("format").onchange = e => { opts.format = e.target.value; if (running) comp.setFormat(opts.format); };

// full screen (not on iPhone Safari, which only allows it for <video>)
if (document.fullscreenEnabled) $("fs").onclick = () => document.fullscreenElement ? document.exitFullscreen() : $("stage").requestFullscreen();
else $("fs").hidden = true;

addEventListener("keydown", e => {
  if (/SELECT|INPUT|TEXTAREA/.test(document.activeElement?.tagName) || e.metaKey || e.ctrlKey || e.altKey) return;
  const n = /^Digit([1-9])$/.exec(e.code);
  if (n) pickHero(Object.keys(HEROES)[+n[1] - 1]);
  if (!running) return;
  if (e.code === "Space") { e.preventDefault(); setMode(opts.mode === "full" ? "window" : "full"); }
  if (e.code === "KeyR") recToggle();
});

// ---------- offline cache for the heavy downloads (see sw.js) ----------
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(e => console.warn("service worker", e));

// ---------- boot ----------
(async () => {
  // the free backend sleeps when idle; this ping also wakes it so saving a clip later is quick
  health().catch(() => console.warn("Backend not reachable yet (saving clips needs it)"));
  try {
    await tracker.load(step => { progress(step); msg(`Loading motion capture (${step})…`); });
    progress("hero"); msg(`Loading ${HEROES[opts.character].name}…`);
    await loadHero(opts.character);   // only the selected hero now; the others load when picked
    ready = true;
    $("progress").firstElementChild.style.width = "100%";
    setTimeout(() => $("progress").classList.add("done"), 400);
    msg("Ready when you are.");
    $("start").disabled = false;
  } catch (e) {
    console.error(e);
    msg("Couldn't load motion capture. Check your connection and try again.", true);
    $("start").textContent = "Reload"; $("start").disabled = false;
    $("start").onclick = () => location.reload();
  }
})();

// ---------- camera ----------
function cameraError(e) {
  if (e.name === "NotAllowedError") return "Camera access is blocked. Allow it in your browser's site settings, then try again.";
  if (e.name === "NotFoundError" || e.name === "OverconstrainedError") return "No camera found. Plug one in or try another device.";
  if (e.name === "NotReadableError") return "Your camera is busy in another app. Close it there, then try again.";
  if (!window.isSecureContext) return "The camera needs a secure (https) page.";
  return "Couldn't start the camera: " + e.message;
}
$("start").onclick = async () => {
  $("start").disabled = true; msg("Waiting for camera permission…");
  try {
    cam.srcObject = await navigator.mediaDevices.getUserMedia({
      // phones: 640×480 is plenty for tracking and much cheaper to process every frame
      video: { width: { ideal: MOBILE ? 640 : 1280 }, height: { ideal: MOBILE ? 480 : 720 }, facingMode: "user" }, audio: false });
    await cam.play();
    comp.resize(cam.videoWidth, cam.videoHeight, opts.format);
    running = true;
    $("intro").hidden = true; $("stageBar").hidden = false;
    $("cTrack").hidden = $("cFps").hidden = !DEBUG;
    coach.liveAt = performance.now();
    requestAnimationFrame(loop);
  } catch (e) {
    msg(cameraError(e), true);
    $("start").textContent = "Try again"; $("start").disabled = false;
  }
};

// ---------- coaching: one short line at the bottom of the stage when something needs fixing ----------
const coach = { liveAt: 0, heroAt: 0, seenAt: 0, openAt: 0, tipFor: null, tipUntil: 0, text: null };
function coachLine(now) {
  if (rec.state === "countdown") return null;
  if (tracker.pose || tracker.face) coach.seenAt = now;
  const since = t => now - Math.max(t, coach.liveAt);
  if (since(coach.seenAt) > 1200) return "Step into the frame, about 1.5 m back";

  if (opts.mode === "window") {
    if (comp.open > 0.5) {
      coach.openAt = now;
      // first time this hero is revealed: teach its power once
      if (coach.tipFor !== opts.character) { coach.tipFor = opts.character; coach.tipUntil = now + 5000; }
    }
    if (since(Math.max(coach.openAt, coach.heroAt)) > 2500) {
      return tracker.hands.length < 2 ? "Raise both hands into view, palms facing the camera" : "Open your palms fully, fingers spread";
    }
  }
  if (now < coach.tipUntil) return HEROES[opts.character].move || null;
  return null;
}
function showCoach(text) {
  if (text === coach.text) return;
  coach.text = text;
  const el = $("coach");
  el.hidden = !text;
  if (text) { el.textContent = text; el.style.animation = "none"; void el.offsetWidth; el.style.animation = ""; }
}

// ---------- main loop ----------
let lastVT = -1, prev = performance.now(), fpsAcc = 0, fpsN = 0;
function loop(now) {
  try {
    const dt = Math.min(100, now - prev); prev = now;
    if (cam.currentTime !== lastVT && cam.readyState >= 2) {
      lastVT = cam.currentTime;
      const ch = HEROES[opts.character];
      tracker.update(cam, now, { needMask: !(ch.avatar || ch.tex) });   // mask only for the drawn-suit fallback
      if (DEBUG) {
        const open = tracker.hands.filter(palmOpen).length;
        $("cTrack").textContent = [tracker.pose ? "body" : null, tracker.face ? "face" : null, `${open}/2 palms`].filter(Boolean).join(" · ");
        $("cTrack").classList.toggle("on", open === 2);
      }
    }
    comp.render(cam, tracker, opts, dt);
    showCoach(coachLine(now));
    if (rec.state === "rec") recTick(now);

    fpsAcc += dt; fpsN++;
    if (fpsAcc > 500) { $("cFps").textContent = Math.round(1000 * fpsN / fpsAcc) + " fps"; fpsAcc = 0; fpsN = 0; }
  } catch (e) { console.error("frame error", e); }
  requestAnimationFrame(loop);
}

// ---------- recording: countdown -> record (max 30 s) -> preview, share, download, link ----------
const rec = { state: "idle", mr: null, chunks: [], t0: 0, timer: null };
const fmt = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const recUI = state => {
  rec.state = state;
  $("rec").classList.toggle("armed", state === "countdown");
  $("rec").classList.toggle("live", state === "rec");
  $("rec").setAttribute("aria-label", { idle: "Record a clip", countdown: "Cancel countdown", rec: "Stop recording" }[state]);
  $("recChip").hidden = state !== "rec";
  $("countdown").hidden = state !== "countdown";
};

function recToggle() {
  if (rec.state === "rec") return recStop();
  if (rec.state === "countdown") { clearTimeout(rec.timer); return recUI("idle"); }
  recUI("countdown");
  let n = COUNTDOWN_S;
  const tick = () => {
    if (rec.state !== "countdown") return;
    if (n === 0) return recStart();
    const el = $("countdown"); el.textContent = n--;
    el.classList.remove("tick"); void el.offsetWidth; el.classList.add("tick");
    rec.timer = setTimeout(tick, 1000);
  };
  tick();
}
$("rec").onclick = recToggle;

function recStart() {
  const mime = ["video/mp4;codecs=avc1", "video/webm;codecs=vp9", "video/webm", "video/mp4"].find(m => MediaRecorder.isTypeSupported(m));
  rec.mr = new MediaRecorder($("out").captureStream(30), { mimeType: mime, videoBitsPerSecond: 6e6 });
  rec.chunks = [];
  rec.mr.ondataavailable = e => e.data.size && rec.chunks.push(e.data);
  rec.mr.onstop = () => recDone(new Blob(rec.chunks, { type: rec.mr.mimeType }));
  rec.mr.start();
  rec.t0 = performance.now(); $("recTime").textContent = `0:00 / ${fmt(MAX_REC_S)}`;
  recUI("rec");
}
function recTick(now) {
  const s = (now - rec.t0) / 1000;
  $("recTime").textContent = `${fmt(s)} / ${fmt(MAX_REC_S)}`;
  if (s >= MAX_REC_S) recStop();
}
function recStop() {
  if (rec.mr?.state === "recording") rec.mr.stop();
  recUI("idle");
}

let clipUrl = null;
async function recDone(blob) {
  const ext = blob.type.includes("mp4") ? "mp4" : "webm";
  const name = `suit-up-${HEROES[opts.character].id}.${ext}`;
  if (clipUrl) URL.revokeObjectURL(clipUrl);
  clipUrl = URL.createObjectURL(blob);
  $("clipVideo").src = clipUrl; $("clipVideo").play().catch(() => {});
  $("dl").href = clipUrl; $("dl").download = name;

  // native share sheet with the video file itself (phones), when the browser supports it
  const file = new File([blob], name, { type: blob.type });
  const canShare = navigator.canShare?.({ files: [file] });
  $("share").hidden = !canShare;
  if (canShare) $("share").onclick = () => navigator.share({ files: [file], title: "Suit Up" }).catch(() => {});

  $("clip").hidden = false;
  if (MOBILE) $("clip").scrollIntoView({ behavior: "smooth", block: "start" });

  $("copy").disabled = true; $("clipLink").value = "Making a share link…";
  try {
    $("clipLink").value = (await uploadClip(blob)).share_url;
    $("copy").disabled = false;
  } catch (e) {
    console.warn("clip upload", e);
    $("clipLink").value = "Share link unavailable right now. Download or share the video instead.";
  }
}
$("copy").onclick = async () => {
  try { await navigator.clipboard.writeText($("clipLink").value); } catch { $("clipLink").select(); return; }
  $("copy").textContent = "Copied";
  setTimeout(() => ($("copy").textContent = "Copy link"), 1600);
};
