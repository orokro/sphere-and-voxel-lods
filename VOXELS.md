# Progressive voxels

Packs a model into one small file that already shows the whole shape after a few hundred bytes and sharpens with every byte after that. It is drawn as a smooth surface, not as blocks.

```
npm install
npm run voxels
```

## Format (`.vxl`)

A sparse voxel octree, written coarse to fine.

- A voxel splits into 2 × 2 × 2 children. Which of the eight exist is one byte, or 255 useful patterns, since an empty parent is never stored.
- A voxel with nothing in it is never mentioned again, so only branches on the surface survive.
- Each child's colour is a coarse shift from its parent's, as brightness and two colour differences.
- Both go through an adaptive range coder, which learns which patterns follow which neighbours. A mask then costs far less than its byte.

16-byte header: `VXP1`, depth, colour step, root colour (three signed 16-bit numbers), length of the rest.

## Pipeline

1. `extract.js` reads plain triangles and texture pixels out of three.js.
2. `scan.js` marks every voxel the surface passes through, at the finest level only. Coarser levels are merged up from it, so they can't miss anything thin. It then floods the space around the model and drops voxels hidden inside.
3. `octree.js` writes and reads the file. Both directions share one `walk`, which keeps them in step. `coder.js` is the range coder.
4. `scan.js` fits a small plane to each voxel's neighbours. That gives the direction it faces and lets it slide off the grid, which removes the stair steps. None of this is stored.
5. `splats.js` draws one point per voxel in three passes: find the front surface, blend only what lies on it, then light it. Nothing is see-through, so nothing is sorted.

`worker.js` runs steps 2 to 4 off the main thread.

## Known limits

- The download is simulated. The file is unpacked once, and the page shows what the bytes so far would allow. A real streaming loader could use the same decoder, but would have to refit the surface near the edge of what has arrived.
- Colour only: gloss, metal, normal maps and glass are not stored.
- Detail is even everywhere, so a small face costs the same as a flat wall of that size.
- Blending costs roughly ten splats per pixel. That suits one large model better than a crowd.
