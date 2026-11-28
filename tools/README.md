# Hero pipeline

Every hero is a **suit** (a texture) worn by one of two base bodies: **male** or **female**. Both bodies
share one full skeleton (65 bones, 3 joints in every finger), so every hero moves and fits the same.
Adding a hero = painting one texture + one command. No per-hero 3D models.

The script turns source files into small web-ready files and registers them in
`frontend/assets/heroes.json`. Nothing in `tools/` is deployed.

```bash
cd tools && npm install        # once
node hero.mjs                  # list commands
node hero.mjs list             # bodies + heroes registered now
```

## Add a hero

1. **Get the layout to paint on** for the body the hero uses:
   ```bash
   node hero.mjs template male      # -> tools/out/uv-template-male.png
   node hero.mjs template female    # -> tools/out/uv-template-female.png
   ```
   Islands on the sheet: face/head (top left, upright), hands (top), arms, torso, legs, feet. The
   sheet uses the standard glTF orientation, the same as AI texturing tools export, so either route lines up.

2. **Make the suit texture** on that layout, any way you like:
   - **AI texturing:** upload `frontend/assets/base/male.glb` (or `female.glb`) to an AI texturing tool
     (e.g. Meshy "AI Texturing"), describe the suit, download the base-colour texture.
   - **Paint it** in Photoshop / Krita / Procreate / Blender with the template as a guide layer. Paint
     the mask and eye lenses on the face island.

3. **Register it:**
   ```bash
   node hero.mjs add flash --name "The Flash" --body male --suit flash.png \
     --colors "#c8102e,#ffd100" --power none --thumb flash-picture.jpg

   node hero.mjs add ironheart --name "Ironheart" --body female --suit ironheart.png --finish metal \
     --colors "#a10f1c,#d8a321" --power repulsor
   ```

### Options for `add`

| Flag | Meaning |
|---|---|
| `--name` | shown in the picker (required) |
| `--body male\|female` | which base body wears the suit (required) |
| `--suit file.png` | the suit texture, painted on that body's template (required) |
| `--finish fabric\|metal` | `metal` for armour (shiny, reflective); fabric is the default |
| `--attach file.glb:Bone` | optional extra piece (helmet, cape, shield), see below |
| `--colors "#a,#b"` | picker swatch; also the default window-edge colours |
| `--accent`, `--glow` | window-edge colours, if different |
| `--power web\|repulsor\|none` | gesture power (`frontend/js/effects.js`) |
| `--move "…"` | coaching tip shown the first time the hero appears |
| `--scene nyc\|corridor\|reactor\|blur` | default background |
| `--thumb pic.jpg` | picker thumbnail (cropped to 160 px) |
| `--photo pic.jpg` | fallback photo hero if 3D can't load (also used as thumbnail) |

Re-running `add` with the same id updates that hero. `remove <id>` takes it out of the picker.

**Attachments** (optional) are small models pinned to a bone, for things that stick out from the body.
Model them around `male.glb` / `female.glb` in its rest pose and they snap into place:
```bash
node hero.mjs add knight --name "Knight" --body male --suit knight.png --attach helmet.glb:Head --attach shield.glb:LeftHand
```
Bone names: `Head`, `Neck`, `Spine`, `LeftArm`, `LeftForeArm`, `LeftHand` (and `Right…`).

## The base bodies

| Body | Source | Licence | Size in the app |
|---|---|---|---|
| male | Quaternius *Universal Base Characters*, "Superhero Male" | CC0 | 149 KB + 82 KB normal map |
| female | Quaternius *Universal Base Characters*, "Superhero Female" | CC0 | 151 KB + 65 KB normal map |

Sources are in `tools/sources/bodies/`. They were registered with:
```bash
node hero.mjs base male   sources/bodies/Superhero_Male_FullBody.gltf --normal sources/bodies/T_Superhero_Male_Normal.png
node hero.mjs base female sources/bodies/Superhero_Female_FullBody.gltf --normal sources/bodies/T_Superhero_Female_Normal.png
```
`base` refuses any body without a complete skeleton (arms, head, 3-joint fingers on both hands). It
also:
- keeps only the body mesh (eyes, eyebrows and hair are dropped; suits cover the face)
- renames bones to the app's names (Mixamo and Unreal/Quaternius/MakeHuman rigs are understood)
- adds a head-top marker so the hero sizes to your head correctly
- writes the UV template

The `--normal` map adds muscle and seam detail under every suit on that body.

⚠ Suits are painted for one body's UV layout. Replacing a body with a different model means repainting
its suits; the script warns and lists them. Re-running `base` on the same model is safe.

## What the script does to files (quality)

- **Geometry:** weld, reorder, quantize, meshopt compression. No visible change; polygon count is never
  reduced.
- **Textures:** resized to at most 1024 px and saved as WebP (quality 85 for suits, 90 for normal maps).
  The camera canvas is at most 960 px wide, so more detail than that is never seen.
- **Paths in `heroes.json`** get a content fingerprint (`?v=…`), so a rebuilt file is never served stale.

## Legacy heroes

Spider-Man, Spider-Woman and Iron Man still use their old individual models (`"model"` in
`heroes.json`) until each gets a suit painted for the male/female template. Their original files are in
`tools/sources/spiderman`, `tools/sources/spiderwoman` and `frontend/assets/models/ironman`. Once a new
suit exists, `node hero.mjs add spiderman --body male --suit … ` replaces the legacy entry.
