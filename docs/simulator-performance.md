# MakeCode Arcade simulator performance — reference for a software rasterizer

Reference notes for this project (sim-only triangle rasterizer). Derived from reading the pxt
compiler/simulator source directly and benchmarking the code shapes it emits, plus MakeCode forum
prior art. Companion artifact (same content, formatted):
https://claude.ai/code/artifact/f8e74431-90fd-4df8-8c0d-8b9cca3581a2
 
---

## 1. How the simulator actually runs your code

For hardware, pxt compiles Static TypeScript to ARM machine code. **For the simulator it compiles to
JavaScript, but not the JavaScript you wrote.** Every user function becomes one JS function shaped as
`while (true) { switch (step) { ... } }` — a resumable state machine, so the runtime can suspend and
resume any function at any statement boundary (`pause()`, event handlers, the debugger).

Source of truth: `pxtcompiler/emitter/backjs.ts` (codegen) and `pxtsim/runtime.ts` (runtime) in
`microsoft/pxt`.

```ts
// what you write
function fillSpan(p: number, len: number, u: number, du: number) {
    for (let i = 0; i < len; i++) {
        buf[p + i] = tex[(u >> 8) & 4095]
        u += du
    }
}
```

```js
// what the simulator runs (shape of pxt's JS backend output)
function fillSpan__P42(s) {
let r0 = s.r0, step = s.pc;
s.pc = -1;
while (true) {
if (yieldSteps-- < 0 && maybeYield(s, step, r0) || runtime !== pxsim.runtime) return null;
switch (step) {
  case 0:
    s.i = undefined;
    s.i = 0;
  case 1:
    r0 = (s.i < s.arg1);
    if (!r0) { step = 2; continue; }
    r0 = pxsim_BufferMethods.getByte(globals.tex___9, ((s.arg2 >> 8) & 4095));
    pxsim_BufferMethods.setByte(globals.buf___8, (s.arg0 + s.i), r0);
    s.arg2 = (s.arg2 + s.arg3);
    s.i = (s.i + 1);
    { step = 1; continue; }        // back-edge: re-runs the yield check + switch dispatch
  case 2:
    return leave(s, undefined)
  default: oops()
} } }
 
// the call site of any user function:
s.tmp_0 = fillSpan__P42_mk(s);     // allocates a frame object
s.tmp_0.arg0 = s.p;
s.tmp_0.arg1 = 100;
s.pc = 7; return s.tmp_0;          // returns to the runtime's driver loop, which calls the callee
case 7:
r0 = s.retval;
```

### Three consequences that drive everything else

1. **Locals are properties on a heap object.** `s.i`, `s.u`, `s.tmp_0` on a per-call frame object —
   not JS locals, not registers. Globals are `globals.name`; closure captures are `s.caps[i]`;
   class fields are `obj.fields["x"]`.
2. **A user function call is an allocation plus a trampoline round-trip.** The caller allocates a
   frame (`_mk`), writes args as properties, sets `s.pc`, and *returns*. Control goes back to
   `loop()` in the runtime, which calls the callee. Calls never use the JS call stack.
3. **Every loop back-edge and every branch re-enters the dispatch** (`step = N; continue;`), paying
   the yield check plus the `switch`.
   **Shims are different.** Anything declared `//% shim=...` (all of `ImageMethods`, `BufferMethods`,
   `Math_`) compiles to a direct JS call — `pxsim.ImageMethods.setPixel(img, x, y, c)` — with no frame
   and no trampoline. Built-in calls are cheap; *your* function calls are not.
   **Not everything on `Math` is a shim.** `Math.min` and `Math.max` are ordinary TypeScript in the
   pxt libs and compile to `Math_min__P…_mk(s)` — a full 45 ns user call. `Math.ceil`, `Math.floor`,
   `Math.sqrt` etc. are real shims. Check `binary.js` if unsure.
