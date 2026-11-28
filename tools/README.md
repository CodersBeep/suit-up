# Hero pipeline

Turns models and suit textures into small web-ready files and registers them in
`frontend/assets/heroes.json`. Nothing in `tools/` is deployed. The app reads only `heroes.json` and
the files the script writes under `frontend/assets/`.

```bash
cd tools && npm install        # once
node hero.mjs                  # list commands
node hero.mjs list             # heroes registered now
```

## Two kinds of hero

| Kind | What you need | Download when picked |
|---|---|---|
| **Suit:** the shared base body wearing a suit | one texture painted on the base body's layout (+ optional helmet/cape/etc.) | ~150–350 KB |
| **Own model:** its own rigged 3D model | a rigged model (Mixamo bones) + its texture | ~0.2–1.5 MB |

Use a **suit** for anyone in a skin-tight costume. Use an **own model** for heroes whose shape is
different (bulky armour, Hulk, a creature).

## Add a suit hero

1. Get the layout to paint on:
   ```bash
   node hero.mjs template          # -> tools/out/uv-template.png
   ```
2. Make the suit texture on that layout, any way you like:
   - **AI texturing:** upload `frontend/assets/base/body.glb` to an AI texturing tool (e.g. Meshy's
     "AI Texturing"), describe the suit, download the base-colour texture.
   - **Paint it:** in Blender / Substance / Photoshop, using the template as a guide layer.
3. Register it:
   ```bash
   node hero.mjs add flash --name "The Flash" --suit flash.png \
     --colors "#c8102e,#ffd100" --power none --scene blur \
     --thumb flash-picture.jpg
   ```

**Attachments** (helmet, cape, gauntlets, shield) are separate models pinned to a bone. Model them
around `body.glb` in its rest pose (same position and scale) and they snap into place:
```bash
node hero.mjs add knight --name "Knight" --suit knight.png --attach helmet.glb:Head --attach shield.glb:LeftHand
```
Bone names: `Head`, `Neck`, `Spine`, `LeftArm`, `LeftForeArm`, `LeftHand` (and `Right…`).

## Add an own-model hero

1. If it isn't rigged (or the script says bones are missing), go to **mixamo.com**: upload, auto-rig,
   download as FBX (T-pose, no animation).
2. Register it:
   ```bash
   node hero.mjs add hulk --name "Hulk" --model hulk.fbx --texture hulk_diffuse.png --colors "#4c8c2b,#5b2a86"
   node hero.mjs check some-model.fbx      # report only: size, triangles, skeleton
   ```
   FBX, GLB and glTF are accepted. Export OBJ/DAE to one of those first.

## Options for `add`

| Flag | Meaning |
|---|---|
| `--name` | shown in the picker (required) |
| `--colors "#a,#b"` | swatch; also the default window-edge colours |
| `--accent`, `--glow` | window-edge colours, if different |
| `--power web\|repulsor\|none` | gesture power (`frontend/js/effects.js`) |
| `--move "…"` | coaching tip shown the first time the hero appears |
| `--scene nyc\|corridor\|reactor\|blur` | default background |
| `--thumb pic.jpg` | picker thumbnail (cropped to 160 px) |
| `--photo pic.jpg` | fallback photo hero if 3D can't load (also used as thumbnail) |

Re-running `add` with the same id updates that hero. `remove <id>` takes it out of the picker.

## What the script does to files (quality)

- **Geometry:** weld, reorder, quantize, meshopt compression. No visible change; usually a fraction of
  the size. Polygon count is never reduced. It warns above ~80k triangles.
- **Textures:** resized to at most 1024 px and saved as WebP at quality 85. The camera canvas is at most
  960 px wide, so more detail than that is never seen.
- **Paths in `heroes.json`** get a content fingerprint (`?v=…`), so a rebuilt file is never served stale.

## Swapping the base body

The current base body is the Spider-Man mesh, a stand-in so the system could be built and tested. For
a public release, use a neutral body with a clean licence (e.g. MakeHuman, CC0, exported with a
Mixamo-compatible skeleton):

```bash
node hero.mjs base makehuman-body.fbx
```

⚠ Suit textures are painted for one body's layout. **Pick the final base body before making many
suits.** After a swap, every suit hero needs a new texture (the script lists them).

## Sources

Original files live in `tools/sources/<hero>/`, next to their licence notes. They're kept so any hero
can be rebuilt; they aren't deployed. The current heroes were built with:

```bash
S=sources
node hero.mjs base $S/spiderman/spiderman.glb
node hero.mjs add spiderman --name "Spider-Man" --suit $S/spiderman/spiderman.jpg --photo $S/spiderman/photo.jpg \
  --colors "#c4142b,#1c3f9e" --accent "#e23636" --glow "#3d7bff" --scene nyc --power web \
  --move "Fold your middle and ring fingers, keep index and pinky up 🤘 to shoot webs"
node hero.mjs add spiderwoman --name "Spider-Woman" --model $S/spiderwoman/spiderwoman.fbx \
  --texture $S/spiderwoman/SpiderGwen_tex.png --photo $S/spiderwoman/photo.jpg \
  --colors "#efeff4,#ff4fa3" --accent "#ff4fa3" --glow "#9b5cff" --scene nyc --power web \
  --move "Fold your middle and ring fingers, keep index and pinky up 🤘 to shoot webs"
```
Iron Man (rigid armour, auto-rigged in the browser) is still registered by hand in `heroes.json`.
