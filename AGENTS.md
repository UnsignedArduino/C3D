# AGENTS.md

This file provides guidance to AI coding agents when working with code in this repository.

## What this is

C3D is a MakeCode Arcade extension: a general-purpose 3D engine (namespace `C3D`) targeting the pxt
Arcade simulator's 160×120, 16-colour screen. Engine source lives in `C3D_*.ts` files at the root of
the repo, not in a `src/` split. Whenever a `C3D_*.ts` file is created, renamed, or deleted, update
`pxt.json`'s `files` list to match, or `testFiles` for `test_C3D_*.ts`. `test.ts` starts the tests (see
their role below). `main.ts` is empty; don't put test code there.
It's built and edited primarily through the MakeCode web editor (import via
`https://github.com/unsignedarduino/C3D`), with `mkc` CLI as the local alternative.
[docs/old_main.ts](docs/old_main.ts) is the old renderer code that this engine's design was built
referencing.

## Commands

This extension targets the simulator only (not hardware/micros). Use the `mkc` CLI
(`npm i -g makecode`), not `pxt`:

```bash
mkc serve   # builds and serves the sim at 127.0.0.1:7001 — typically already running
mkc build -j   # run this specifically to check that a build succeeds
```

`mkc serve` is normally already running in a terminal; saving a file triggers its own build and
reload, so `mkc build -j` is only needed when an explicit build check is wanted (e.g. before wrapping
up a change) rather than for routine edits.

Format with Biome (via `pnpm`; run `pnpm install` once on a fresh clone) after editing any root
or `tools/` `.ts` file, and before committing:

```bash
pnpm format         # formats the root and tools/ *.ts files in place
pnpm format:check   # reports unformatted files without changing them
```

Biome is formatter-only here (linting and import sorting are off in `biome.json`). To keep a statement's
hand-aligned layout, put `// biome-ignore format: <reason>` above it. All text files use LF line endings.

To view output: make sure `mkc serve` is running, open `127.0.0.1:7001` with the chrome-devtools MCP,
read `console.log` output via the console tools, and take a screenshot to confirm visual output.

To check that a change doesn't alter what gets drawn, or how fast, compare the working tree with a commit
from before it:

```bash
pnpm test:visual              # every pixel of fixed scenes against master, under a minute
pnpm test:speed               # frame times against master, a few minutes
pnpm test:visual --ref abc123 # against another commit, both commands take it
pnpm test:speed --after abc123 # measures a commit instead of the working tree
node tools/snapshots/snapshots.js status     # lists the runs, with their ids
node tools/snapshots/snapshots.js wait <id>  # continues a stopped run, or shows its results
node tools/count_frame_properties.js   # after a build, flags functions near 128
```

- **When:** run `test:visual` after any engine change. Also run `test:speed` after touching a per-vertex or
  per-pixel path.
- **Setup:** only `pnpm install`, `mkc`, and Chrome or Edge. They open the browser themselves, and start
  `mkc serve` if it isn't running.
- **`test:visual`** ends with `PASS` or `FAIL` and exits with 1 if any pixel or count differs, or 2 if
  something went wrong. For an intended change, look at the `before.png`, `after.png` and `diff.png` it lists
  (changes in magenta).
- **`test:speed`** never fails. Below 0% in `change` is faster, but a higher score is better. It alternates
  between the two versions for 3 rounds, and marks a test `faster` or `slower` if the ranges of the rounds don't
  overlap. About 1 in 10 tests gets that by chance, so only believe a change that shows up in a second run too.
  `--rounds 5` is more certain. Ignore the change of tests marked `~20 ms`, the simulator's pauses fake large ones
  there. The second table has the change of every stage.
- **Editing during a test:** safe as soon as it prints `Copied the files`. Avoid other heavy work during
  `test:speed`.
- **Several agents at once:** give each its own git worktree (with its own `pnpm install`), or the results mix
  everyone's edits. Only one test runs at a time on a computer, first come first served, so run them in the
  background. If the command gets stopped, `wait <id>` continues with the files it copied and its old place in
  line. Nothing happens to a run while no command waits for it. After merging several optimizations, test the
  combined result too.
- **On `master` after committing,** pass `--ref`, or it compares the commit with itself.

Every run keeps its results and a copy of the source in `built/snapshots/runs/<id>/`, in the main checkout even
when it ran in a worktree. The newest 30 are kept. `tools/snapshots/snapshots.js` runs both, and has commands for
the separate steps and options like `--no-browser`, described at the top of the file.

GitHub runs `pnpm format:check` on every pull request and push to `master`.

`tools/` isn't in `pxt.json`, so it never ships with the extension.

`test.ts` is the entry point for all test code, and its `C3D_TEST_MODE` picks what runs: `"benchmark"` (the
default) runs `test_C3D_benchmark.ts`, and `"scenes"` runs the correctness scenes in `test_C3D_scenes.ts`.
`snapshots.js` runs these same files and sets the mode in its own builds, so leave the default committed. All
three are in `pxt.json`'s `testFiles`, so they never ship with the extension.