4. **A function with too many locals makes every local slow — ~20x.** All of a function's locals,
   plus the compiler's `tmp_N` scratch slots, are pre-declared in one object literal in its `_mk`.
   V8 builds an object literal with **128 or more properties in dictionary mode**, so every `s.x`
   read and write becomes a hash lookup instead of a fixed-offset load. Measured in Node 26 with
   the emitted frame shape and a z-tested span loop:

   | properties on the frame | time |
   |---|---|
   | 20 / 100 | 29 / 36 ms |
   | 115 / 118 | 58 / 113 ms (already degrading) |
   | 128+ | 600–1200 ms |

   A later benchmark did not reproduce the slowdown at 115 / 118. It timed a pxt-style textured span
   loop (z-test, perspective divide, shade-table lookup) over a 160×120 screen, three runs per size,
   in Node 26:

   | properties on the frame | time per screen |
   |---|---|
   | 60–105 | 0.59–0.68 ms |
   | 110 | 0.59–0.63 ms |
   | 115–127 | 0.59–0.61 ms |
   | 128 / 135 | 6.2–6.7 ms (~10x) |

   So treat 128 as a hard cliff rather than the end of a slope. The cause of the earlier 115 / 118
   numbers is unknown, and both benchmarks are synthetic loops in Node, so confirm with `tRaster` in
   the simulator.

   C3D's first renderer did the whole pipeline in one `render()` with 202 frame properties; its
   raster stage ran 160 ms against the old renderer's 27 ms for the same pixel count, even though
   the old one paid a `setPixel` call and two field increments per pixel. **Aim to keep every hot
   function under ~100 frame properties.** 100–127 is not slow in itself, but it leaves little room
   before the cliff, and the compiler's `tmp_N` slots make the count hard to predict from the source.
   Count them with `node tools/count_frame_properties.js` after a build. It reads the `_mk` functions in
   `built/binary.js` and includes the ~8 bookkeeping properties (`parent`, `pc`, `retval`...), which
   count towards the 128 too.
