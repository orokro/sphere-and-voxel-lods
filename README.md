# Sphere LOD idea

Bakes a 3D model into one equirectangular PNG (RGB = colour, alpha = depth), then rebuilds it from that image on a displaced, camera-facing grid.

## Run

```
npm install
npm run dev
```

`npm run build` writes a static site to `dist/`. It has to be served over HTTP; `npm run preview` does that.

Drop in a GLB, GLTF (with its folder), OBJ, FBX, STL, PLY or a saved map. KTX2 textures are not supported.

## How it works

1. Rays are aimed inward at one point. Rather than tracing them, `src/bake.js` renders a cube map from that point with the depth test reversed, so the farthest surface wins.
2. Surfaces that can't be seen from any of 64 outside views are skipped, so modelled internals don't use up layers.
3. Each extra layer repeats that and ignores everything at or beyond the previous layer (depth peeling). This recovers surfaces that face the centre, such as the back of a head that sits off to one side.
4. The layers are unwrapped and stacked top to bottom, outermost first, in one PNG.
5. `src/proxy.js` maps a grid onto the directions around the camera axis and moves each vertex to the point its ray hit. Fragments that disagree with the stored depth are stretched skin and are discarded.

## Map format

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
| `src/bake.js` | Layered bake, centre search, coverage estimate |
| `src/proxy.js` | Proxy shader, grids, map textures |
| `src/png.js` | PNG reader and writer that keep colour intact under low alpha |
| `src/models.js` | Samples and file loading |
| `public/draco/` | Draco decoder, copied from three.js |

## Known limits

- Surfaces nearly parallel to their ray get few texels and look stringy.
- Lighting is baked in, highlights included.
- Every layer adds a full grid of vertices.
