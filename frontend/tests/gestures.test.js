// Run: node --test frontend/tests
// Synthetic 21-point MediaPipe hands (wrist at the bottom, fingers pointing up the image).
import { test } from "node:test";
import assert from "node:assert/strict";
import { palmOpen, webShooter } from "../js/gestures.js";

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
