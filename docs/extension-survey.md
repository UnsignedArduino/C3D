# Awesome Arcade 3D extensions — source teardown

Read end to end from cloned sources, September 2026. Companion artifact (same content, formatted):
https://claude.ai/code/artifact/f70577d9-3fc8-48d8-b150-f76badb4567c

Framed against this project's pipeline: vertices + triangle index arrays → mesh → transform → scene →
camera → triangle rasterization. Cost figures referenced from `docs/simulator-performance.md`.
 
---

## The five

| Repo | Technique | One line |
|---|---|---|
| `projectsbyunique/u3d` | Heightmap DDA (voxel-space) | Best-architected here. Zero overdraw via a per-column watermark — and every hot value is a double. |
| `neintoes/pxt-raycasting` | Wolfenstein DDA | Fork of AqeeAqee's. Integer Fx8 end to end, one native `blitRow` per column; the fork's added floor casting and variable eye height are per-pixel loops. |
| `AqeeAqee/pxt-isometric-sideview` | Cached bitmap | No rays, no triangles. Rotate+shear every tile image once per view angle, then blit. Ships AqeeAqee's original raycasting engine as `engine_raycasting.ts`. |
| `phattisu/arcade-polymesh` | Painter's polygons | Closest to our API shape. Self-archived by the author as a case study in unreviewed AI-assisted code. |
| `Brohann3214/arcade-brohann-3d` | Painter's polygons | Older, smaller ancestor of polymesh (credits "phattiku"). Same pipeline, same core problems. |

**The useful split is not raycasting vs rasterization — it's what unit of work crosses into a shim.**
Polygon: one `imageFillTriangle` per face. Column ray: one `blitRow`/`setRows` per column × 160.
Cached bitmap: one `imageBlit` per visible tile, with the transform amortized across frames.
 
---

## U3D — `projectsbyunique/u3d`

`U3D.ts`, 1849 lines, one namespace, no classes in the hot path. Function is named `mode_7()` but it's a
Comanche-style voxel-space renderer.

**Pipeline.** World is two images — heightmap and colormap, one pixel per cell — flattened at startup
into plain `number[]` arrays along with tilemap wall flags and flattened copies of every 16×16 tile
texture. Per frame, per screen column: grid DDA marches front to back; each cell projects its top edge
to a screen Y; the band between the current *watermark* and that Y is filled; watermark moves up; loop
breaks when watermark hits 0. Floors inverse-projected through a per-frame distance table into the same
column buffer. One `bg.setRows(x, col)` per column. Billboards last, clipped per column against
`colDepth[x]` / `colFloorY[x]`.

**API** — not mesh-based; the world is authored in the sprite editor:

```ts
U3D.setMaps(height, color, floor, tilemap`World`, shader)
U3D.setGroundedTiles([assets.tile`wall`])
U3D.setCamera(32, 32, 6, 0)
U3D.start()
U3D.addBillboard(spr, x, z, y, scale, vx, vz, bob, bobSpeed)
U3D.setTileHeight(x, z, h)          // animated doors/lifts
U3D.setRenderDistance(RenderDistance.High)
```

`shader` is a 16-wide image whose row 1 is a colour→darker-colour map, read once into `shadeLUT[]`.

**Optimizations**

- **The watermark.** Front-to-back + per-column occlusion horizon ⇒ every screen pixel written at most
  once, and the ray terminates as soon as the column fills. Zero overdraw and early-out with no depth
  buffer and no sorting. Strongest single idea in the survey.
- Column-major buffer + `col.fill(colour, start, len)` for every flat band; one `setRows` per column.
  Sky and floor are two `fill` calls before the ray starts.
- No shim calls in the sampling loop — textures/heights/colours/tile indices all flattened to arrays at
  setup, so no `getPixel` in the inner loop.
- Tables: `sinLUT`/`cosLUT` at 1°; `floorDistLUT[k] = camY*VPROJ / k` rebuilt once per frame so each
  floor row's perspective divide is a lookup; `shadeLUT` plus a pre-composed `shadeLUT2`.
- Dithered shading via `(x & 1)` instead of blending — a free half-step in a 16-colour palette.
- `mapPow2` switches cell wrapping from `%` to `& mask`.
- Renders on alternate frames when the d-pad is idle; billboard textures flattened once, invalidated by
  `img !== bb.lastImg`.
  **Costs**

- **Everything in the hot loop is a double** — `1/rayX`, `camYVP * invUseDist`, `perpNear/dist`. Per our
  measurements that's ~8–9 ns/op against ~0.8 for integers. Architecture right, arithmetic wrong; there
  is likely 2–4× available from converting `mode_7` to Fx8/Fx16 without touching its structure.
