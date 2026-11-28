# Hero pipeline

Every hero moves on one of two **standard skeletons**, male and female: 65 bones with 3
joints in every finger. A hero is an **outfit**: the hero's own 3D model with its real textures, fitted
onto that skeleton. Hands, fingers and head then behave the same for every hero, whatever rig the model
came with (or none).

The script turns source files into small web-ready files and registers them in
`frontend/assets/heroes.json`. Nothing in `tools/` is deployed.

```bash
cd tools && npm install        # once
node hero.mjs                  # list commands
node hero.mjs list             # heroes registered now
```

## Add a hero

```bash
# a rigged model (Mixamo, Unreal/Quaternius, 3ds Max Biped, …) + its texture
node hero.mjs add spiderman --name "Spider-Man" --body male --outfit sources/spiderman/spiderman.glb \
  --texture sources/spiderman/spiderman.jpg --colors "#c4142b,#1c3f9e" --power web

# rigid armour pieces with no skeleton: give the front-view joint file
node hero.mjs add ironman --name "Iron Man" --body male --outfit sources/ironman/ironman.glb \
  --rig sources/ironman/rig.json --style ironman --colors "#a10f1c,#d8a321" --power repulsor
```

What `--outfit` does:
1. **Moves the standard skeleton's joints into the outfit** (shoulder to its shoulder, each finger joint to
   its finger joint). The hero keeps its exact shape and proportions; nothing is deformed. (`--fit body`
   does the reverse: it reshapes the outfit to the standard body's build, with `--head-scale` to tune the head.
   It's rarely what you want.)
2. **Copies the movement weights onto the standard skeleton.** Extra bones (twist, knee and hood helpers)
   follow the body bone they lie along. Single-bone game-rig fingers are spread over 3 joints so they curl.
3. **Keeps the outfit's own materials and textures,** compressed to WebP at up to 1024 px. The body itself
   isn't included. For an FBX, each material's colour texture is found next to the model by name
   (e.g. `CA_BODY_020_M` -> `CA_BODY_020_C.png`); `--texture` overrides that with one texture for everything.
4. **Handles props:** a prop parked away from the body in the rest pose (a game weapon an animation would
   move into place) is moved into the hand it belongs to (Thor's hammer, Captain America's shield), or
   dropped if no hand holds it.

Understood rigs: Mixamo (also with a `Base_` prefix), Unreal / Quaternius, 3ds Max Biped (`Bip001_L_…` or
`Bip001-L-…`). Fingers with 1 or 2 joints are spread over 3 so they curl.

| Flag | Meaning |
|---|---|
| `--outfit file` | the hero model: `.glb`, `.gltf` or `.fbx` |
| `--texture file` | its colour texture, if it isn't embedded (FBX-style orientation; add `--texture-gltf` for glTF-style) |
| `--hair "#hex"` | colour for hair that has no texture in the download (near-black by default) |
| `--rig rig.json` | joint positions for a model with no skeleton (rigid armour) |
| `--style ironman` | Iron Man paint job for the untextured armour model |

**Where outfits come from:** AI image-to-3D (Meshy, Tripo: one picture of the hero, A- or T-pose, export
GLB, auto-rig on if offered), bought or commissioned models, or existing hero models. Put the source in
`tools/sources/<hero>/`.

**What limits the result is the source model:** gloves need separate fingers to bend (Iron Man's armour
gloves are solid). Fingers sculpted curled stay a little curled (Spider-Woman).

### Options for `add`

| Flag | Meaning |
|---|---|
| `--name` | shown in the picker (required for a new hero) |
| `--body male\|female` | which standard skeleton the outfit is fitted onto (required) |
| `--colors "#a,#b"` | picker swatch; also the default window-edge colours |
| `--accent`, `--glow` | window-edge colours, if different |
| `--power web\|repulsor\|none` | gesture power (`frontend/js/effects.js`) |
| `--move "…"` | coaching tip shown the first time the hero appears |
| `--scene nyc\|corridor\|reactor\|blur` | default background |
| `--thumb pic.jpg` | picker thumbnail (cropped to 160 px) |
| `--photo pic.jpg` | fallback photo hero if 3D can't load (also used as thumbnail) |

Re-running `add` with the same id rebuilds that hero and keeps its name, colours, scene and power unless
you pass new ones. `remove <id>` takes it out of the picker.

## The standard skeletons

| Skeleton | Source | Licence |
|---|---|---|
| male | Quaternius *Universal Base Characters*, "Superhero Male" | CC0 |
| female | Quaternius *Universal Base Characters*, "Superhero Female" | CC0 |

Sources are in `tools/sources/bodies/`. Outfits are fitted against them at build time; the bodies
themselves are never downloaded by the app.

## What the script does to files (quality)

- **Geometry:** weld, reorder, quantize, meshopt compression. No visible change; polygon count is never
  reduced.
- **Textures:** resized to at most 1024 px and saved as WebP (quality 85).
  The camera canvas is at most 960 px wide, so more detail than that is never seen.
- **Paths in `heroes.json`** get a content fingerprint (`?v=…`), so a rebuilt file is never served stale.

## Current heroes

All of them are outfits on the standard skeletons, built from `tools/sources/<hero>/` with the commands in
*Add a hero: outfit* above (Spider-Woman: `--body female --outfit sources/spiderwoman/spiderwoman.fbx
--texture sources/spiderwoman/SpiderGwen_tex.png`).

| Hero | Body | Download |
|---|---|---|
| Spider-Man | male | 463 KB |
| Spider-Woman | female | 114 KB |
| Iron Man | male | 1.5 MB (191k-triangle armour) |
| Captain America (steampunk) | male | 550 KB |
| Thor | male | 327 KB |
| Hulk | male | 225 KB |
| Superman (black suit) | male | 142 KB |

The four above were added with e.g. `node hero.mjs add thor --name "Thor" --body male --outfit
sources/thor/Thor.fbx --hair "#c9a46a" --colors "#4a5568,#c8102e" --scene reactor --power none --thumb sources/thor/thumb.png`.
