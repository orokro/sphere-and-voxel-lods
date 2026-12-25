# Sphere LOD idea

Two experiments in shipping 3D models as something other than triangles. They share the model loader and nothing else.

| Page | Command | Idea |
|---|---|---|
| `index.html` | `npm run dev` | Depth and colour maps rebuilt on displaced grids (below) |
| `voxels.html` | `npm run voxels` | Progressive voxels drawn as splats ([VOXELS.md](VOXELS.md)) |

## Sphere maps

Bakes a 3D model into one PNG (RGB = colour, alpha = depth), then rebuilds it from that image on displaced grids. There are two modes:

- **Many parts** splits the model into parts and gives each its own small sphere map in a shared atlas.
- **One centre** uses a single equirectangular map, drawn on a camera-facing grid.

## Run

```
npm install
npm run dev
```

`npm run build` writes a static site to `dist/`. It has to be served over HTTP; `npm run preview` does that.

Drop in a GLB, GLTF (with its folder), OBJ, FBX, STL, PLY or a saved map. KTX2 textures are not supported.

## How many parts works

1. `src/split.js` collects every triangle visible from outside, cuts up large ones, and groups them by position and facing direction (k-means). Half the parts are placed this way. The rest come from repeatedly halving whichever part loses the most surface. Small islands are then handed to the part around them.
2. Each part's rays aim at a point behind it, not at its average, because the average of an open patch lies almost on the patch and rays would only skim it.
3. `src/bake.js` renders each part alone, so nothing else can block its rays. Parts borrow a ring of neighbouring triangles so they overlap at the seams.
4. `src/atlas.js` packs the tiles so that detail per area of model is even, and writes the part list into the first rows of pixels.
5. `src/patches.js` draws all parts as one mesh. The grids stay fixed to the model instead of facing the camera, and empty cells are left out.

## How one centre works

1. Rays are aimed inward at one point. Rather than tracing them, `src/bake.js` renders a cube map from that point with the depth test reversed, so the farthest surface wins.
2. Surfaces that can't be seen from any of 64 outside views are skipped, so modelled internals don't use up layers.
3. Each extra layer repeats that and ignores everything at or beyond the previous layer (depth peeling). This recovers surfaces that face the centre, such as the back of a head that sits off to one side.
4. The layers are unwrapped and stacked top to bottom, outermost first, in one PNG.
5. `src/proxy.js` maps a grid onto the directions around the camera axis and moves each vertex to the point its ray hit. Fragments that disagree with the stored depth are stretched skin and are discarded.

## Map format: many parts

Square 8-bit RGBA PNG. In the tiles, alpha 0 means empty and 1 to 255 runs from that part's `rMin` to its `rMax`.

The first rows are data. Only RGB carries bytes (alpha stays 255), read left to right, high byte first:

| Bytes | Content |
|---|---|
| 3 | `83 80 80` ("SPP") |
| 1 | Version, currently 1 |
| 2 | Number of parts |
| 2 | Checksum of everything after the next byte |
| 1 | Unused |
| 6 | Floor height, image width, image height |
| 36 per part | `x y w h`, centre, axis, reach, `rMin`, `rMax`, coverage, window |

Every value is 16-bit, scaled to the range given in `FIELDS` in `src/atlas.js`. These pixels are all a loader needs. The `tEXt` chunk only adds the model's name and size.

## Map format: one centre

8-bit RGBA PNG, `width` × `layers * width / 2`. Alpha 0 means no hit; 1 to 255 runs from `rMin` to `rMax`. A `tEXt` chunk named `SphereProxy` holds JSON:

| Field | Meaning |
|---|---|
| `v` | Format version, currently 2 |
| `layers` | Number of stacked layers (1 if absent and the image is 2:1) |
| `rMin`, `rMax` | Depth range, where the model's bounding box has a half-diagonal of 1 |
| `centre` | Point the rays aim at, relative to the middle of the model |
| `floor` | Height of the model's lowest point |
| `model`, `modelBytes` | Source file name and size |

Don't re-save a map in an image editor or through a canvas. Most premultiply alpha, which ruins colour wherever depth is low, and drop the JSON.

## Files

| File | Job |
|---|---|
| `src/app.js` | Scene, cameras, interface, frame loop |
| `src/bake.js` | Both bakes, centre search, coverage estimate |
| `src/split.js` | Splitting a model into parts |
| `src/atlas.js` | Tile mapping, packing, data pixels |
| `src/patches.js` | Many-part shader and grids |
| `src/proxy.js` | One-centre shader and grids; picks the right renderer for a map |
| `src/png.js` | PNG reader and writer that keep colour intact under low alpha |
| `src/models.js` | Samples and file loading |
| `public/draco/` | Draco decoder, copied from three.js |

## Known limits

- Surfaces nearly parallel to their ray get few texels and look stringy.
- Lighting is baked in, highlights included.
- One centre: every layer adds a full grid of vertices.
- Many parts: gloss is softened in the bake, because a sharp reflection is only right from one angle. Edges are slightly ragged up close.
- Skinned and morphed meshes bake in their current pose, and their large triangles are not cut up.
