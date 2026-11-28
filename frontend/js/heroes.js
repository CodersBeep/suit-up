// Every hero lives in assets/heroes.json, written by the pipeline (tools/hero.mjs — see tools/README.md).
// Don't hand-edit sizes/paths there; re-run `node hero.mjs add …` instead.
//
// Every hero is a suit worn by one of two base bodies (heroes.json "bodies": male / female):
//   suit:  { body: "male" | "female", texture, finish?: "metal", attach?: [{ model, bone }] }
// Legacy entries (until their suit is repainted for a base body):
//   model: { model, texture?, autoRig?, rig?, style? } its own rigged model
//   photo only                                        a cut-out photo that follows your head
// plus: name, swatch [2 colours], scene, accent, glow, power ("web" | "repulsor" | null), move, thumb, photo.
//
// At runtime the loaded hero is attached to the same object (ch.avatar / ch.tex), and the drawn-suit
// fallback (paint/overlay/shade/metal) is merged in from costumes.js — a generic one for new heroes.
import { DRAWN } from "./costumes.js";

const data = await fetch("assets/heroes.json", { cache: "no-cache" }).then(r => {
  if (!r.ok) throw new Error(`assets/heroes.json: ${r.status}`);
  return r.json();
});

export const BODIES = data.bodies || {};   // { male: { model, normal? }, female: { … } }
export const HEROES = data.heroes;

// last-resort look when neither the 3D model nor the photo loads: the hero's colours painted on you
const generic = h => ({
  shade: 0.75,
  paint(g, r) { g.fillStyle = h.swatch[0]; g.fillRect(0, 0, r.W, r.H); },
  overlay() {},
});

for (const [id, h] of Object.entries(HEROES)) Object.assign(h, { id }, DRAWN[id] || generic(h));

// what Avatar3D.load needs for this hero, or null when it has no 3D form
export function avatarConfig(h) {
  if (h.model) return h.model;
  const body = h.suit && BODIES[h.suit.body || "male"];
  if (body) return { base: body.model, normal: body.normal, texture: h.suit.texture, finish: h.suit.finish, attach: h.suit.attach || [] };
  return null;
}
