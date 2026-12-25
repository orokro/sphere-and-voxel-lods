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

18-byte header: `VXP2`, depth, colour step, flags, a spare byte, root colour (three signed 16-bit numbers), length of the rest. The app still opens version 1 files, which had no flags.

### Extras

All are off by default, and a file without them spends no bytes on them. The flags byte says which are present, and a reader refuses flags it doesn't know.

| Flag | Extra | What it stores |
|---|---|---|
| 1 | Surface nudge | Where the surface crosses each finest voxel, in quarters of a voxel. Removes ripples on smooth shapes. Comes last in the file. |
| 2 | Metal and roughness | 4 levels of metalness, 8 of roughness, next to each colour. Mostly inherited from the parent, so it costs little. |
| 4 | Variable detail | One yes/no per voxel: stop here. Voxels that stop early also store an exact height. |

Sizes in KB, with colour steps at 10 and "skip detail" at 0.3:

| Model | Plain 256 | + variable | + nudge | all three | Plain 512 | + variable | all three |
|---|---|---|---|---|---|---|---|
| Honey | 45.9 | 42.9 | 65.5 | 56.6 | 150.9 | 120.8 | 157.6 |
| Coffee | 24.2 | 21.7 | 45.2 | 32.6 | 89.9 | 53.0 | 68.6 |
| iPod | 15.9 | 13.4 | 21.9 | 18.2 | 51.1 | 36.1 | 49.1 |
| Giraffe | 19.9 | 20.1 | 31.5 | 29.9 | 64.3 | 56.8 | 83.5 |
| Cassette | 43.7 | 38.8 | 56.1 | 50.5 | 152.7 | 124.5 | 155.1 |

## Pipeline

1. `extract.js` reads plain triangles and texture pixels out of three.js. It is the only step before drawing that needs a browser.
2. `scan.js` marks every voxel the surface passes through, at the finest level only. Coarser levels are merged up from it, so they can't miss anything thin. It then floods the space around the model and drops voxels hidden inside.
3. `octree.js` writes and reads the file. Both directions share one `walk`, which keeps them in step. `coder.js` is the range coder.
4. `fit.js` fits a small plane to each voxel's neighbours. That gives the direction it faces and lets it slide off the grid, which removes the stair steps. It also refills voxels that stopped early with small ones along their surface, so everything draws at one size.
5. `splats.js` draws one point per voxel in three passes: find the front surface, blend only what lies on it, then light it. Nothing is see-through, so nothing is sorted.

`worker.js` runs steps 2 to 4 off the main thread.

The guesses in `fit.js` that the format depends on (`bestAxis`, `predict`) use only `+ - * /` and whole-number weights, because `Math.exp` and friends can differ slightly between browsers and would garble the file.

## Known limits

- The download is simulated. The file is unpacked once, and the page shows what the bytes so far would allow. A real streaming loader could use the same decoder, but would have to refit the surface near the edge of what has arrived.
- Normal maps, bump maps, glow and glass are not stored.
- Variable detail makes a smaller file, not fewer points, because large voxels are refilled when unpacked. Faint lumps can show where large and small voxels meet.
- Unpacking 512 takes a few seconds, mostly spent on `rebuild` in `fit.js`.
- Blending costs roughly ten splats per pixel. That suits one large model better than a crowd.