5. **A whole number in a hot float slot causes stutter.** V8 stores small whole numbers ("Smis")
   differently from decimals. When code it optimized for decimals reads a value that is exactly 0,
   or any other whole number, it can throw that code away ("deopt"), run a slower version and
   recompile. Locals here are heap object properties, so this can repeat forever instead of
   settling after warm-up. It looks like GC, with most frames fast and some several times slower,
   but it isn't.

   C3D hit this once textures were added. With a moving camera, V8 deoptimized ~1700 times in 30 s,
   98% of the frames over 7 ms contained a deopt, and GC took under 1 ms in any of them. The main
   sources, each with its own fix:

   - The clipper's `a + t * (b - a)`, where `b - a` is exactly 0 whenever both vertices share a
     value (u and v are always 0 on untextured models). Fix: `a == b ? a : a + t * (b - a)`.
   - Differences between two vertices in the rasterizers, such as `v1x - v0x`, which are exactly 0
     when both have the same coordinate. That's common after clipping, which puts corners on the
     same screen edge. Fix: `GeometryStage.project` adds a tiny offset that depends on the vertex index
     (`NUDGE_*_STEP` in `C3D_geometry.ts`). The same offset for every vertex isn't enough, because
     it cancels out in the subtraction.
   - Projected values that are exactly whole, such as `u/w = 0`. Fix: a constant offset (`NUDGE_*`).
   - Lights, models and face centres at whole coordinates, and lengths of exactly 1, when spot lights
     were still worked out per face. Shading ~1300 faces went from about 4.4 to 1.6 ms. Fix: offsets on
     the inputs. The deferred lights do the same with `NUDGE` in `C3D_lighting.ts`.
   - Multiplying a light by what gets through a shadow, which is exactly 0 at full strength. A shadowed
     sun took about 25 ms instead of 3 in the first deferred version. Fix: `NUDGE` again, so it's never
     quite 0.
   - The per-vertex offset itself. `i * NUDGE_Z_STEP` is exactly 0 for the first vertex of every model.
     Fix: `(i + 1) * NUDGE_Z_STEP`. See the measurements below.

   Moving camera, all three versions running side by side, 20 s per round, after warm-up:

   | version | p99 frame (3 rounds) | frames over 7 ms (3 rounds) |
   |---|---|---|
   | before | 5.7 / 28.9 / 28.2 ms | 0 / 452 / 448 |
   | clipper fix + constant offset | 13.1 / 28.2 / 25.6 ms | 31 / 388 / 392 |
   | clipper fix + per-vertex offset | 3.9 / 7.6 / 5.9 ms | 0 / 6 / 4 |

   **Repeat these measurements and run the versions side by side.** Even the unfixed code sometimes
   gets a clean run, and the constant offset looked like a complete fix in its first two.

   **It can also cost a steady amount instead of stutter.** The `i * NUDGE_Z_STEP` above made V8 throw
   away `project()` about once a frame, so it mostly ran slow code. Spot light scene (24x24 segment
   floor, box, sphere) in headless Chromium, 8 fresh browsers per version, taking turns. Median of the
   runs' mean times, with the lowest and highest run in brackets:

   | | `project()` | whole frame |
   |---|---|---|
   | no shadow, `i * step` | 0.60 ms (0.11–0.72) | 3.84 ms (3.10–4.29) |
   | no shadow, `(i + 1) * step` | 0.12 ms (0.11–0.13) | 3.24 ms (3.04–3.48) |
   | spot shadow, `i * step` | 0.62 ms (0.11–0.68) | 4.80 ms (3.98–5.03) |
   | spot shadow, `(i + 1) * step` | 0.12 ms (0.11–0.13) | 4.06 ms (3.86–4.32) |

   The 0.11 ms lows of the old code are one lucky run out of the 8. In a deopt log, 1200 frames went from
   about 1400 deopts in `project()` to 2. Scenes with many models gain the most, since each one has a first
   vertex: 200 cubes with an unshadowed sun went from about 10.5 to 7.7 ms per frame (3 runs each). Scenes
   with a handful of small models didn't change measurably.

   **Fixing one zero can move the deopts to another one.** The x and y steps are still 0 for the first
   vertex, and `u * invW` is 0 on untextured models, but neither causes deopts as the code is now. Other
   versions that looked just as good did: making only z a running sum moved them to the x step (~1400),
   and using `i + 1` or running sums for all three steps moved them to `u * invW` (~320–370). It probably
   depends on which `tmp_N` slots the compiler reuses for what, but that wasn't confirmed. So check a
   deopt log after any change to a hot loop, even one that only removes a zero.

   **To diagnose stutter,** record a DevTools performance trace and check whether the slow frames
   contain GC. For deopts, start Chrome with
   `--no-sandbox --js-flags="--log-deopt --logfile=<path>"` and a throwaway `--user-data-dir`, only
   on your own local page. The `code-deopt` lines give a reason (`Smi` for this one) and a line
   number in `built/binary.js`. Major GC still runs between frames about every 2 s, usually for
   4–14 ms, so an occasional single hitch can really be GC.

6. **A call inside a hot loop costs far more than the call.** Moving C3D's triangle setup into a
   function that each rasterizer called once per triangle took rasterizing 200 cubes (~900 triangles
   drawn) from 5 to 20 ms, over 100x what ~45 ns per call predicts. Doing the same work in a pass of its
   own, which writes one flat array per model that the rasterizers read back, took 5.5 ms. The likely
   reason is that every call returns out of the calling function to the driver loop, so V8 keeps losing
   the optimized version of the pixel loop, but that wasn't confirmed with a deopt log.

---

## 2. Measured costs

Method: reproduced the backend's exact emitted shape (frame objects with pre-declared fields,
`while/switch` dispatch, the yield check, the trampoline, real `pxsim` shim bodies), one loop per
operation, 3M iterations, median of 5 trials, minus an empty-loop baseline. Node 22 / V8 12.4.
**Absolute numbers will be 1–3x worse in a browser on typical hardware; the ratios are the durable
part.**

Empty loop iteration in the sim's shape: **2.9 ns**, vs **0.78 ns** for the same loop as plain JS.
That ~2 ns gap is the per-iteration dispatch tax before any work happens.

