const d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
// a finger is extended when its tip is farther from the wrist than its middle joint
const ext = (h, tip, pip) => d(h[tip], h[0]) > d(h[pip], h[0]) * 1.08;

// open palm = at least 3 of the 4 fingers extended
export function palmOpen(h) {
  return [ext(h, 8, 6), ext(h, 12, 10), ext(h, 16, 14), ext(h, 20, 18)].filter(Boolean).length >= 3;
}

// finger curled: tip closer to the wrist than its middle joint
const folded = (h, tip, pip) => d(h[tip], h[0]) < d(h[pip], h[0]);

// web-shooter pose: index + pinky up, middle + ring folded (thumb ignored)
export function webShooter(h) {
  return ext(h, 8, 6) && ext(h, 20, 18) && folded(h, 12, 10) && folded(h, 16, 14);
}

// ---------- L-frame: both hands make an "L" (thumb + index out), like framing a shot ----------
const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y });
const unit = v => { const l = Math.hypot(v.x, v.y) || 1; return { x: v.x / l, y: v.y / l }; };

// L shape: index out, thumb out at an angle to it, and at least two of middle / ring / pinky folded
export function lShape(h) {
  if (!ext(h, 8, 6)) return false;
  if ([folded(h, 12, 10), folded(h, 16, 14), folded(h, 20, 18)].filter(Boolean).length < 2) return false;
  const thumb = unit(sub(h[4], h[2])), index = unit(sub(h[8], h[5]));
  const cos = thumb.x * index.x + thumb.y * index.y;                  // ~0 when they make a right angle
  return cos < 0.6 && cos > -0.75 && d(h[4], h[5]) > d(h[3], h[5]);   // thumb clearly away from the index
}

// The frame two L hands hold, as 4 corners clockwise from the top left (same units as the points).
// Works with the Ls in any arrangement: diagonal (classic director's frame), both at the bottom or top,
// one on each side, upright or tilted. The frame's angle is the one that lines up best with all four
// fingers (thumbs and index fingers, which are either along or across it), and it spans both crooks and
// the fingertips. null when the hands don't hold a usable frame.
export function lFrame(a, b) {
  const crook = h => ({ x: (h[2].x + h[5].x) / 2, y: (h[2].y + h[5].y) / 2 });
  // angle of the frame: average of the finger angles modulo 90° (each finger is along one of its sides)
  let sx = 0, sy = 0;
  for (const h of [a, b]) for (const [from, to] of [[5, 8], [2, 4]]) {
    const ang = Math.atan2(h[to].y - h[from].y, h[to].x - h[from].x);
    sx += Math.cos(4 * ang); sy += Math.sin(4 * ang);
  }
  let th = Math.atan2(sy, sx) / 4;
  if (th > Math.PI / 4) th -= Math.PI / 2; else if (th < -Math.PI / 4) th += Math.PI / 2;   // nearest to upright
  const u = { x: Math.cos(th), y: Math.sin(th) }, v = { x: -u.y, y: u.x };
  const pts = [crook(a), crook(b), a[8], a[4], b[8], b[4]];
  const U = pts.map(p => p.x * u.x + p.y * u.y), V = pts.map(p => p.x * v.x + p.y * v.y);
  const u0 = Math.min(...U), u1 = Math.max(...U), v0 = Math.min(...V), v1 = Math.max(...V);
  // the hands must be apart, and the frame must have some height and width
  const ca = crook(a), cb = crook(b), apart = Math.hypot(ca.x - cb.x, ca.y - cb.y);
  const hand = Math.max(d(a[0], a[9]), d(b[0], b[9]));
  if (apart < hand * 1.2 || u1 - u0 < hand * 0.8 || v1 - v0 < hand * 0.8) return null;
  const at = (pu, pv) => ({ x: u.x * pu + v.x * pv, y: u.y * pu + v.y * pv });
  // u points right (th within ±45°) and v points down (screen y), so this is clockwise from the top left
  return [at(u0, v0), at(u1, v0), at(u1, v1), at(u0, v1)];
}
