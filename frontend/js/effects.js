// Hero powers drawn on top of the frame, triggered by hand gestures:
//   Spider-Man / Spider-Woman: web-shooter pose (index + pinky up, middle + ring folded) shoots webs
//   Iron Man: one open palm charges a repulsor, then blasts
// Works in raw (un-mirrored) camera pixels like the compositor; the final blit mirrors everything.
import { palmOpen, webShooter } from "./gestures.js";
import { HEROES } from "./heroes.js";

const HOLD = 90;                          // ms a gesture must be held before it counts (filters tracking flicker)
const WEB_EVERY = 550, WEB_TRAVEL = 180, WEB_LIFE = 1400, WEB_FADE = 400;
const CHARGE = 380, BLAST_LIFE = 520, BLAST_EVERY = 700;
const TAU = Math.PI * 2;

const lerp = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const mean = (p, idx) => idx.reduce((a, k) => ({ x: a.x + p[k].x / idx.length, y: a.y + p[k].y / idx.length }), { x: 0, y: 0 });

export class Effects {
  constructor() {
    this.slots = [{}, {}];   // per-hand gesture state (hands sorted left→right in the image)
    this.webs = []; this.blasts = []; this.flash = 0; this.t = 0;
  }

  update(tracker, opts, W, H, dt) {
    this.t += dt;
    const power = HEROES[opts.character]?.power;
    const list = tracker.hands.map(n => ({ n, p: n.map(q => ({ x: q.x * W, y: q.y * H })) }))
      .sort((a, b) => a.p[0].x - b.p[0].x).slice(0, 2);
    // two open palms open the hand window, so in window mode a repulsor needs a lone palm
    const windowGesture = opts.mode === "window" && list.length === 2 && list.every(h => palmOpen(h.n));

    this.slots.forEach((s, i) => {
      const h = list[i];
      s.cool = (s.cool || 0) - dt;
      if (!h) { s.held = 0; s.charge = 0; return; }
      const p = h.p;
      s.size = dist(p[0], p[9]);                  // wrist -> middle knuckle, in px
      s.palm = mean(p, [0, 5, 9, 13, 17]);

      if (power === "web") {
        s.charge = 0;
        s.held = webShooter(h.n) ? (s.held || 0) + dt : 0;
        if (s.held > HOLD && s.cool <= 0) { this._shootWeb(p, s.size, W, H); s.cool = WEB_EVERY; }
      } else if (power === "repulsor") {
        const on = palmOpen(h.n) && !windowGesture;
        s.charge = on ? Math.min(1, (s.charge || 0) + dt / CHARGE) : Math.max(0, (s.charge || 0) - dt / 150);
        if (s.charge >= 1 && s.cool <= 0) {
          this.blasts.push({ x: s.palm.x, y: s.palm.y, size: s.size, age: 0 });
          this.flash = 1; s.charge = 0.4; s.cool = BLAST_EVERY;
        }
      } else s.charge = 0;
    });

    for (const w of this.webs) w.age += dt;
    for (const b of this.blasts) b.age += dt;
    this.webs = this.webs.filter(w => w.age < WEB_LIFE);
    this.blasts = this.blasts.filter(b => b.age < BLAST_LIFE);
    this.flash = Math.max(0, this.flash - dt / 200);
  }

  // web leaves the wrist and flies the way the hand points, landing before the frame edge
  _shootWeb(p, size, W, H) {
    const o = lerp(p[0], p[9], 0.3);
    const tip = lerp(p[8], p[20], 0.5);
    let a = Math.atan2(tip.y - p[0].y, tip.x - p[0].x) + (Math.random() - 0.5) * 0.16;
    const dx = Math.cos(a), dy = Math.sin(a);
    const tx = dx > 0 ? (W - o.x) / dx : dx < 0 ? -o.x / dx : Infinity;
    const ty = dy > 0 ? (H - o.y) / dy : dy < 0 ? -o.y / dy : Infinity;
    const reach = Math.max(size * 3, Math.min(tx, ty) * (0.65 + Math.random() * 0.25));
    this.webs.push({ o, t: { x: o.x + dx * reach, y: o.y + dy * reach }, size, age: 0, seed: Math.random() });
  }