- Texture sampling is `flatTextures[idx][(texY << 4) | texX]` — two-level array index where a flat
  `Buffer` would be one cheaper load.
- Per-pixel `if (px)` transparency test plus up to two shading conditionals inside the textured span,
  rather than specialising the loop per triangle.
- Billboards write with `bg.setPixel` per pixel.
---

## pxt-raycasting — `neintoes/` (fork of `AqeeAqee/`)

**Pipeline.** Textbook lodev raycasting on the ordinary Arcade tilemap. Per column: ray from
`dir ± plane*cameraX`, DDA to first wall tile, perpendicular distance, column height and texture X, one
textured vertical span. `dist[x]` (160 entries) is a 1D depth buffer used to clip billboard sprites,
which are transformed by the inverse camera matrix, sorted far→near, and blitted into whatever
contiguous column range is still in front of the wall.

The fork adds floor casting (inverse-projected per pixel from row 60 down), an optional ceiling
tilemap, and variable eye height — which forces walls to be drawn with separate above/below-horizon
scales.

**API** — the defining choice: *it takes over an ordinary 2D tilemap game* rather than asking you to
build a scene. Tilemap, sprites, overlap events, projectiles and physics all keep working.

```ts
Render.setViewMode(ViewMode.raycastingView)
Render.getRenderSpriteInstance()        // the "myself" camera sprite
Render.setViewAngle(dx, dy)
Render.setSpriteAnimations(spr, anims)  // 4-direction billboards
Render.setOffsetZ(spr, z)
Render.SetAttribute(attribute.fov, v)
```

It bypasses the normal screen entirely: hooks `control.__screen.setupUpdate` and hands its private
`tempScreen` image straight to the `pxt::updateScreen` shim.

**Optimizations**

- **Integer fixed point end to end.** `fpx = 8`, distances and ray directions as scaled ints,
  `Math.idiv` and `>> fpx` throughout. The only extension here that never lets a hot value go
  fractional.
- **The original draws each wall column in one shim call:**
  `screen.blitRow(x, drawStart, tex, texX, lineHeight)` — native scaler does the whole span. Forces
  `lineHeight | 1` because odd heights sample symmetrically.
- `dist[x]` as per-column rather than per-pixel depth — the "depth per span, not per pixel" middle path.
- Sprite occlusion resolves to a single blit range per sprite.
- Neighbouring columns sharing `perpWallDist`, `texX` and map cell reuse the previous draw start/height.
  **Costs (the fork specifically)**

- **`blitRowBreak` replaces `blitRow`** — a hand-written loop doing `getPixel` + `setPixel` per pixel
  with a *float* `sourceY` accumulator. Trades ~2 ns/px of native scaling for ~15–20 ns/px of user code,
  on the renderer's busiest surface.
- **Floor casting is a raw per-pixel double loop:** 60 rows × 160 cols, each pixel doing four
  `Math.floor`, two modulos, a `getTile`, a `getPixel` and a `setPixel`, in floating point. ~9,600
  pixels of the most expensive possible inner loop before a wall is drawn.
- Sky fallback does another `getPixel`/`setPixel` pair per pixel above every wall column.
- README is candid: *"To be compatible with existing blocks, many codes are added in, the perf goes down
  significantly."*
  **Why this pair matters:** comparing `engine_raycasting.ts` (original) against `render_raycasting.ts`
  (fork) is the cleanest available demonstration that features which force you out of a native primitive
  and into a per-pixel loop cost an order of magnitude, quietly.

---

## pxt-isometric-sideview — `AqeeAqee/`

**Pipeline.** Image-space affine transform with aggressive caching. On view-angle change: build a 2×2
rotation matrix in Fx8 (`A B C D`), then for every tileset tile, `shear()` produces the wall's two
visible side faces by stepping `helpers.imageBlitRow` along the projected top edge, and `rotate()`
inverse-maps the top face into the same cached image. Result: one pre-rendered bitmap per tile per
angle.

Per frame: walk the tilemap, advancing each tile's screen origin by a constant fixed-point step
(`offsetX += A_px_Fpx` along a row, fixed `rowYStep` down) so there's no multiply per tile; cull off
screen; blit floors immediately via `helpers.imageBlit`, collect walls into a list. Sprites projected by
the same matrix, merged with walls, sorted by an integer draw-order key derived from row and column,
drawn far→near.

**API** — identical "takeover" surface to pxt-raycasting, plus zoom:

```ts
Render.setScale(v)    // tile magnification, 1..4
Render.setScaleY(v)   // vertical squash → view pitch
myRender.viewAngle = a
myRender.setWallSideTexture(tex, forTile)
```