| Operation | ns above empty loop |
|---|---|
| `float→int (a\|0)` | 0.4 |
| int add | 0.8 |
| `buf[i]` read | 0.8 |
| table lookup | 0.8 |
| int mul + mask | 0.9 |
| Fx8 mul `(a*b)>>8` | 1.1 |
| `Math.floor(a)` | 1.5 |
| Fx8 mul `(a*b/256)\|0` | 2.0 |
| one extra `if` in the loop body | 2.3 |
| int div `(a/b)\|0` | 3.0 |
| perspective `((x<<8)/z)\|0` | 3.4 |
| `Math.imul(a,b)>>8` (what `Fx.mul` compiles to) | 4.7 |
| Fx16 mul `(a*b)>>16` | 5.1 |
| float add | 6.7 |
| `Math.sqrt(a)` | 7.7 |
| float mul | 7.9 |
| float div | 8.8 |
| `Math.sin(a)` | 19.6 |
| **call a user function** | **~45** |

### Integers vs doubles — the 10x line

| Loop body | ns/iter | above baseline |
|---|---|---|
| empty loop (baseline) | 2.84 | — |
| `a`, `b` integral, written `0` | 3.64 | 0.81 |
| `a`, `b` integral, written `0.0` | 3.69 | 0.85 |
| `a` holds a fraction | 10.41 | 7.57 |
| 3 integer ops per iteration | 3.72 | 0.89 |
| 3 double ops per iteration | 19.74 | 16.90 |

Writing `0.0` instead of `0` changes nothing — what matters is whether the value is ever fractional.
Once it is, arithmetic on it costs ~8–9 ns per op instead of ~0.8. **This is the real argument for
Fx8 in the sim** — nothing to do with an FPU, everything to do with how V8 represents a frame slot
that holds a small integer vs one that holds a double.

`Fx.mul`'s `Math.imul(a,b)>>8` measured 4.7 ns; plain `(a*b)>>8` measured 1.1 ns. They agree
whenever `|a*b| < 2^31` (both wrap mod 2^32), so write the shift directly. For headroom past 2^31,
`(a*b/256)|0` is exact up to 2^53 and still only 2 ns.

### The same textured span, six ways

100-pixel span, 20 000 spans (2M pixels ≈ 100 full-screen passes):

| Implementation | ns/pixel | x plain JS | Note |
|---|---|---|---|
| plain JavaScript, JS locals | 1.62 | 1.0 | the ceiling; unreachable from STS |
| sim codegen, all math inline | 6.02 | 3.7 | what good MakeCode code gets |
| sim codegen, unrolled 8x | 6.00 | 3.7 | no gain — shim calls dominate here |
| sim codegen + `screen.setPixel` | 6.25 | 3.9 | a shim is a plain JS call: nearly free |
| sim codegen, float interpolant | 9.06 | 5.6 | +50% |
| sim codegen, per-pixel `if` | 9.11 | 5.6 | +50% for one z-test |
| **sim codegen, 1 user call / pixel** | **51.05** | **31.5** | 8.5x the inline version |
| `Buffer.fill`, one call / span | 0.20 | 0.1 | memset; 30x faster than the loop |
| `img.fillRect(x,y,1,h,c)` / column | 1.97 | 1.2 | native, but allocates (see §5) |
| `img.setRows(x, buf)` / column | 2.38 | 1.5 | native, allocation-free |

On an arithmetic-bound loop (no shim calls), unrolling 8x took 3.94 ns/iter → **1.65 ns/iter, a 2.4x
speed-up**, purely from amortizing the dispatch. Unroll where the body is arithmetic, not where it's
calls.

`fill` on a `number[]` is a TypeScript loop in pxt, unlike the native `Buffer.fill`. Writing it out
unrolled 8x took clearing the 19 200 pixel depth buffer from ~0.29 ms to ~0.23 ms.
 
---

## 3. Frame budget, and the 20 ms cliff