`tsconfig.json` targets ES5 with `noImplicitAny` on but `strictNullChecks`/`strictPropertyInitialization`
off; output goes to `built/` (gitignored except what's checked in).

## Architecture

Read [docs/api-design.md](docs/api-design.md) before making any non-trivial change — it's the living
design doc: what's shipped vs. sketched, why each API shape was chosen, known bugs, and the build
order for everything not yet written. The two companion docs it references:

- [docs/simulator-performance.md](docs/simulator-performance.md) — how pxt's simulator actually
  executes code (frame-object state machines, ~45ns per user function call, ~2ns dispatch tax per
  loop iteration, integer vs. float costs) and the native shims (`setRows`, `blitRow`, `fillTriangle`,
  `Buffer.fill`) worth building around instead. Required reading before touching anything in a
  per-vertex or per-pixel path.
- [docs/extension-survey.md](docs/extension-survey.md) — teardown of five other Arcade 3D/raycasting
  extensions, what their pipelines got right and wrong, informing this engine's design.

### Layering (see api-design.md for full detail)

1. **Math (shipped)** — `Vec3`, `Quat`, `Mat4`, `Mat3`, `Frustum`, `EulerOrder`, `clamp1`. Value types
   with mutating, chainable methods (three.js style: `this = ...`, returns `this`). `clone()` is the
   only allocating method on any of them.
2. **Scene graph (shipped)** — `Object3D`: local/world matrices, parenting with both
   world-preserving (`attachToParent`/`detachFromParent`) and local-preserving (`addChild`/
   `removeChild`) semantics, cycle rejection, two-flag dirty tracking (`_localDirty` for TRS changes,
   `_worldDirty` for ancestor changes).
3. **Cameras (shipped)** — `Camera`, `PerspectiveCamera`, `OrthographicCamera` in `C3D_camera.ts`.
4. **Geometry and materials (core shipped)** — `Mesh` (flat `positions`/`indices`/`uvs` arrays,
   face/vertex normals, bounding radius), `Material` with `SingleColorMaterial`, `FaceColorMaterial`
   and `TextureMaterial`, `CullMode`, and `Model` in `C3D_model.ts`. `Mesh.box`,
   `plane`, `sphere`, `cylinder` and `cone` are written; `Mesh.fromHeightmap` and `Model.fromOBJ`
   aren't yet; see api-design.md §6.
5. **Scene and renderer (core shipped)** — `Scene`, `Renderer` and `RendererStats` in
   `C3D_renderer.ts`, which runs one class per stage: `GeometryStage` (`C3D_geometry.ts`), `Rasterizer`
   and `GBuffer` (`C3D_raster.ts`), `Lighting` (`C3D_lighting.ts`) and `ShadowPass`
   (`C3D_shadows.ts`). Together they do transform, clipping, frustum and face culling, float z-buffer,
   single and per-face colour, perspective-correct textures, shadow maps, and deferred lighting with a
   resolve pass. What's left is in api-design.md's status table and §5. The pipeline is split into one
   function per stage on purpose: a single function with ~128+ locals gets a dictionary-mode frame and
   runs ~20x slower (simulator-performance.md §1). Every frame goes through the G-buffer, so brightness
   effects are passes between rasterizing and `Lighting.resolve`.
6. **Lighting (partly shipped)** — `ShadeTable`, `ShadingMode`, `Light`, `DirectionalLight`,
   `SpotLight` and `PointLight` in `C3D_lights.ts`, with `scene.ambient` and flat normals. Lighting is
   fully deferred: the rasterizer only records which face each pixel shows, then `Lighting.apply` runs one
   pass over the screen per light, which works out its share per pixel, tests the light's shadow map, and
   adds what's left to `level`. A new kind of light is a new pass there, and the rasterizers must not
   learn about lights. Hard shadows work for up to `renderer.maxShadowLights` lights:
   `DirectionalLightShadow`, following the view camera or with fixed bounds, `SpotLightShadow`,
   covering the light's cone, and `PointLightShadow`, a cube map of six `ShadowMap`s. By default a shadow
   map is only redrawn when something in it changed (`ShadowUpdate.OnChange`), so anything new that
   affects the map also has to be compared in `ShadowMap.checkAndSnapshotDrawn`. Smooth shading,
   specular highlights, softer shadows and fog are designed but not implemented; see api-design.md §7
   before adding any of them.
7. **Arcade integration** — sketched, not yet implemented; see api-design.md §8.

### Conventions that matter when extending this code

- **Operand order and preconditions go in the method name**, because Static TypeScript has no
  overloading: `multiplyThisWithB(b)` = `this = this·b`, `multiplyAWithThis(a)` = `this = a·this`,
  `multiplyAWithB(a, b)` = `this = a·b` (same pattern on `Vec3.cross*`). A precondition like "axis
  must be unit" is spelled into the name (`setFromNormalAxisAngle`) rather than asserted at runtime.
- **No allocation outside `clone()`.** Mutate in place, use `out` parameters for values that must be
  returned (`toEuler(out)`, `extractNormalMat(out)`, `extractFrustumPlanes(out)`) instead of tuples,
  destructuring, or fresh objects — all of which allocate on this target.
- **Nothing hot calls a user function, a `Vec3`/`Quat` method, or an interface method.** A user
  function call costs ~45ns (a frame allocation + trampoline round-trip, not a real call — see
  simulator-performance.md §1–2); interfaces compile to `mapGetByString`. Per-vertex/per-pixel code
  must read matrix/vector data out of flat arrays into locals ahead of time, per api-design.md §1/§5.
- **UV (0, 0) is the top left of the image, v goes down**, matching Arcade images. This is
  deliberately not the three.js/OBJ convention (bottom left): anything importing those must store
  `1 - v`.
- **Static class fields don't reliably initialize** in this target — constants are lazy `static get`
  properties backed by a `static _field`, not `static readonly`.
- Keep any future "blocks" façade (`//% blockId=...` wrappers) in a separate file from the engine
  internals, never called from the render path — see api-design.md §9.