  draw(r, W, H) {
    if (!this.webs.length && !this.blasts.length && !this.flash && !this.slots.some(s => s.charge > 0.02)) return;
    r.save();
    r.lineCap = "round"; r.lineJoin = "round";
    r.shadowColor = "rgba(0,0,0,.45)"; r.shadowBlur = 4;
    for (const w of this.webs) this._web(r, w);
    r.shadowBlur = 0;

    r.globalCompositeOperation = "lighter";
    for (const s of this.slots) {
      if (s.charge > 0.02 && s.palm) {
        const flicker = 1 + 0.07 * Math.sin(this.t / 28) + 0.04 * Math.sin(this.t / 11);
        this._glow(r, s.palm, s.size * (0.45 + s.charge * 0.9) * flicker, 0.35 + s.charge * 0.65);
      }
    }
    for (const b of this.blasts) this._blast(r, b);
    if (this.flash > 0) { r.fillStyle = `rgba(170,230,255,${this.flash * 0.16})`; r.fillRect(0, 0, W, H); }
    r.restore();
  }

  _web(r, w) {
    const k = Math.min(1, w.age / WEB_TRAVEL);
    const head = lerp(w.o, w.t, 1 - Math.pow(1 - k, 3));
    const full = dist(w.o, w.t) || 1, len = dist(w.o, head);
    const nx = -(w.t.y - w.o.y) / full, ny = (w.t.x - w.o.x) / full;   // perpendicular to the shot
    r.globalAlpha = Math.min(1, (WEB_LIFE - w.age) / WEB_FADE);
    r.strokeStyle = "#fff";
    // three loose strands with a little sag, like real web line
    for (let i = 0; i < 3; i++) {
      const off = (i - 1) * w.size * 0.05;
      const sag = len * (k < 1 ? 0.015 : 0.045) * (i === 1 ? 1 : -0.5);
      const m = lerp(w.o, head, 0.5);
      r.lineWidth = Math.max(1, w.size * (i === 1 ? 0.04 : 0.02));
      r.beginPath();
      r.moveTo(w.o.x + nx * off, w.o.y + ny * off);
      r.quadraticCurveTo(m.x + nx * (off + sag), m.y + ny * (off + sag), head.x, head.y);
      r.stroke();
    }
    if (k >= 1) this._splat(r, w.t, w.size * 1.2 * Math.min(1, 0.4 + (w.age - WEB_TRAVEL) / 90), w.seed);
    r.globalAlpha = 1;
  }

  // spider-web splat: spokes + sagging rings
  _splat(r, c, rad, seed) {
    const n = 9, ang = i => seed * TAU + (i / n) * TAU;
    r.lineWidth = Math.max(1, rad * 0.035);
    r.beginPath();
    for (let i = 0; i < n; i++) {
      const a = ang(i), rr = rad * (0.85 + 0.25 * Math.sin(seed * 50 + i * 3));
      r.moveTo(c.x, c.y); r.lineTo(c.x + Math.cos(a) * rr, c.y + Math.sin(a) * rr);
    }
    for (const f of [0.28, 0.52, 0.76]) {
      for (let i = 0; i < n; i++) {
        const a1 = ang(i), a2 = ang(i + 1), am = (a1 + a2) / 2, R = rad * f;
        r.moveTo(c.x + Math.cos(a1) * R, c.y + Math.sin(a1) * R);
        r.quadraticCurveTo(c.x + Math.cos(am) * R * 0.82, c.y + Math.sin(am) * R * 0.82, c.x + Math.cos(a2) * R, c.y + Math.sin(a2) * R);
      }
    }
    r.stroke();
  }

  _glow(r, c, rad, a) {
    if (rad <= 0) return;
    const g = r.createRadialGradient(c.x, c.y, 0, c.x, c.y, rad);
    g.addColorStop(0, `rgba(255,255,255,${a})`);
    g.addColorStop(0.22, `rgba(170,240,255,${a * 0.85})`);
    g.addColorStop(0.55, `rgba(40,170,255,${a * 0.35})`);
    g.addColorStop(1, "rgba(0,110,255,0)");
    r.fillStyle = g; r.beginPath(); r.arc(c.x, c.y, rad, 0, TAU); r.fill();
  }

  // repulsor blast toward the viewer: bloom, shockwave rings and a lens streak
  _blast(r, b) {
    const k = b.age / BLAST_LIFE, fade = 1 - k;
    this._glow(r, b, b.size * (1.2 + 2.6 * k), fade);
    for (const lag of [0, 0.18]) {
      const kk = k - lag;
      if (kk <= 0) continue;
      r.strokeStyle = `rgba(150,230,255,${(1 - kk) * 0.9})`;
      r.lineWidth = Math.max(1, b.size * 0.14 * (1 - kk));
      r.beginPath(); r.arc(b.x, b.y, b.size * (0.8 + 6 * kk), 0, TAU); r.stroke();
    }
    r.save(); r.translate(b.x, b.y); r.scale(1, 0.07);
    this._glow(r, { x: 0, y: 0 }, b.size * 5 * (1 - k * 0.4), fade * 0.8);
    r.restore();
  }
}