- Screen is **160 × 120 = 19 200 pixels**.
- The Arcade frame loop ends each pass with `pause(Math.max(1, 20 - runtime))`
  (`libs/base/eventcontext.ts`), so the sim tops out near **50 fps** with a ~20 ms working budget.
- That's **~1.04 µs of budget per pixel per frame**. A tight inline loop at 6 ns/px could touch every
  pixel 170 times in one frame. Rasterizing in the sim is very achievable — what kills it is stacking
  15–20 ops per pixel and multiplying by overdraw.
  **The cliff:** the runtime force-yields every 20 ms of continuous execution and resumes via
  `setTimeout(..., 5)`:

```js
// pxtsim/runtime.ts
const yieldDelay = msg.yieldDelay !== undefined ? msg.yieldDelay : 5;
function maybeYield(s, pc, r0) {
    ...
    if (now - lastYield >= 20) {
        lastYield = now; s.pc = pc; s.r0 = r0;
        setTimeout(loopForSchedule(s), yieldDelay);   // costs 5 ms of wall clock
        return true
    }
    return false
}
```

So wall-clock frame time ≈ `cpu + 5 * floor(cpu / 20)`. 19 ms of CPU → 19 ms. 21 ms of CPU → 26 ms.
**Shaving 21 ms to 19 ms buys 7 ms, not 2.** Splitting work across frames only helps if each frame's
chunk stays under 20 ms.

The `yieldSteps--` counter in the emitted loop is reset to 100 on each yield, so `Date.now()` is
called only once per ~100 back-edges. pxt's own comment prices it: *"Date.now() — 100ns on Chrome
mac, 60ns on Safari iPhone XS; yield-- — 7ns on Chrome."*
 
---

## 4. Ranked optimizations

### 01. Get calls out of the inner loop — ~45 ns each

Nothing per-pixel should be a function. The compiler will inline, but only under a narrow rule
(`pxtcompiler/emitter/ir.ts`):

- The body must reduce to a **single returned expression** — no `if`, no local variables, no
  statements, no calls to other user functions.
- Budget: `weight <= 4*args + 36` on the JS target (`inlineBonus` is 30 for JS vs 4 for native, so
  the sim inlines much more aggressively than hardware). A literal or variable weighs 2; each
  operator or shim call weighs ~8. In practice two or three operators inline; a branch never does.
  Consequences for `libs/base/fixed.ts`:

- **Inlines:** `Fx.add`, `Fx.sub`, `Fx.neg`, `Fx.mul`, `Fx.imul`, `Fx.div`, `Fx.idiv`, `Fx.iadd`,
  `Fx.compare`, `Fx.toInt`, `Fx.toIntShifted`, `Fx.toFloat`, `Fx.floor`, `Fx.leftShift`,
  `Fx.rightShift`.
- **Does NOT inline (contains `if`):** `Fx.min`, `Fx.max`, `Fx.abs`, `Fx.ceil`. Every `Fx.max(a,b)`
  in a span loop is a 45 ns round-trip. Write `a > b ? a : b` inline.
### 02. Keep every hot value an integer — ~8 ns per op

Interpolants, edge steppers, texture coordinates, light ramps, z values: integers scaled by 2^8
(or 2^16 if you need precision and can keep products under 2^31).

- Convert with `| 0` (0.4 ns), not `Math.floor` (1.5 ns; different behavior on negatives).
- Prefer `(a * b) >> 8` to `Fx.mul`.
- Perspective divide: `((x << 8) / z) | 0` — 3.4 ns, cheaper than the float equivalent and integral.
- Floats are fine for values used *once*, outside a loop (per-frame camera matrices). Never per-pixel.

