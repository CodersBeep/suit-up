// Every hero lives in assets/heroes.json, written by the pipeline (tools/hero.mjs — see tools/README.md).
// Don't hand-edit sizes/paths there; re-run `node hero.mjs add …` instead.
//
// Every hero is an outfit on the standard male / female skeleton:
//   model: { model }   its outfit.glb (with full 3-joint fingers)
//   photo              a cut-out photo that follows your head (used if the 3D model can't load)
// plus: name, swatch [2 colours], scene, accent, glow, power ("web" | "repulsor" | null), move, thumb.
//
// At runtime the loaded hero is attached to the same object (ch.avatar / ch.tex), and the drawn-suit
// fallback (paint/overlay/shade/metal) is merged in from costumes.js — a generic one for new heroes.
import { DRAWN } from "./costumes.js";

const data = await fetch("assets/heroes.json", { cache: "no-cache" }).then(r => {
  if (!r.ok) throw new Error(`assets/heroes.json: ${r.status}`);
  return r.json();
});

export const HEROES = data.heroes;

// last-resort look when neither the 3D model nor the photo loads: the hero's colours painted on you
const generic = h => ({
  shade: 0.75,
  paint(g, r) { g.fillStyle = h.swatch[0]; g.fillRect(0, 0, r.W, r.H); },
  overlay() {},
});

for (const [id, h] of Object.entries(HEROES)) Object.assign(h, { id }, DRAWN[id] || generic(h));

// what Avatar3D.load needs for this hero, or null when it has no 3D form
export const avatarConfig = h => h.model || null;
