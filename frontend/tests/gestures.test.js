// Run: node --test frontend/tests
// Synthetic 21-point MediaPipe hands (wrist at the bottom, fingers pointing up the image).
import { test } from "node:test";
import assert from "node:assert/strict";
import { palmOpen, webShooter, lShape, lFrame } from "../js/gestures.js";

// MediaPipe layout: 0 wrist; thumb 1-4; index 5-8; middle 9-12; ring 13-16; pinky 17-20
const BASE_X = { thumb: -0.08, index: -0.04, middle: 0, ring: 0.03, pinky: 0.06 };
const START = { thumb: 1, index: 5, middle: 9, ring: 13, pinky: 17 };

// up: true = finger straight; false = curled back toward the palm
function hand(up, { x = 0.5, y = 0.8, scale = 1 } = {}) {
  const pts = Array(21);
  pts[0] = { x, y, z: 0 };
  for (const f of Object.keys(START)) {
    const bx = x + BASE_X[f] * scale, knuckleY = y - 0.1 * scale;
    const seg = 0.03 * scale;
    const chain = up[f]
      ? [0, 1, 2, 3].map(j => ({ x: bx, y: knuckleY - seg * j }))
      // curled: goes up one segment, then folds back down toward the wrist
      : [{ x: bx, y: knuckleY }, { x: bx, y: knuckleY - seg }, { x: bx, y: knuckleY - seg * 0.3 }, { x: bx, y: knuckleY + seg * 0.4 }];
    chain.forEach((p, j) => (pts[START[f] + j] = { ...p, z: 0 }));
  }
  return pts;
}

const ALL = { thumb: true, index: true, middle: true, ring: true, pinky: true };
const FIST = { thumb: false, index: false, middle: false, ring: false, pinky: false };
const ROCK = { thumb: false, index: true, middle: false, ring: false, pinky: true };

test("open palm is detected", () => {
  assert.equal(palmOpen(hand(ALL)), true);
});

test("open palm tolerates one folded finger", () => {
  assert.equal(palmOpen(hand({ ...ALL, ring: false })), true);
});

test("fist is not an open palm", () => {
  assert.equal(palmOpen(hand(FIST)), false);
});

test("two folded fingers is not an open palm", () => {
  assert.equal(palmOpen(hand({ ...ALL, middle: false, ring: false })), false);
});

test("web-shooter: index + pinky up, middle + ring folded", () => {
  assert.equal(webShooter(hand(ROCK)), true);
  assert.equal(webShooter(hand({ ...ROCK, thumb: true })), true, "thumb is ignored");
});

test("web-shooter is not triggered by an open palm or a fist", () => {
  assert.equal(webShooter(hand(ALL)), false);
  assert.equal(webShooter(hand(FIST)), false);
});

test("web-shooter and open palm never fire together", () => {
  assert.equal(palmOpen(hand(ROCK)), false);
});

test("gestures don't depend on hand size or position in frame", () => {
  for (const o of [{ scale: 0.4 }, { scale: 2 }, { x: 0.1, y: 0.95 }]) {
    assert.equal(palmOpen(hand(ALL, o)), true, JSON.stringify(o));
    assert.equal(webShooter(hand(ROCK, o)), true, JSON.stringify(o));
  }
});

// L hand: index straight up, thumb straight out sideways (dir -1 = to the left, +1 = right), the rest curled.
// flip = true turns the whole hand upside down (the other corner of a frame).
function lHand({ x = 0.3, y = 0.7, dir = 1, flip = false } = {}) {
  const h = hand({ thumb: false, index: true, middle: false, ring: false, pinky: false }, { x, y });
  const k = h[2];
  [2, 3, 4].forEach((i, j) => (h[i] = { x: k.x + dir * 0.03 * (j + 1), y: k.y + 0.02, z: 0 }));
  return flip ? h.map(p => ({ x: 2 * x - p.x, y: 2 * y - p.y, z: 0 })) : h;
}

test("L hand is detected", () => {
  assert.equal(lShape(lHand()), true);
  assert.equal(lShape(lHand({ dir: -1, flip: true })), true);
});

test("open palm, fist and web-shooter are not L hands", () => {
  assert.equal(lShape(hand(ALL)), false);
  assert.equal(lShape(hand(FIST)), false);
  assert.equal(lShape(hand(ROCK)), false);
});

test("two L hands make a frame, clockwise from the top left", () => {
  const a = lHand({ x: 0.3, y: 0.7, dir: 1 });                 // bottom-left corner: index up, thumb right
  const b = lHand({ x: 0.7, y: 0.3, dir: 1, flip: true });     // top-right corner: index down, thumb left
  const q = lFrame(a, b);
  assert.ok(q);
  const [tl, tr, br, bl] = q;
  assert.ok(tl.x < tr.x && bl.x < br.x, "left corners are left of right corners");
  assert.ok(tl.y < bl.y && tr.y < br.y, "top corners are above bottom corners");
});

test("Ls in other arrangements make a frame too", () => {
  const check = q => { assert.ok(q); const [tl, tr, br, bl] = q; assert.ok(tl.x < tr.x && bl.x < br.x && tl.y < bl.y && tr.y < br.y); };
  check(lFrame(lHand({ x: 0.3, y: 0.7, dir: 1 }), lHand({ x: 0.7, y: 0.7, dir: -1 })));                         // both at the bottom, index up
  check(lFrame(lHand({ x: 0.3, y: 0.3, dir: 1, flip: true }), lHand({ x: 0.7, y: 0.3, dir: -1, flip: true })));  // both at the top
  // sideways Ls (rotated 90°): index pointing across, thumb pointing up/down
  const turn = (h, cx, cy) => h.map(p => ({ x: cx - (p.y - cy), y: cy + (p.x - cx), z: 0 }));
  check(lFrame(turn(lHand({ x: 0.3, y: 0.5 }), 0.3, 0.5), turn(lHand({ x: 0.7, y: 0.5, flip: true }), 0.7, 0.5)));
});

test("hands touching are not a frame", () => {
  assert.equal(lFrame(lHand({ x: 0.5, y: 0.5 }), lHand({ x: 0.51, y: 0.5 })), null);
});