**Measured exception: C3D's z-test span loop.** Switching its depth from float NDC z to integers
(z × 2^27, `| 0` on every write) made no visible difference in `tRaster` (~7 ms for 500 cubes
either way). The int conversion only touches two ops per pixel, the depth compare and `z += dzdy`.
The rest of the per-pixel cost is fixed overhead that integers don't change: two
`pxsim_numops_toBoolDecr` calls (loop condition and depth test), a `pxsim_Array__getAt` for the
z-buffer read, the `j`/`y` increments, and the back-edge dispatch. So the ~8 ns vs ~0.8 ns per-op
gap above only pays off in arithmetic-heavy loops (texture coordinate stepping, perspective
divides), not in a loop dominated by calls and branches. C3D kept float depth: it's simpler, has
better precision, and has no scale constant to keep in sync with the clear value or overflow
`| 0`. Comparisons were by eye, not min/median over many frames, so a gain under ~1 ms can't be
ruled out. Measure before reaching for fixed point in a loop like this.
### 03. Move whole spans into native calls — 5–30x

Shims run as ordinary JS inside the simulator, one call per span. `Buffer.fill` is a memset at
0.2 ns/pixel. Anything expressible as "fill this run / copy this run / stretch this column / remap
these colours" should be one call, not a loop. See §5 for the catalogue.

### 04. Hoist every branch out of the pixel loop — ~2.3 ns each

A conditional in a loop body is `if (!r0) { step = N; continue; }` — a full trip back through the
yield check and switch. One per-pixel test added 50% to the span benchmark.

- Clip spans at setup; never test bounds per pixel.
- Split a span at the point a condition changes rather than testing inside it.
- Hoist "is this textured / transparent / lit" to per-triangle and pick a specialised inner loop.
  kwx, after building Carrier 3D: *"any code added to the inner pixel loop tends to tank the
  framerate."*

### 05. Unroll arithmetic-bound loops — 2.4x

