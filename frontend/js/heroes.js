// Every hero in one place. Adding a hero = one entry here + its assets (+ a drawn fallback in costumes.js).
//
//   name     shown on the picker button
//   swatch   two colours for the picker icon
//   scene    default background ("auto"): a key of BACKGROUNDS in compositor.js, or "blur"
//   accent / glow   window-edge colours
//   power    gesture power in effects.js: "web" | "repulsor" | null
//   move     one-line coaching tip for that power, shown once the hero is on screen
//   model    rigged 3D model for Avatar3D (optional — without one the hero photo, then the drawn suit, is used)
//   photo    hero reference photo for HeroTexture (fallback when there's no model / it fails to load)
//
// At runtime the loaded hero is attached to the same object (ch.avatar / ch.tex), and the drawn suit's
// paint/overlay/shade/metal are merged in from costumes.js.
import { DRAWN } from "./costumes.js";

const M = "assets/models", P = "assets/heroes";

export const HEROES = {
  spiderman: {
    name: "Spider-Man", swatch: ["#c4142b", "#1c3f9e"], scene: "nyc", accent: "#e23636", glow: "#3d7bff", power: "web",
    move: "Fold your middle and ring fingers, keep index and pinky up 🤘 to shoot webs",
    model: { model: `${M}/spiderman/spiderman.glb`, texture: `${M}/spiderman/spiderman.jpg` },
    photo: `${P}/spiderman.jpg`,
  },
  spiderwoman: {
    name: "Spider-Woman", swatch: ["#efeff4", "#ff4fa3"], scene: "nyc", accent: "#ff4fa3", glow: "#9b5cff", power: "web",
    move: "Fold your middle and ring fingers, keep index and pinky up 🤘 to shoot webs",
    // 3ds Max Biped skeleton (bone names translated in avatar3d.js)
    model: { model: `${M}/spiderwoman/spiderwoman.fbx`, texture: `${M}/spiderwoman/SpiderGwen_tex.png` },
    photo: `${P}/spiderwoman.jpg`,
  },
  ironman: {
    name: "Iron Man", swatch: ["#a10f1c", "#d8a321"], scene: "corridor", accent: "#ffc23d", glow: "#ff3b3b", power: "repulsor",
    move: "Hold up one open palm to charge a repulsor, keep it there to fire",
    // rigid armour pieces with no skeleton -> auto-rigged in the browser, painted red/gold metal.
    // rig.json = joints detected once from the original model (no detection needed at load)
    model: { model: `${M}/ironman/ironman.glb`, autoRig: true, rig: `${M}/ironman/rig.json`, style: "ironman" },
    photo: `${P}/ironman.jpg`,
  },
};

for (const [id, h] of Object.entries(HEROES)) Object.assign(h, { id }, DRAWN[id]);