`IsConsole = control.ramSize() < 1024*1024` caps max scale on hardware — the cached bitmaps are the
memory budget.

**Optimizations**

- **Cache keyed on view angle.** `lastRenderAngle != this._angle` gates the whole rotate/shear rebuild.
  Walk without turning and the per-frame cost is blits only.
- Incremental fixed-point stepping of tile origins — projection is an add per tile, not a matrix
  multiply.
- Whole-tile native blits (`helpers.imageBlit`, `drawTransparentImage`) move 16×16×scale² px per call.
- Painter's order by integer key `(rows-1-i)*rows + j`, flipped by the sign of `B`. No per-object
  distance math.
- `control.benchmark()` wrappers left in around both the rebuild and the draw loop.
  **Costs**

- **Smooth rotation is expensive** — the rebuild is a per-pixel `getPixel`/`setPixel` loop over every
  tileset image at full magnified size, paid every frame while turning.
- Per-frame draw list allocates: `Walls.push([...])` per visible wall, then `.map/.filter/.concat/.sort`
  over sprites.
- Draw-order key uses `map.height` as the row stride — keys collide when the map is wider than tall.
  **Transferable idea:** if a piece of geometry only changes with the camera and not per frame, render it
  to a bitmap once and blit it. For a mesh renderer that's impostors — distant/static meshes cached as
  images, re-rendered when the view angle crosses a threshold.

---

## arcade-polymesh & arcade-brohann-3d

The only two shaped like our renderer. Mesh = `points: {x,y,z}[]` + `faces: {indices, color, offset,
scale, img}[]`.

**Pipeline.** Per mesh per frame: transform every vertex by mesh pos/pivot/rot, then camera translate +
XYZ rotation, then perspective scale `near/(near+z)`; sort faces back-to-front by average z; per face —
reject if any vertex beyond near/far, reject if all vertices off screen, backface cull, fill. Filling is
entirely delegated: `helpers.imageFillTriangle` (3 indices), `imageFillPolygon4` (4), `drawLine` (2),
circle billboard (1). Textured faces go through `distortImage`.

**API ideas worth keeping**

```ts
const m = Polymesh.newmesh()
m.addVertice(Polymesh.point3Shadow(x, y, z))
m.addFace(color, indices, offsetFace, billScale, texture)
Polymesh.renderAll([m1, m2], screen)
// polymesh v16 upgrades to classes: view extends base (viewport, near, far, zoom),
// model extends base (points, faces, flags, mipmap chain)
```

- **`indices.length` encodes the primitive:** 1 = billboard/point, 2 = line, 3 = triangle, 4 = quad.
  Compact — a point cloud and a mesh share one type.
- **`offset` doubles as cull policy:** >0 outside face, <0 inside, 0 two-sided. One number instead of a
  flag plus a winding convention.
- Per-mesh and per-camera velocity/acceleration/friction integrated in a background loop, so a spinning
  model is one block.
- Per-face mipmap chains keyed by image hash, LRU cache of 8.
  **Costs — the bottleneck is the setup layer, not the rasterizer**

- **Property getters rebuild objects.** `points`, `pos`, `pivot`, `rot`, `faces` are getters that
  reconstruct fresh arrays from Fx8 storage with `Fx.toFloat` on every access. The transform closure
  reads `plm.pos` three times and `plm.pivot` three times *per vertex*, each rebuilding a twelve-field
  object. Fx8 used as storage and undone at every use — worst of both.
- **Twelve trig calls per vertex.** `rotatePoint3D` writes `Math.cos(angle.x)` / `Math.sin(angle.x)` out
  twice each, per axis, inside the per-vertex function. Camera cosines are hoisted; mesh cosines aren't.
- **Sort comparator recomputes its key.** `(a,b) => avgZ(rotated, b.indices) - avgZ(rotated, a.indices)`
  — `avgZ` is a user function containing a `reduce`, so each comparison is two user calls plus a closure
  call per index, O(n log n) times, instead of one key per face computed once.
- **Allocation per face per frame:** `t.img.clone()`, `image.create()` for LOD steps, and
  `isEmptyImage(img)` which allocates a blank image and calls `equals` to test emptiness.
- **The "fast math" is a pessimization.** `finv`, `fsin`, `fcos`, `psqrt` are polynomial approximations
  written as user functions with `while` loops and (for `finv`) recursion. `Math.sin` is a shim — a
  direct JS call, ~20 ns. `fsin` is a ~45 ns trampoline *plus* ten float ops and a modulo. Replacing a
  shim with user code is almost always backwards in the simulator.