Each iteration pays ~2 ns of dispatch. Unroll 8x with a 4/2/1 tail (kwx's `triangle.ts` pattern):

```ts
let y1end = y1 - 7
while (y <= y1end) {
    buf.setUint8(y, col0)
    buf.setUint8(y + 1, col1)
    // ... through y + 7
    y += 8
}
```

No benefit when the body is dominated by shim calls.

### 06. Allocate nothing per triangle, span, or pixel

Frame objects are already being allocated on every call; don't add to it.

- `return [x, y]` allocates. Destructuring allocates. Per-vertex `Vector3` objects allocate.
  Closures allocate.
- Copy MakeCode's own idiom: `helpers.imageFillTriangle` keeps one module-level `_blitArgs` array
  and refills it per call.
- Use pre-sized scratch `Buffer`s and flat arrays indexed by vertex/triangle number.
- **Reading a class field is cheap** — 0.3 ns over baseline; it compiles to `obj.fields["x"]`, a
  monomorphic property load. Plain objects are fine as *storage*. It's their **methods** that cost:
  a method call is a frame allocation + vtable lookup + cast check; an interface call is worse
  (`mapGetByString`).
- Buffer read `buf[i]` (3.65 ns total) beats array read `a[i]` (4.14 ns).
### 07. Precompute tables, don't call Math — 25x

`Math.sin` 19.6 ns vs a `Buffer` lookup at 0.8 ns. Build Fx8 sin/cos tables at startup, reciprocal
tables for the perspective divide if z is bounded, shade ramps as byte tables fed to `img.mapRect`.
`Math.sqrt` (7.7 ns) is usually avoidable — compare squared lengths. `Math.idiv` measured the same
as inline `(a/b)|0`; inline comparisons beat `Math.min`, which isn't a shim at all (§1) — every
`Math.min`/`Math.max` is a 45 ns user call.

### 08. Prefer sorting to per-pixel depth

A z-buffer costs a read, compare, branch and write per pixel — roughly doubles a ~6 ns loop. kwx
tried it and called it "too slow to be useful"; Carrier 3D uses a BSP tree with painter's-order
drawing. `eanders-ms/pxt-3d` ships a depth buffer that only runs in the simulator for this reason.
Given the sim's real budget a z-buffer *is* affordable if the rest of the loop is tight — but if the
scene can be BSP'd, sorting is free by comparison. Middle path: keep depth per **span**, not per
pixel.
 
---

## 5. Native primitives worth building around

Declared `//% shim=...` in `pxt-common-packages`. The underscore-prefixed ones live in
`namespace helpers` and are callable from user code.

| Call | What it does | Use for |
|---|---|---|
| `img.setRows(x, buf)` | writes a Buffer **down column x**, wrapping into the next column | blast a column — or a whole column-major frame — in one call |
| `img.getRows(x, buf)` | the read direction | sampling texture columns |
| `img.blitRow(dx, dy, src, sx, h)` | scales one source column to h pixels | textured vertical spans (what pxt-raycasting uses per screen column) |
| `helpers.imageBlit(dst, xd, yd, wd, hd, src, xs, ys, ws, hs, transparent, check)` | stretch-copies a source rect to a dest rect | textured quads, sprite scaling, axis-aligned stretch |
| `img.fillTriangle(x0,y0,x1,y1,x2,y2,c)` | native flat-filled triangle | flat-shaded polys; a free reference rasterizer to check yours against |
| `img.fillPolygon4(...)` | native flat-filled quad | quad models without splitting |
| `img.mapRect(x, y, w, h, buf)` | remaps every colour in a rect through a 16-byte table | fog, shading ramps, palette cycling, fades — per region |
| `buf.fill(v, off, len)` / `buf.write(off, src)` | memset / memcpy | span fill and copy at 0.2 ns/pixel |
| `buf[i]` / `buf[i] = v` | compiles to `BufferMethods::getByte/setByte` (`//% indexerGet/indexerSet`) | cheapest byte access; marginally cheaper than `buf.setUint8()`, which calls `setByte` anyway |

You can also call `helpers._fillTriangle(img, argsArray)` etc. directly with your own reusable args
array, skipping the wrapper's frame + array stores.

### Sim-specific gotchas in those implementations

- **`setPixel` bumps a revision counter on every call.** The sim's `setPixel` starts with
  `img.makeWritable()` → `revision++; isStatic = false`. Harmless on a scratch buffer; on a sprite's
  image it's what makes the engine recompute hitboxes — the classic "editing images at runtime tanked
  my fps" bug (jwunderl measured 5 fps → 20–30 fps just from stopping it). Note `setRows` does *not*
  call `makeWritable`.
- **`fillRect` allocates two arrays per call in the simulator.** It calls `img.clamp()` twice and
  `clamp` returns `[x, y]`. The sim's `fillTriangle` is implemented as one `fillRect` per column, so
  a 160-wide native triangle allocates ~320 short-lived arrays. Still far cheaper than a user-code
  pixel loop, but it's why `setRows` beats `fillRect` for thousands of columns.
- **`blitRow` computes its vertical step from the source's *width*** —
  `stepFY = ((from._width << 16) / fromH) | 0`. Fine for square textures (the usual raycaster case);
  verify before relying on it with non-square texture images.
- **Sim images are 1 byte per pixel** (`RefImage.data` is a `Uint8Array`, `pix(x,y) = x + y*width`),
  unlike hardware's packed 4bpp. Shims bounds-check and silently drop out-of-range writes, so a
  clipping bug shows up as a performance problem, not an error.
---

## 6. A rasterizer shaped for this machine

1. **One flat scratch `Buffer` as the framebuffer**, laid out **column-major**
   (`index = x * 120 + y`), so a finished frame goes to the screen with a single
   `screen.setRows(0, frame)`. Column-major also matches how spans run in a column-scanning
   rasterizer — which is what the native `fillTriangle` does too.
2. **Geometry in flat typed storage, not object graphs.** Vertices as parallel Fx8 arrays or one
   `Buffer` of packed 16-bit values, indexed by vertex number. Transform whole arrays in one
   function; no `transform(v)` helper per vertex.
3. **One function per pipeline stage, each containing its own loops.** Transform, clip, sort,
   rasterize — four big functions, not forty small ones. Triangle setup and the span loop belong in
   the *same* function so no call crosses the per-pixel boundary. But not *one* function for the
   whole pipeline: at 128 properties the frame object goes to dictionary mode and everything in it
   slows ~20x (§1). Four functions is the floor, not just the ceiling.
4. **Specialised span writers chosen per triangle:** `fillSpanFlat`, `fillSpanTextured`,
   `fillSpanTexturedTransparent` — each a tight integer loop with no conditionals, unrolled 8x with
   a tail.
5. **Clip in setup.** Compute clipped span start/end before the loop so the loop never tests bounds.
6. **Flat colour via native primitives.** For untextured faces, `fillTriangle` or per-column
   `buf.fill` beats anything hand-written. Save your own rasterizer for cases that need
   interpolation.
---

## 7. Measuring

- **Perf counters:** add `?compiler=profile` to the editor URL before `#editor`, then
  `control.enablePerfCounter("raster")` inside a function. Prints total time, call count and average
  per call in microseconds, once a second. Works in the simulator.
- **`game.stats = true`** for the on-screen fps/ms readout.
- **Never profile in debug mode.** Debug/trace builds set `opts.breakpoints` (a breakpoint check at
  every statement) and, more importantly, `target.debugMode` **turns function inlining off entirely**
  in the IR optimizer. Debug timings measure a different program.
- **Read the generated JavaScript** — highest-signal check available. The backend writes the whole
  program to `binary.js`, so you can confirm whether a helper got inlined (its expression appears at
  the call site) or became a `..._mk(s); s.pc = N; return` sequence. `built/binary.js` with the pxt
  CLI; the sim iframe's script in DevTools Sources in the browser.
- **`control.heapSnapshot()`** prints live object counts by type and the biggest 20 objects — fastest
  way to find unintended per-frame allocation.
---

## 8. Sources

- [What is the *most efficient* way to draw a single pixel to the screen?](https://forum.makecode.com/t/what-is-the-most-efficient-way-to-draw-a-single-pixel-to-the-screen/35451)
  — best perf thread on the forum. kwx: *"don't draw single pixels. You either need efficient
  specialized code to draw groups of pixels together, or use native code."* Page 2 has kwx and
  Richard on boxed numbers and a proposed native vector/dot-product API.
- [Carrier 3D (kwx)](https://forum.makecode.com/t/carrier-3d-unfinished-work-in-progress/10573) —
  trapezoid spans drawn a column at a time, specialised fill functions, BSP depth order, reentrant
  polygon clipping.
- [3D graphics test (kwx)](https://forum.makecode.com/t/3d-graphics-test/6285) — flat-shaded
  painter's algorithm, integer math throughout, `setRows` for the background, z-buffer rejected as
  too slow.
- [How would one make these screen effects?](https://forum.makecode.com/t/how-would-one-make-these-screen-effects/12341?page=2)
  — AqeeAqee on replacing 2D pixel loops with `helpers.imageBlit`, and buffer-based
  `getRows`/`setRows` at ~2x pixel-by-pixel (5.3 s → 0.3 s in one case).
- [How to debug performance](https://forum.makecode.com/t/how-to-debug-performance/8681) — jwunderl
  on runtime-modified images and hitbox recomputation.
- [Profiling performance (MakeCode docs)](https://makecode.com/js/profiling)
- [pxt/pxtcompiler/emitter/backjs.ts](https://github.com/microsoft/pxt/blob/master/pxtcompiler/emitter/backjs.ts),
  [pxt/pxtsim/runtime.ts](https://github.com/microsoft/pxt/blob/master/pxtsim/runtime.ts),
  `pxtcompiler/emitter/ir.ts` (inlining rule)
- [pxt-common-packages/libs/screen/sim/image.ts](https://github.com/microsoft/pxt-common-packages/blob/master/libs/screen/sim/image.ts)
  — every drawing shim as the simulator implements it. Worth skimming end to end before writing any
  pixel loop.
- [eanders-ms/pxt-3d](https://github.com/eanders-ms/pxt-3d) — Fx8 rasterizer with a sim-only depth
  buffer. [AqeeAqee/pxt-raycasting](https://github.com/AqeeAqee/pxt-raycasting) — heavily tuned
  raycaster, own fixed point via `Math.idiv`, writes columns with `blitRow`.