- **`distortImage` maps textures backwards.** To texture a quad it iterates every *source* texel and
  stamps each as two `imageFillTriangle` calls — 512 native triangle fills for a 16×16 texture on one
  face. It does skip empty source columns via `getRows` + `buf.hash()` and walks columns zig-zag from
  the centre out, but the direction is wrong: a rasterizer walks destination pixels and samples source.
- **No near-plane clipping.** `inds.some(i => rotated[i].z < -dist)` drops the whole face, so geometry
  pops as you walk into it.
- No depth buffer, per-face painter's sort only — intersecting and large faces sort wrong.
  polymesh's author archived it with the note that it's a case study in *"ai assisted code… not review by
  human."* Take the API ideas; not the loop.

---

## Side by side

| | Technique | Numbers | Depth | Per-frame native unit | Texturing |
|---|---|---|---|---|---|
| U3D | Heightmap DDA | float throughout | watermark, zero overdraw | `Buffer.fill` + `setRows` per column | Fx8 accumulator, destination-driven |
| pxt-raycasting | Wolfenstein DDA | Fx8 integer, `Math.idiv` | 1D `dist[x]` per column | `blitRow` per column (fork: per-pixel) | native scaler (fork: per-pixel) |
| pxt-isometric | Cached bitmap | Fx8 for the matrix | painter's, integer key | `imageBlit` per visible tile | baked into the cache |
| arcade-polymesh | Painter's polygons | Fx8 stored, float used | painter's, per face | `fillTriangle` per face | per-texel stamp, 2 fills each |
| arcade-brohann-3d | Painter's polygons | Fx8 stored, float used | painter's, per face | `fillTriangle`/`fillPolygon4` | per-texel stamp |
| **ours** | Triangle rasterizer | Fx8/Fx16 planned | sort or per-span | — own span loops | destination-driven, interpolated |
 
---

## Six conclusions for this project

1. **Nobody here writes a span loop.** All five push pixel filling into a shim. Our interpolating span
   rasterizer is unexplored in this set — meaning no prior art to copy, and `helpers.imageFillTriangle`
   is both a free correctness oracle to diff against and a legitimate fast path for flat-shaded faces.
   (Closest real prior art remains kwx's Carrier 3D and `eanders-ms/pxt-3d`, already in the perf notes.)
2. **The two that share our API shape are the two slowest — and not because of the rasterizer.** Their
   fill is native and fast. They lose in transform/sort/setup: allocating getters per vertex, closures
   per vertex, comparators recomputing keys, image allocation per face per frame. Keep the
   mesh/scene/camera API — it's the right shape for blocks — but make it a façade over flat parallel
   arrays, and make sure no block-facing getter is reachable from inside a render loop.
3. **Steal the watermark before building a z-buffer.** U3D gets zero overdraw and early-out from one
   integer per column. Sorting front-to-back with a per-column filled-range is a cheap first version and
   degrades to painter's back-to-front when geometry interpenetrates.
4. **Texture mapping: destination-driven, Fx8 accumulator, per span.** The generalisation we want is the
   raycaster's `stepPerRow` trick on both axes — compute `du`, `dv` per span at setup, then the loop is
   two adds and a shift.
5. **Near-plane clipping is unsolved in all five.** Everyone rejects whole primitives. Real
   Sutherland–Hodgman clipping against the near plane, once per triangle at setup, is a gap we can fill
   — and it's setup work, not pixel-loop work.
6. **Fixed point only pays if it's never undone.** Only the raycasting lineage stays integral end to
   end. U3D is float throughout and still fast, on structure alone. polymesh/brohann store Fx8 and
   convert at every read, costing more than either pure choice. If we commit to Fx8, commit at storage
   *and* arithmetic — and write `(a * b) >> 8`, not `Fx.mul`.
---

## Sources

- [projectsbyunique/u3d](https://github.com/projectsbyunique/u3d) — `U3D.ts`
- [neintoes/pxt-raycasting](https://github.com/neintoes/pxt-raycasting) — `render_raycasting.ts`
- [AqeeAqee/pxt-isometric-sideview](https://github.com/AqeeAqee/pxt-isometric-sideview) —
  `render_raycasting.ts`, `engine_raycasting.ts`
- [phattisu/arcade-polymesh](https://github.com/phattisu/arcade-polymesh) — `render.ts`, `help.ts`,
  `class.ts`
- [Brohann3214/arcade-brohann-3d](https://github.com/Brohann3214/arcade-brohann-3d) — `module.ts`,
  `class.ts`
- Original raycasting lineage: mmoskal's
  [3D raycasting in Arcade](https://forum.makecode.com/t/3d-raycasting-in-arcade/474) →
  [AqeeAqee's raycasting render](https://forum.makecode.com/t/raycasting-3d-render-blocks-edition/12921/)
