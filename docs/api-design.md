# C3D API design

C3D is a general-purpose 3D engine for MakeCode Arcade. Its API follows three.js where that works,
and departs from it where a 160×120, 16-colour screen and the pxt simulator make three.js the wrong
model. Everything lives in the `C3D` namespace.

This doc covers what the API looks like, why, and what is left to build. Two companion docs back it
up:

- [simulator-performance.md](simulator-performance.md) — what things cost in the simulator. The ns
  figures here come from it.
- [extension-survey.md](extension-survey.md) — how other Arcade 3D extensions work and where they
  went wrong.

## Status

| Area | File | State |
|---|---|---|
| Math: `Vec3`, `Quat`, `Mat4`, `Mat3`, `EulerOrder`, `clamp1` | `C3D_math.ts` | Done |
| Scene graph: `Object3D` | `C3D_object3d.ts` | Done |
| Cameras: `Camera`, `PerspectiveCamera`, `OrthographicCamera`, `Frustum` | `C3D_camera.ts` | Done |
| Geometry and materials: `Mesh`, `Material`, `CullMode`, `SingleColorMaterial`, `FaceColorMaterial`, `TextureMaterial`, `Model` | `C3D_model.ts` | Core done, including `Mesh.box`, `plane`, `sphere`, `cylinder` and `cone`. `fromHeightmap` and `fromOBJ` not yet |
| Scene, renderer: `Scene`, `Renderer`, `RendererStats` | `C3D_renderer.ts`, with stages in `C3D_geometry.ts`, `C3D_raster.ts` and `C3D_lighting.ts` (§5) | Core done: transform, near/far/side clipping, per-model frustum culling, back/front-face culling, float z-buffer, single and per-face colour, perspective-correct textures, flat shading, shadow map and resolve passes, background image, wireframe, opt-in stats. Scene traversal and the clipper reuse their scratch arrays |
| Lighting: `ShadeTable`, `ShadingMode`, `Light`, `DirectionalLight`, `SpotLight`, `PointLight`, `LightShadow`, `DirectionalLightShadow`, `SpotLightShadow`, `PointLightShadow`, `ShadowUpdate`, `ShadowFit`, `CubeSide` | `C3D_lights.ts` | Ambient, directional, spot and point lights and `Flat` shading done. Gouraud not yet |
| Shadows | `C3D_lights.ts`, `C3D_shadows.ts` | Hard shadows from several directional, spot and point lights at once (`maxShadowLights`), redrawn only when something changed (`ShadowUpdate`). Directional ones follow the view camera or stay fixed in place (`ShadowFit`), point ones use a cube map. `PCF2x2` not yet |
| Fog | — | Designed (§7), not started |
| Raycasting | — | Not started |
| Arcade integration, blocks | — | Not started |

The old renderer in [old_main.ts](old_main.ts) is reference material only. The new renderer in
`C3D_renderer.ts` is written against the classes below, and already beats it ~2.4x on the old
1000-cube benchmark (§12).

---

## 1. Rules that apply everywhere

### Naming

- **Operand order goes in the name.** Static TypeScript has no overloading, and a reversed
  quaternion product is hard to spot. So `multiplyThisWithB(b)` means `this = this · b`,
  `multiplyAWithThis(a)` means `this = a · this`, and `multiplyAWithB(a, b)` means `this = a · b`.
  `Quat` and `Mat4` both use this pattern, and so do `Vec3.crossThisWithB` / `crossAWithB`.
- **Preconditions go in the name.** `applyUnitQuat`, `setFromNormalAxisAngle`,
  `setLookRotationFromUnitVectors` and `invertOrthonormal` each skip a normalize or a general
  inverse because the caller promises the input is already right. Nothing checks this at runtime.
- **Squared forms are spelled out**: `lengthSquared`, `distanceToVecSquared`. Use them when you can.
  `Math.sqrt` costs ~7.7 ns.

### Allocation

- `clone()` is the only method that allocates.
- A result that isn't `this` goes into an `out` parameter (`toEuler(out)`, `extractNormalMat(out)`,
  `extractFrustumPlanes(out)`). Tuples, destructuring and fresh objects all allocate, so don't use
  them.
- Methods return `this` so calls chain. The exceptions are scalar queries, methods that return their
  `out`, `decompose` (void) and `clone`.

### Hot paths

The public API is objects. Inside the renderer everything is flat arrays. A user function call costs
~45 ns, an interface call compiles to `mapGetByString`, and an `if` in a pixel loop costs ~2.3 ns.

- Code that runs per vertex or per pixel never calls a user function, a `Vec3`/`Quat` method or a
  getter. That includes `Vec3.UP`, so read it into a local first.
- Each model is read into flat arrays and locals once per frame, at the top of the pipeline
  (e.g. `worldMatrix.e` into twelve locals before the vertex loop).
- Use a class hierarchy at scene granularity (one class per light type) and an enum field plus a
  `switch` at triangle granularity.
- **One function per pipeline stage, never one for the whole pipeline.** A function whose locals
  (plus compiler temps) reach ~128 gets a dictionary-mode frame object in V8, and every local
  access in it slows ~20x. The first single-function `render()` had 202 and rasterized 6x slower
  than the old renderer. Stay under ~100 per hot function; count them in `built/binary.js`
  (simulator-performance.md §1). A call per model (~45 ns) is cheap by comparison.
- **No calls inside a rasterizer's triangle loop either.** One call per triangle to a shared setup
  function made the rasterizers ~4x slower (5 to 20 ms on 200 cubes), far beyond the cost of the call
  itself. Give shared per-triangle work its own pass that writes a flat array, like
  `GeometryStage.setup`.
- `Math.min`/`Math.max` are user functions here, not shims (~45 ns each). Use ternaries in
  per-column and per-pixel code.

### Static TypeScript gotchas

- **No interfaces in hot code**, because interface calls compile to `mapGetByString`.
- **Default parameters work only for numbers, `null`, `true` and `false`.** A defaulted *string*
  parameter compiles at the declaration and then fails `TS9212` at every call site that leaves it
  out, with the error reported on the caller's line. This is why `name` is a field set in the
  constructor rather than a constructor parameter.
- **No union types** in public signatures.
- **Static fields don't initialize reliably.** Write constants as `static get X()` over a lazily
  assigned `static _x` (see `Vec3.UP`).
- **Abstract classes are fine. Abstract methods are not.** Calling a body-less `abstract` method
  makes the compiler die with `Assertion failed` in `compileBinary`. There is no source location,
  and it fails at the call site rather than the declaration. Give every member a body, and have the
  base version throw.
- **Destructuring, tuple returns and closures allocate.**
- **`array.length = 0` compiles, then crashes the simulator** (`length_set is not a function`). To
  empty an array that gets reused, `pop()` until its length is 0.

---

## 2. Math (done)

`C3D_math.ts` holds `Vec3`, `Quat`, `Mat4`, `Mat3`, `EulerOrder` and `clamp1`. `Frustum` lives in
`C3D_camera.ts`. They are value types with mutating, chainable methods. `Vec3` and `Quat` are meant
for users. `Mat4` is public, but the common path never makes a user touch one.

- **`Vec3`**: `set`/`copy`/`clone`, `add`/`addScaled`/`sub`/`scale`/`negate`, `dot`, `cross*`,
  `length`/`normalize`/`distanceToVec` (+ squared forms), `applyUnitQuat`/`applyMat4`/`applyMat3`/
  `transformDirection`, `lerp`, `equals`, and the constants `UP` (0,1,0), `FORWARD` (0,0,−1) and
  `RIGHT` (1,0,0).
- **`Quat`**: `set`/`copy`/`identity`/`clone`, `setFromNormalAxisAngle`/`setFromEuler` (all six
  orders)/`setFromUnitVectors`/`setFromRotationMat`/`setLookRotationFromUnitVectors`, `dot`,
  `multiply*`, `conjugate`/`invert`/`normalize`, `slerp`/`nlerp`/`angleTo`/`rotateTowards`,
  `toEuler(out)`, `equals`.
- **`Mat4`**: a flat, 16-element, column-major `number[]` (the GL layout), so multiplies unroll to
  straight-line arithmetic. It has `multiply*`, `compose`/`decompose`, `invert`/`invertOrthonormal`/
  `transpose`, `determinant3`, `maxScaleOnAxis`, `setPerspective`/`setOrthographic`,
  `extractNormalMat(out)`, `extractFrustumPlanes(out)` and `equals`.
- **`Mat3`**: 9 elements, column-major. It only exists to hold normal matrices.

Behaviour you can't tell from the signatures:

- **`Vec3.applyMat4` does the perspective divide.** That's correct for one-off points and for
  `unproject`. The renderer never calls it, because near-plane clipping needs clip-space `w` intact.
- **Degenerate inputs never produce NaN.** Normalizing a near-zero `Vec3` gives zero, and a near-zero
  `Quat` gives identity. `Mat4.invert` leaves a singular matrix unchanged. `decompose` returns an
  identity rotation when two or more axes have collapsed, and rebuilds the missing axis when only one
  has.
- **Near-parallel fallbacks.** `setFromUnitVectors` and `setLookRotationFromUnitVectors` switch to
  `RIGHT` or `UP` when their inputs are nearly parallel, so a camera looking straight down doesn't
  spin. `slerp` turns into a lerp past cos 0.9995. Both `slerp` and `nlerp` take the short
  arc.
- **`extractFrustumPlanes` returns planes in the space the matrix maps from.** Pass the
  view-projection matrix and you get world-space planes.
- **`maxScaleOnAxis` is exact only when the basis is orthogonal.** Under shear it can underestimate
  by up to √3.
- **`Vec3.UP`, `FORWARD` and `RIGHT` are shared instances.** Never mutate them.

---

## 3. Scene graph: `Object3D` (done)

```ts
class Object3D {
    readonly position: Vec3     // position, rotation and scale are the only real state;
    readonly rotation: Quat     // mutate them directly
    readonly scale: Vec3
    name: string
    visible: boolean
    parent: Object3D
    readonly children: Object3D[]
    localMatrix: Mat4
    worldMatrix: Mat4
    matrixAutoUpdate: boolean   // false: you write worldMatrix yourself

    addChild(child): Object3D       // reparent, keeping the child's LOCAL transform
    removeChild(child): Object3D    // keeps LOCAL
    attachToParent(p): Object3D     // reparent, keeping this node's WORLD transform
    detachFromParent(): Object3D    // keeps WORLD
    updateWorldMatrix(force = false): void   // once per frame, on the root
}
```

How it works:

- **Changes are found by comparing against a snapshot.** Each node keeps a copy of the 10 TRS numbers
  it last composed from. That comparison is why `model.position.x += 1` works with no setters. It
  costs ~45 ns per node per frame.
- **There are two dirty flags.** `_localDirty` means the TRS changed, so the local matrix has to be
  recomposed. `_worldDirty` means the parent changed, so only the world multiply needs to run again.
  When the root of a deep hierarchy moves, nothing below it gets recomposed. The flags are public
  fields rather than a `_markDirty()` method because a field write costs ~0.3 ns and a call costs
  ~45 ns. Shadow maps (§7) can't use them to detect movement, because
  `updateWorldMatrix` clears them before the shadow pass runs.
- **`_worldStamp` tells later stages that a node moved.** `updateWorldMatrix` gives the node a new
  stamp whenever it rewrites `worldMatrix`. All nodes share one counter, so no two nodes ever have the
  same stamp, and a saved stamp identifies both the node and where it was. Stamps only say that the
  matrix was rewritten, not that its values are different.
- **Reparenting while keeping the world transform** brings both ancestor chains up to date first.
  `_updateWorldUpward` does this, and it deliberately leaves the dirty flags alone so the next frame's
  update still runs normally. It then decomposes `inverse(parentWorld) · world` back into TRS.
  Cycles are rejected before any of this happens.
- **`matrixAutoUpdate = false`** leaves `worldMatrix` exactly as you wrote it and makes the node's
  children recompute every frame. It also gets a new `_worldStamp` every frame, since there's no way to
  tell if you changed the matrix, so a shadow caster like this redraws the shadow map every frame.

### Non-uniform scale

The rule: **a node with non-uniform scale can have any number of descendants, as long as none of them
is rotated relative to it.** A rotation below a non-uniform scale produces shear, and shear can't be
written as TRS. So stretching a cube into a wall with unrotated children on it is fine, but a scaled
limb pivot is not.

Shear still renders correctly, because `worldMatrix` is the true composition. The things that break
are the ones that assume `W = T·R·S`:

- `decompose`, and with it `attachToParent` / `detachFromParent`. The child visibly jumps.
- The camera's view matrix (§4). It normalizes axis lengths but can't fix axes that aren't
  perpendicular.
- `maxScaleOnAxis`. It underestimates, so culled models can pop in at the screen edge.

If this ever needs enforcing, `_setParent` could dot the columns of `_mTmp` and warn when they aren't
close to orthogonal.

### Convenience methods

These are convenience methods for user code. The renderer never calls them.

```ts
lookAt(target: Vec3, up: Vec3 = null): Object3D          // both in world space; null = Vec3.UP
rotateOnAxis(axis: Vec3, angle: number): Object3D        // local axis, must be unit
rotateOnWorldAxis(axis: Vec3, angle: number): Object3D   // axis in the parent's frame
translateOnAxis(axis: Vec3, distance: number): Object3D  // local axis; FORWARD moves forward
getWorldPosition(out: Vec3): Vec3
getWorldDirection(out: Vec3): Vec3                       // local -Z, in world space
traverse(cb: (o: Object3D) => void): void
getObjectByName(name: string): Object3D
```

`rotateOnAxis` builds a delta with `setFromNormalAxisAngle` and applies it with `multiplyThisWithB`.
`rotateOnWorldAxis` applies it with `multiplyAWithThis`. Both renormalize, so calling them every
frame doesn't drift.

`lookAt` moves the target and `up` into the parent's space with the inverse of its world matrix, then
calls `setLookRotationFromUnitVectors` on the normalized direction to the target. Undoing only the
parent's rotation would miss the target under a mirrored or non-uniformly scaled parent. If the
target is at the node's own position, nothing changes.

`lookAt`, `getWorldPosition` and `getWorldDirection` refresh the ancestors' matrices first, so they
are correct even when something moved since the last render. Their scratch objects are shared
statics, created on first use.

**−Z is forward for every node**, cameras and lights included. three.js uses +Z for objects and −Z for
cameras; having one convention means `lookAt` and `getWorldDirection` never need a special case.

Some three.js methods are left out on purpose, because they are one-liners over what already exists:

- `rotateX/Y/Z` and `translateX/Y/Z`: pass `Vec3.RIGHT`, `UP` or `FORWARD` to the axis versions.
- `setEuler`: use `rotation.setFromEuler`.
- `localToWorld`: use `v.applyMat4(node.worldMatrix)`.
- `getWorldRotation` / `getWorldScale`: use `worldMatrix.decompose`, keeping in mind it's wrong under
  shear.

### Planned subclasses

```
Object3D            also used directly as an empty pivot / mount point
├── Model           mesh + material (done)
├── Billboard       one Image that always faces the camera
├── Camera          (done)
│   ├── PerspectiveCamera
│   └── OrthographicCamera
├── Light
│   ├── DirectionalLight
│   ├── SpotLight
│   └── PointLight
└── Scene           the root
```

Parenting gives you useful behaviour with no extra code. A camera under a model is a chase cam, a
point or spot light under a model is a torch, and a chain of plain `Object3D`s is a limb.

---

## 4. Cameras (done)

```ts
abstract class Camera extends Object3D {
    near: number
    far: number
    readonly projectionMatrix: Mat4
    readonly viewMatrix: Mat4
    readonly viewProjectionMatrix: Mat4
    readonly frustum: Frustum                // world-space planes
    viewportWidth: number                    // last values given to updateMatrices
    viewportHeight: number

    updateMatrices(viewportWidth, viewportHeight): void   // once per frame, after updateWorldMatrix
    project(worldPos: Vec3, out: Vec3): Vec3              // world -> pixels, out.z = NDC depth
    unproject(ndcX, ndcY, ndcZ, out: Vec3): Vec3          // NDC -> world
}

class PerspectiveCamera extends Camera {
    constructor(fovDegrees = 70, near = 0.1, far = 100)
    fovY: number               // radians
    aspect: number             // 0 = take it from the viewport
    getAspect(): number
    fovX: number               // get/set, derived from fovY
    setFocalLength(mm): void
    getFocalLength(): number
}

class OrthographicCamera extends Camera {
    constructor(height = 10, near = -100, far = 100)
    height: number             // world units, vertical
    aspect: number             // 0 = take it from the viewport
    getAspect(): number
    width: number              // get/set, derived from height
    top / bottom / left / right   // getters only
    frameSphere(radius, margin = 1.1): void
}

class Frustum {
    p: number[]                // 6 planes × (a, b, c, d), normalized
    sphereInFrustum(cx, cy, cz, r): boolean
}
```

Decisions:

- **The viewport sets the aspect.** `updateMatrices` takes the render target's size, so the target is
  the only source of truth. A non-zero `aspect` overrides it, which is useful for something like a
  square minimap.
- **`updateMatrices` rebuilds everything every frame.** It updates projection, view, view-projection
  and frustum planes without caching. That costs a few µs per camera. Caching wouldn't work anyway,
  because `updateWorldMatrix` has already cleared the dirty flags by the time this runs.
- **The view matrix tolerates scale.** `updateView` normalizes the world basis and then transposes it,
  instead of calling `invertOrthonormal`. A camera under a scaled parent therefore still works, for
  the price of three `sqrt` per frame. Shear still breaks it (§3).
- **`project` returns pixels and `unproject` takes NDC.** `project` exists for HUD anchors, so it
  answers in pixel indices (a point at the centre of pixel 5 gives exactly 5). Its `out.z` is NDC
  depth: anything outside [−1, 1] isn't visible, and that one test also catches points behind a
  perspective camera (they land at z > 1). For a screen ray, call `unproject(x, y, −1)` for the
  origin and `unproject(x, y, 1)` for a second point on the ray. `unproject` inverts the
  view-projection matrix on every call, so keep it out of loops.
- **Orthographic uses one `height` knob plus aspect**, not six GL bounds. Zooming is
  `height *= 0.9`, and switching camera type means changing one field. The box is always centred on
  the camera. An off-centre volume has to call `Mat4.setOrthographic` directly.
- **Orthographic `near` defaults to −100.** An ortho camera has no eye point, so by default it also
  shows things behind its origin. This is the one way the two camera types differ beyond their main
  knob.
- **Perspective stores `fovY` in radians, but its constructor takes degrees.** `fovX` and focal length
  have no storage of their own and read or write `fovY`. So after an aspect change, the vertical angle
  is the one that stays fixed, which is also what three.js does. Focal length assumes a 24 mm
  *vertical* film gate (35 mm full frame), so a 50 mm lens gives ~27° vertically.
- **`updateProjection` is a concrete method** that throws in the base class (abstract methods crash
  the compiler, §1).
- **Shadow cameras are ordinary cameras** (§7). Each shadow owns one with `matrixAutoUpdate = false`
  and reuses `updateMatrices` and `frustum` unchanged.

**Caveat:** if `aspect` is 0, `getAspect()` returns 1 until the first `updateMatrices`. Reading
`fovX` or `width` before then assumes a square viewport, and *writing* them stores the wrong
`fovY`/`height`. Set them after the first frame, or together with an explicit `aspect`.

---

## 5. Renderer (core done)

### Pipeline requirements

These are lessons from the old renderer, to build in from day one:

- **Clip every vertex attribute.** The vertex buffer is strided (`x y z w  u v  level`), and the
  near-plane clip lerp loops over the whole stride. The old `_clipLerp` hardcoded four components,
  which smears UVs and Gouraud levels on any clipped triangle.
- **Carry the source face index through the clipper.** Colour, normal and material are all looked up
  by face index, so the clipper doesn't need to know about any of them.
- **Clip against the side planes too, or use a guard band.** Without one, far-offscreen vertices make
  the edge walk lose precision. This is an internal choice, not a user setting.
- **The renderer owns its z-buffer.** The target is fixed at construction. The old public, mutable
  `target` could leave its z-buffer the wrong size.
- **Cull per model** with
  `camera.frustum.sphereInFrustum(centre, mesh.boundingRadius * worldMatrix.maxScaleOnAxis())`.
  The old benchmark transformed all 12 000 triangles whether or not they were visible.
- **Use the same NDC→pixel mapping as `Camera.project`**, so HUD anchors line up with rendered
  geometry.
- **Count stats in locals** and write them back once per frame, only when `collectStats` is on. The
  old `this._pixelsTestedThisFrame++` cost two field accesses per pixel.

### Stages

`Renderer.render` only runs the stages in order. Each stage is a class in its own file, and they pass
results on through flat buffers:

| Stage | File | When | What it does |
|---|---|---|---|
| `Lighting.begin` | `C3D_lighting.ts` | per frame | Flattens the lights |
| `ShadowPass.renderMaps` | `C3D_shadows.ts` | per frame, with a shadow light | Redraws each light's shadow map that's out of date (§7) |
| `Lighting.shadeFaces` | `C3D_lighting.ts` | per model | Level and each shadow light's share, per face |
| `GeometryStage` | `C3D_geometry.ts` | per model | Transform, clip, project, then cull and set up triangles |
| `Rasterizer.draw` | `C3D_raster.ts` | per model | Writes depth, colour, level and shares to the `GBuffer` |
| `ShadowPass.apply` | `C3D_shadows.ts` | per frame, with a shadow light | Lowers the level of shadowed pixels |
| `Lighting.resolve` | `C3D_lighting.ts` | per frame | Level and colour to the final colour |

- **Every frame goes through the G-buffer, with or without shadows.** The rasterizers used to have a
  second copy each that wrote final colours when nothing cast shadows. Dropping those costs ~0.7 ms per
  frame without shadows and 58 KB, and it means anything that changes a pixel's brightness is one more
  pass between `draw` and `resolve` that the rasterizers know nothing about.
- **The shadow pass reuses `GeometryStage`** with the light's camera and map size, so it only has its
  own depth-only span loop.
- **Wireframe skips the G-buffer** and draws straight onto the target.

### Internal data

```
// GeometryStage, overwritten by every model
_vertexBuf: number[]   x y z w  u v per vertex, clip space; u v are 0 without a TextureMaterial.
                       Projection turns these into screen x y, NDC z, 1/w, u/w, v/w.
                       Gouraud will add a level
_indicesBuf: number[]
_faceBuf: number[]     source face index per output triangle
_triBuf: number[]      corners, gradients and edge slopes per triangle that isn't culled
_triIntBuf: number[]   its source face, columns and corner offsets, apart from the decimals because V8
                       stores whole numbers differently

// GBuffer, column-major (x * 120 + y)
depth: number[]        float NDC depth; 2 means background
color: Buffer          palette colour before shading
level: number[]        level U, fixed point (level × 16), whole numbers that can go past full
                       brightness. ShadowPass.apply lowers it
contrib: number[]      each shadow light's contribution C, same format, one plane per shadow slot
                       (slot * 19200 + pixel). Grows to the most slots used so far

// Rasterizer
_matTextureBuffer: Buffer  the current model's texture, column-major (x * height + y)

// Lighting
_faceLevelBuf: number[]    U per source face of the current model (§7)
_faceContribBuf: number[]  C per source face and slot of the current model
                       (face * _contribStride + slot)
_lightBuf: number[]    strided x y z intensity strength per light, flattened once per frame (§7)
_lightSlotBuf: number[]  shadow slot per light, or -1
_lightTransformedBuf: number[]  _lightBuf with the directions in the current model's space

// ShadowPass
_receiverBiasBuf: number[]  extra shadow bias for each contribution value the light can give, rebuilt for
                       every light
_casters: Model[]      models that go in the shadow map, empty between frames

// Renderer
_frameBuf: Buffer      column-major like the GBuffer; one setRows to the screen per frame

Each light keeps its own shadow maps in shadow._maps: one ShadowMap, or six for a point light. Each has
its camera, depths: number[] in that camera's NDC, and what it was last drawn with (§7).
```

`Object3D`, `Mat4` and friends show up in the pipeline only at frame or model scale: when lights are
flattened, when a model's faces are shaded, and when its matrix is read into locals before the vertex
loop. Nothing per face, vertex or pixel calls a method.

### API

```ts
class Scene extends Object3D {
    background: number = 0            // palette index
    backgroundImage: Image = null
    ambient: number = 0.2             // light level everywhere, 0..1
    fog: Fog = null
}

class Renderer {
    constructor(target: Image)
    readonly target: Image
    wireframe: boolean = false        // debug
    collectStats: boolean = false
    readonly stats: RendererStats
    shadows: boolean = true           // master switch for every shadow-casting light (§7)
    maxShadowLights: number = 4       // how many lights can have shadows at once (§7)
    render(scene: Scene, camera: Camera): void
    drawShadowMap(light: Light, target: Image, x: number, y: number): void   // debug view of a map
}
```

- **`backgroundImage` is drawn unscaled from the top left, over `background`.** Colour 0 and anything
  the image doesn't cover show `background`, so any image size works. It's composed on the target
  with native calls and read back into `_frameBuf`, once per frame.
- **`wireframe` draws triangle edges instead of filling them,** straight onto the target with
  `drawLine`. Face culling still applies, but there is no depth test, so nothing hides what's behind
  it. Edges use the material's colour, or colour 1 for a `TextureMaterial`. Triangles are drawn after
  clipping, so the edges the clipper adds are visible too.
- **`shadows = false` skips the shadow map and the shadow test.** Shadow lights still shine at full
  strength, so the picture matches one where no light has `castShadow` set.
- **`drawShadowMap` draws a light's map as it was last drawn,** one pixel per texel, clipped to the
  image. Call it after `render`, which overwrites its own target. See §7.
- **Not built yet:** `Scene.fog`.
- **`stats.timeShadowMap` and `stats.timeResolve`** time the shadow maps and the screen passes
  (`ShadowPass.apply` and `Lighting.resolve`). `timeShadowMap` is 0 on frames without shadows,
  and only covers checking for changes on frames that keep the old map.
- **`collectStats` is off by default.** While it's off, the renderer never reads the clock or writes
  to `stats`, which keeps the values from the last frame that collected. In wireframe mode the pixel
  counts are 0.

---

## 6. Geometry and materials (core done)

This section covers the surface's own palette colour or texture. How brightly it is drawn comes from
lighting and the `shading` field, in §7.

```ts
class Mesh {
    constructor(positions: number[], indices: number[], uvs: number[] = null)
                              // computes faceNormals and boundingRadius, not vertexNormals
    positions: number[]       // 3 per vertex
    indices: number[]         // 3 per triangle, counter-clockwise seen from outside
    uvs: number[]             // 2 per vertex, or null; (0, 0) = top left of the image, v down. Only TextureMaterial reads them
    vertexNormals: number[]   // 3 per vertex; unset until computeVertexNormals. Only Gouraud needs them (§7)
    faceNormals: number[]     // 3 per triangle, unit; (0, 0, 0) for a degenerate triangle
    boundingRadius: number    // around the local origin; a plain field for speed, treat it as read-only

    computeFaceNormals(): void
    computeVertexNormals(smoothAngle = 0): void   // degrees; 0 = every edge hard
    computeBoundingRadius(): void

    static box(w = 1, h = 1, d = 1): Mesh         // full side lengths, centred on the origin
    static plane(w = 1, d = 1, segsX = 1, segsZ = 1): Mesh   // faces +Y, one-sided
    static sphere(r = 1, segs = 8, rings = 6): Mesh          // poles on the Y axis
    static cylinder(r = 1, h = 1, segs = 8): Mesh            // along Y, capped, centred on the origin
    static cone(r = 1, h = 1, segs = 8): Mesh                // tip at +Y, capped, centred halfway up

    // not yet written
    static fromHeightmap(img: Image, scale: Vec3): Mesh
}

abstract class Material {
    cull: CullMode = CullMode.Back
    shading: ShadingMode = ShadingMode.Flat   // §7
}
enum CullMode {
    Back,     // hide faces pointing away from the camera; the usual choice
    Front,    // hide faces pointing toward it, e.g. the inside of a textured room box
    None      // two-sided surfaces: a plane, leaf or flag
}

class SingleColorMaterial extends Material {
    color: number             // palette index for every face
    constructor(color: number)
}
class FaceColorMaterial extends Material {
    colors: number[]          // 1 palette index per triangle of the mesh it's drawn with
    constructor(colors: number[])
}
class TextureMaterial extends Material {
    texture: Image            // colour 0 is transparent, as everywhere in Arcade; mesh needs uvs
    constructor(texture: Image)
}

class Model extends Object3D {
    mesh: Mesh
    material: Material
    castShadow: boolean = true      // drawn into shadow maps (§7)
    receiveShadow: boolean = true   // darkened by shadows (§7)
    constructor(mesh: Mesh, material: Material = null)   // null = new SingleColorMaterial(1)

    // not yet written
    static fromOBJ(text: string): Model   // SingleColorMaterial, or FaceColorMaterial if the file uses usemtl. Flips v
}
```

```ts
new Model(Mesh.box(), new SingleColorMaterial(2))        // one colour
new Model(carMesh, new FaceColorMaterial(carColors))     // a colour per face
new Model(Mesh.box(), new TextureMaterial(crateImg))     // a texture
```

### Normals and bounds

- **The constructor computes face normals and the bounding radius, nothing else.** Vertex normals
  are opt-in, because only Gouraud reads them and computing them can rewrite the vertex list (below).
  If you edit `positions` or `indices` afterwards, call `computeFaceNormals` and
  `computeBoundingRadius` again yourself; nothing tracks changes.
- **Winding is counter-clockwise seen from outside**, so a face normal is `(b − a) × (c − a)`,
  normalized. A degenerate triangle gets a zero normal rather than NaN, matching §2.
- **`computeVertexNormals(smoothAngle)` averages, at each corner, the normals of the faces touching
  that corner's position whose normal is within `smoothAngle` degrees of the corner's own face.**
  Each face is weighted by its area. `0` still blends exactly coplanar faces (there's a small
  tolerance for float error), so a subdivided flat quad stays flat.
- **Neighbours are found by position, not by vertex index.** Positions are rounded to 1e-4 and
  grouped, so vertices that are already duplicated (UV seams, a builder's per-face box corners, or a
  split from an earlier call) still smooth across each other.
- **`computeVertexNormals` rebuilds `positions`, `uvs` and `indices`.** `vertexNormals` is indexed per
  vertex, so every distinct (position, normal, uv) at a position becomes one vertex: corners that need
  different normals or UVs are split, identical duplicates are merged, and unreferenced vertices are
  dropped. The arrays are replaced, not edited in place. Vertex order changes, but **face order
  doesn't**, so `faceNormals`, `FaceColorMaterial.colors` and a builder's documented triangle order
  all stay valid. Calling it again with the same `smoothAngle` gives the same result, whatever was
  called before. Any per-vertex attribute added to `Mesh` later (vertex colours, skin weights) must be
  copied and compared in its split/merge step, or splits will drop it.
- **`computeVertexNormals` is a load-time call.** It allocates freely (a string key per vertex, a
  list per position) and is far too slow for per-frame use.

### Materials and models

- **The material picks exactly one colour source, and holds that source's data.** There are no
  precedence rules to learn: a `SingleColorMaterial` has no texture to forget about, and nothing is
  inferred from which fields are null.
- **The renderer picks a path with `instanceof`, once per model:** native fill, per-face lookup, or
  textured spans. There's no `kind` field, because a field could disagree with the actual class, and
  a user's subclass of, say, `SingleColorMaterial` still matches. In the simulator, `instanceof` compiles
  to the runtime's `checkSubtype` helper (a null test, a vtable `===`, then a class-number range
  compare), which is plain JS, not a pxt frame. The `as` cast after it is erased and the field read
  is unchecked, so a chain of three tests costs a few ns per model, about the same as reading and
  switching on an integer. `Light` keeps its `type` field (§7) for a different reason: lights get
  flattened into number arrays each frame, and materials don't.
- **A material only says what colour a surface is.** `cull` lives on the base class because every
  material needs it. How a surface reacts to light is one more base-class field, `shading`, added in §7.
  The colour ramps used for shading are global (§7), not per material.
- **Shadow flags live on the `Model`, not the material.** Whether something casts or receives a
  shadow is about the object's role in the scene (a skybox, a ground plane), not its colour, and
  three.js puts them in the same place.
- **Face colours are appearance, so they live on the material, not the mesh.** A red car and a blue
  car share one mesh and differ only in their `FaceColorMaterial` colour arrays. With the colours on the
  mesh, recolouring would mean cloning the geometry. The cost is that a `FaceColorMaterial` is tied
  to its mesh's triangle count. It still covers multi-colour low-poly models (car body, windows,
  wheels) with one mesh and one material, so there's no need for material groups or slots.
- **UVs are geometry, so they live on the mesh.** They're per vertex and go through the clipper with
  the positions. Every builder fills them in so any built-in mesh can take a texture; other materials
  ignore them. A `TextureMaterial` on a mesh whose `uvs` are missing or aren't exactly 2 per vertex
  is an error, checked once per model.
- **The vertex stride is always 6,** even for untextured models, which store 0 for u and v. That costs
  two writes and two multiplies per vertex and nothing per pixel, which is cheaper than the
  complexity of a stride that changes per model.
- **UVs outside 0..1 repeat the texture,** negative ones included, and textures can be any size.
  JavaScript's `%` keeps the sign and `| 0` rounds towards zero, so both go wrong below 0. The
  rasterizer avoids that once per triangle, by shifting the UVs by a whole number until none are
  negative. The pixel loop is then a plain `% size`.
- **Textures are perspective correct, with one divide per pixel.** `u/w`, `v/w` and `1/w` step
  linearly across the triangle, and the divide only runs for pixels that pass the z-test.
- **Transparent texels write neither colour nor depth,** so whatever is behind a hole shows through
  regardless of draw order.
- **The texture is copied out with `getRows` every time a model is drawn,** so editing an image
  animates it with no invalidation call.
- **`Rasterizer._drawTextured` is a separate function from `_drawFlat`,** so flat colours don't pay for
  texturing. It's close to the frame size limit (~112 properties when first written, with a ~20x
  slowdown at 128, see simulator-performance.md §1), so count them before adding locals to it.
- **UV (0, 0) is the top left of the image, and v goes down.** This is a deliberate choice to match
  Arcade images, where row 0 is at the top: u maps to x and v to y, and the textured path never
  flips anything. It differs from three.js and OBJ files, which start at the bottom left, so
  `fromOBJ` must store `1 - v`, and so must anyone copying UVs over by hand. Every builder follows
  it.
- **`box` shows the whole texture on each face,** upright and unmirrored from outside, which is why
  it has 24 vertices and not 8.
- **`sphere`, `cylinder` and `cone` wrap the texture around Y once,** unmirrored from outside, with its
  middle at +Z and its left and right edges meeting at −Z. The vertices at −Z are doubled, since they
  need both u = 0 and u = 1. A sphere pole or cone tip has one vertex per triangle, with u in the
  middle of that triangle's slice.
- **`cylinder` and `cone` caps show a circle cut from the texture,** the same way up as the ±Y faces of
  `box`. Each is a fan from a rim vertex (`segs − 2` triangles), which is cheaper than a fan around a
  centre vertex (`segs`) and looks the same with one light level per face.
- **Segment counts are rounded down and clamped** to the smallest that gives a valid shape: 1 for
  `plane`, 3 around the round shapes, 2 rings for `sphere`. `sphere` has `2 · segs · (rings − 1)`
  triangles, 80 by default; `cylinder` has `4 · segs − 4` (28) and `cone` `2 · segs − 2` (14).
- **Builders document their triangle order** (e.g. `box`: +X, −X, +Y, −Y, +Z, −Z, two triangles
  each), so a `FaceColorMaterial` colour array can be written for them by hand. That order survives
  `computeVertexNormals`.
- **`fromOBJ` returns a `Model`, not a `Mesh`,** because an OBJ with `usemtl` carries per-face
  colours, which now belong to the material.
- **A `Model` always has a material.** Passing `null` (or nothing) gives `SingleColorMaterial(1)`,
  so the renderer never has to test for a missing one.
- **Meshes and materials can be shared** between models. Since `computeVertexNormals` replaces the
  mesh's arrays rather than editing them, two meshes built from the same `positions` array stop
  sharing it after the call.
- **`boundingRadius` is in local space.** The per-frame scale factor comes from `maxScaleOnAxis()`,
  which costs one `sqrt` per model.

---

## 7. Lighting, shadows and fog (flat directional lighting and basic shadows done)

Built so far: `ShadeTable`, `scene.ambient`, `DirectionalLight`, and the `Unlit` and `Flat` shading
modes, spot and point lights, plus hard shadows from all three kinds of light. Gouraud, the rest of
shadows and fog are still designs.

Everything in this section computes one thing: a brightness **level** for each face, vertex or
pixel. The level selects a row of the shade table, and that row turns the surface's palette colour
into the colour that gets drawn. A shadow is the same idea in reverse: it removes one light's share
of a pixel's level.

Shadows are first class, not an add-on. Any directional, spot or point light can cast them, every
model casts and receives them by default, and the frame pipeline is shaped around them. This is
affordable because measured throughput is well above what the per-op tables suggest (the full
69k-triangle Stanford bunny renders in ~26 ms wall time on a fast laptop), and realistic scenes are
many low-poly models rather than one dense one.

### Shade table

A 16-colour palette can't mix light: a blue light on a red surface can't make magenta. So light is a
single number, and each colour's ramp decides what that colour turns into as it gets darker.

```ts
class ShadeTable {
    static get global(): ShadeTable   // the table the renderer uses for lighting
    constructor(levels = 8)
    readonly levels: number
    readonly table: Buffer            // levels × 16 bytes, indexed (level << 4) | colour
    setRamp(color: number, ramp: number[]): void   // palette indices from level 0 up, ending with color
    resetToDefault(): void            // hand-picked ramps for the default Arcade palette
}
```

- **Users edit ramps, and the engine builds the table from them.** A ramp is a short list of palette
  indices. For example, `setRamp(2, [15, 14, 2])` makes red fade through brown to black. Ramps can be
  any length, because each one is stretched across `levels`.
- **There is one global table, because the palette is global.** A game that changes its palette
  calls `setRamp` to match. Generating ramps automatically from the palette's RGB values could come
  later, but with only 16 colours, hand-picked ramps look better.
- **Colour 0 stays transparent** and is never shaded.
- **The top level draws every colour unchanged,** because each ramp ends in its own colour. `Unlit`
  faces just use that row, so the rasterizers need no separate path for them.
- **Short ramps go black sooner.** At the default `ambient` of 0.2 a face turned away from every light
  lands on level 1 of 7, where ramps of up to 4 entries still round to their first colour (15, black)
  and 5-entry ramps have moved on. From `ambient` 0.3 (level 2), every default ramp with 3 or more
  entries has left black.
- **The renderer reads `table` into a local once per frame**, so a shaded colour costs one buffer
  read.
- **`levels` is at most 16.** The default ramps have at most 5 colours, so more levels than that
  would only make the table bigger.

Flat colours, textures, Gouraud, shadows and fog all use this one mechanism. It's a generalized
version of U3D's `shadeLUT` (see the survey).

### Shading modes

Lighting adds one field to the `Material` base class, so every subclass gets it:

```ts
class Material {
    // ...the §6 fields
    shading: ShadingMode = ShadingMode.Flat
}
enum ShadingMode { Unlit, Flat, Gouraud }
```

| Mode | When the light is computed | Extra cost per pixel |
|---|---|---|
| `Unlit` | Never; the colour is drawn as stored | None for a flat colour; one table read per texel |
| `Flat` | Once per face, from the face normal | None for a flat colour; one table read per texel |
| `Gouraud` | Once per vertex, then the level is interpolated across the triangle | One add and one table read |

`Gouraud` isn't built yet, and currently draws the same as `Flat`.

Shadows add to these costs only when a shadow-casting light is active (see Shadows).

- **`Unlit` is still useful once lights exist**, for skies, glowing objects and anything that
  should ignore lighting. Unlit surfaces are never shadowed.
- **Gouraud will band hard** when a ramp has only three or four colours. The classic fix is ordered
  dithering: add a 4×4 Bayer offset to the level before the lookup, for one more table read per
  pixel. `PCF2x2` shadow edges need the same dither, so it gets built with those first (§11).
- **Phong is not planned.** Per-pixel lighting means interpolating a normal, renormalizing it and
  computing a dot product for every light at every pixel. That costs several times what Gouraud does.
  With only a few colours per ramp, Phong's smoother diffuse shading is barely visible. Its real
  payoff is specular highlights, and those would also need ramps that go brighter than the base
  colour. Revisit only if highlights are wanted. Per-pixel falloff for spot and point
  lights is cheaper, but isn't planned either (see Lights).

### Lights

```ts
class Light extends Object3D {
    type: LightType           // an enum field, not a virtual method
    intensity: number = 1     // turn a light off with `visible = false`
    castShadow: boolean = false
    readonly shadow: LightShadow   // always present; the map is allocated on the first frame it's needed
}
enum LightType { Directional, Spot, Point }

class DirectionalLight extends Light {    // shines along its local -Z; aim it with lookAt
    readonly shadow: DirectionalLightShadow
}
class SpotLight extends Light {           // shines along its local -Z
    range: number = 10        // linear falloff to zero at range
    angle: number = 0.6       // cone half-angle, radians
    penumbra: number = 0.2    // fraction of the cone, at its edge, that fades to zero
    readonly shadow: SpotLightShadow
}
class PointLight extends Light {
    range: number = 10        // linear falloff to zero at range
    readonly shadow: PointLightShadow
}
```

Ambient light is `scene.ambient`, not a light object. It has no position or direction, so there's no
reason for it to live in the scene graph. Ambient is never shadowed, so it is the floor a shadow
darkens to.

How lighting runs:

- **Flatten once per frame.** `Lighting.begin` copies the visible lights into two strided arrays.
  Directional lights go into `_lightBuf`, with `LIGHT_STRIDE` = 5 numbers per light:
  `x y z intensity strength`. `x y z` is the unit world-space direction *towards* the light (its local
  +Z axis), so a face's brightness is a plain dot product with its normal. One strided array matches
  `_vertexBuf` and costs hot functions one local instead of one per attribute. Loop up to `_lightCount`,
  because the array never shrinks. The light's shadow slot, or −1, is in `_lightSlotBuf` instead,
  because V8 stores whole numbers differently.
- **Lights with a position have their own array and pass.** `_localLightBuf` has `LOCAL_LIGHT_STRIDE` =
  14 numbers per light: position, direction, intensity, range, the cone's outer cosine, the inverse
  width of its penumbra, shadow strength, and the direction again for shadows (zeros for a point
  light, whose map has no axis). `_shadeLocal` adds them up per face before the directional loop, which
  starts from that sum, so scenes without such lights pay nothing. Point lights use the same pass with a
  cone that covers everything, so the loop has no branch on the light's type.
- **Light in model space.** For each model, `shadeFaces` rotates each light direction into the
  model's local frame once. Lighting a face is then one dot product against the mesh's precomputed
  face normal. No matrix inverse is needed:
  - **Uniform scale:** dot the light direction with each column of the world matrix and divide by the
    scale. This is exact, mirrored models included.
  - **Non-uniform scale:** use the columns of the normal matrix from `extractNormalMat` instead, and
    divide each face's result by the length of its transformed normal. That adds one normal transform
    and one square root per face.
  - **Spot and point lights** also need their position in model space. The inverse of the world matrix
    is the normal matrix transposed, so that needs no separate inverse. Distances have to be world
    distances, and dividing the range by the scale only works for uniform scale. Instead, the world
    length of a model-space vector $\mathbf{v}$ is $\sqrt{\mathbf{v}^T G\,\mathbf{v}}$ with
    $G = M^T M$, worked out once per model. That is exact for any scale, mirroring and shear included.
- **One level per source face.** `shadeFaces` runs before clipping and stores the level × 16 in
  `_faceLevelBuf`. The rasterizers look it up by source face, so every piece of a clipped triangle
  gets the same shade. Wireframe skips this stage. Spot and point lights are measured at the
  middle of the face, so a floor under one needs to be split up (`Mesh.plane`'s `segsX` and `segsZ`) for
  the light's circle to show.
- **Per-pixel falloff is not planned.** The shadow resolve already rebuilds pixel positions, so
  distance alone would be cheap, but the angle to the light also needs a normal per pixel. That is one
  more G-buffer value for every span loop to write, plus lighting work per pixel for each light.
  Splitting up large faces near a light costs nothing per pixel, and Gouraud will blend the levels
  between the vertices. It won't replace splitting: a light in the middle of a large face is still
  missed if every vertex is out of its range.
- **Cost.** Ambient is free. A directional light is one dot product per face (Flat) or per vertex
  (Gouraud). A spot or point light costs about 4–5× a directional one (subtract, length, divide,
  and one more dot product for the cone). The cone fades linearly between `cos(angle)` and
  `cos(angle · (1 − penumbra))`. Point lights don't need it, but sharing the loop is simpler.
- **Culling.** A point or spot light only affects models whose bounding sphere touches its range
  sphere. That test is the whole light-culling scheme: there's no per-model ranking and no cap on
  unshadowed lights.

Deferred: hemisphere ambient (sky and ground levels mixed by `normal.y`, which would be one more
field on `Scene`).

### Shadows

**Built so far:** the shadow, main and resolve passes below, for up to `maxShadowLights` visible
lights of any type with `castShadow`. Each one's `shadow` has `mapSize`, `bias`, `slopeBias`, `strength`, `update`,
`needsUpdate` and `camera` (`cameras` for a point light), directional ones also have `fit`, `distance` and `setBounds`, and models have `castShadow` and
`receiveShadow`. The filter is always hard. Both `ShadowFit`s and all three `ShadowUpdate` modes work.
`renderer.shadows` turns all of it off, and `renderer.drawShadowMap` shows a light's map.

**Not yet:** `PCF2x2`.

#### Where the test runs

A per-pixel shadow test can run in one of two places:

- **Forward:** interpolate each shadowed light's light-space coordinates across every triangle and
  test inside the span loop.
- **Deferred:** rasterize normally, then run one screen-space pass that rebuilds each visible
  pixel's position from the z-buffer and tests it against the shadow maps.

C3D does it deferred, for three reasons:

1. **The span loops stay simple.** Forward shadows multiply the specialised loops (Flat, Gouraud,
   Textured, each × shadowed-light count) and push the raster function toward the ~100-local frame
   cliff (§1), since each light adds three or four interpolants and a perspective divide.
2. **Cost scales with screen pixels, not triangles or overdraw.** At 160×120 that is a fixed 19 200
   tests per light at most. Many low-poly models means many triangles and lots of overdraw, which is
   exactly where deferred wins.
3. **It keeps the shade-table model.** Light stays a scalar level; a shadow subtracts one light's
   share of it.

#### Frame pipeline

When at least one light has `castShadow` set (and `renderer.shadows` is on), a frame runs in three
stages:

1. **Shadow passes.** For each shadow-casting light whose map is stale, rasterize the models with
   `castShadow` into its map, depth only: transform, clip, and a z-only span loop, with no materials
   and no shading. Casters are culled against the light's frustum, not the view's.
2. **Main pass.** As in §5, except the span loops also write three things per pixel: the base
   palette colour into `color`, the unshadowed level $U$ into `level`, and each shadowed
   light's contribution $C_i$ into its plane of `contrib`. For Flat faces the level and contributions
   are constant per face, but they still have to be written per pixel, after the z-test (and the
   transparency test for textures): a `buf.fill` over the span would overwrite the values of closer
   surfaces that hide part of it. Gouraud interpolates one extra value per shadow slot.
3. **Screen passes.** `ShadowPass.apply` runs the shadow test for every pixel and lowers `level` where
   it fails. Then `Lighting.resolve` shades the base colour through the shade table and writes
   `_frameBuf`.

With no shadow-casting lights, or with `renderer.shadows` off, stage 1 and `ShadowPass.apply` don't run.
The rest is the same (§5).

#### Level arithmetic

For a pixel with unshadowed level $U$ and shadowed contributions $C_i$, the resolve computes

$$
L = \operatorname{clamp}\!\Big(U - \sum_i (1 - s_i)\, C_i\Big)
$$

where $s_i \in [0, 1]$ is the pixel's visibility from light $i$ (0 or 1 for `Hard`, fractional for
`PCF2x2`), already scaled by `shadow.strength`.

- **$U$ and $C_i$ are stored unclamped**, as fixed point level × 16. A pixel saturated by several
  lights still darkens correctly when one of them is blocked. Clamping happens once, in the resolve.
  That's why both are `number[]`: in a `Buffer` they would stop at 255, a brightness of about 2.3 with 8
  levels. Capping only $U$ makes shadows too dark, and capping only $C_i$ makes them too light.
- **$C_i$ is zero for faces turned away from light $i$, and for pixels out of its range.** The resolve
  skips light $i$ wherever $C_i = 0$, which on typical scenes is about half the screen for a
  directional light and most of it for a local one.
- **Acne doesn't hide itself.** Self-shadowing artefacts appear near grazing angles, where $C_i$ is
  small, but with only 8 levels even a small subtraction can visibly change the colour. Receiver bias
  (see Behaviour) deals with it.
- **`receiveShadow = false`** makes the main pass fold that model's $C_i$ into $U$ and write
  $C_i = 0$, so the resolve skips its pixels with no extra branch. `Unlit` surfaces behave the same.

#### Rebuilding the pixel position

The z-buffer holds NDC depth. For each shadowed light, fold the pixel→NDC viewport inverse $S^{-1}$,
the camera's inverse view-projection and the light's view-projection into one matrix, once per frame:

$$
M = P_L\, V_L\, (P\, V)^{-1}\, S^{-1}, \qquad
\mathbf{p}_L = M \begin{bmatrix} x \\ y \\ z \\ 1 \end{bmatrix}
$$

The framebuffer is column-major, so the resolve walks down columns: $x$ is fixed and $y$ steps by 1.
That splits the product into a per-column constant, a per-pixel step and a per-pixel depth term:

$$
\mathbf{p}_L = \underbrace{M_{\cdot 0}\,x + M_{\cdot 3}}_{\text{per column}} + M_{\cdot 1}\,y + M_{\cdot 2}\,z
$$

Per pixel that is 4 adds, 4 multiply-adds, one reciprocal for the divide by $w$, two multiplies to
get texel coordinates, a `| 0` each, one map read and one compare. Point lights use
$M = T(-\mathbf{l})\, (P\,V)^{-1}\, S^{-1}$ instead, with $\mathbf{l}$ the light's position, to get the
vector from the light to the pixel and pick a side of the cube with it (see Behaviour).

#### API

```ts
class LightShadow {
    mapSize: number = 128         // texels per side; changing it reallocates on the next frame
    bias: number = 0.002          // constant depth offset, in halves of the camera's near to far
    slopeBias: number = 1         // × each caster triangle's depth slope, applied at triangle setup
    strength: number = 1          // 0..1: the fraction of the light a shadow removes
    filter: ShadowFilter = ShadowFilter.Hard
    update: ShadowUpdate = ShadowUpdate.OnChange
    needsUpdate: boolean = false  // re-render once on the next frame, in any mode
    readonly camera: Camera       // the light's view; inspect it, don't edit it. not on point lights
}
enum ShadowFilter {
    Hard,     // one tap
    PCF2x2    // four taps, fractional visibility; pairs with Bayer dithering
}
enum ShadowUpdate {
    EveryFrame,   // always re-render the map
    OnChange,     // re-render when something that affects the map changed since it was last drawn
    Manual        // re-render only when needsUpdate is set, or for a new mapSize
}

class DirectionalLightShadow extends LightShadow {
    readonly camera: OrthographicCamera
    fit: ShadowFit = ShadowFit.View
    distance: number = 30                           // View fit: covers the view camera's near..distance
    setBounds(center: Vec3, radius: number): void   // sets fit to Fixed
}
enum ShadowFit {
    View,     // follow the view camera; re-renders when it turns or moves by about a texel
    Fixed     // a fixed world-space sphere; re-renders only when a caster or the light moves
}

class SpotLightShadow extends LightShadow {
    readonly camera: PerspectiveCamera   // fov from the light's angle, up to 160°, far from its range
}

class PointLightShadow extends LightShadow {   // a cube map: 6 maps of mapSize², each with a camera
    mapSize: number = 64
    readonly cameras: PerspectiveCamera[]   // in CubeSide's order
}
enum CubeSide { PositiveX, NegativeX, PositiveY, NegativeY, PositiveZ, NegativeZ }
```

```ts
const sun = new DirectionalLight()
sun.lookAt(new Vec3(-1, -2, -1))
sun.castShadow = true
sun.shadow.setBounds(new Vec3(0, 0, 0), 20)   // static level: the map renders once, until something moves
scene.addChild(sun)

sky.castShadow = false
sky.receiveShadow = false
ground.castShadow = false                     // a floor almost never shadows anything
```

#### Behaviour

- **The names follow three.js:** `light.castShadow`, `light.shadow.*`, and `castShadow` /
  `receiveShadow` on models. Model defaults are `true` (three.js defaults to `false`), so switching a
  light's shadow on is enough to see shadows. Opt out for skyboxes and large floors.
- **The map is allocated lazily**, the first frame a light with `castShadow` is rendered.
  Freeing it when `castShadow` goes false isn't built yet. The memory is visible on `mapSize`: a 128² directional or spot map
  is 16 384 numbers, a 64² point-light cube is 24 576.
- **A shadow is a camera.** Each shadow owns a camera with `matrixAutoUpdate = false` that copies the
  light's world matrix, and reuses `updateMatrices` and `frustum` unchanged. Spot shadows take their
  fov and far plane from the light; point shadows use six 90° cameras.
- **`View` fit** puts a box around the view camera's frustum from `near` to `distance`, fitted to a
  sphere, then snaps the box to the texel grid so edges don't shimmer as the camera moves. The
  sphere is the smallest one around that part of the frustum, so its size only depends on the
  camera's lens, `near` and `distance`, and turning the camera doesn't change the texel size.
  - Depth along the light is snapped too, so a camera move too small to reach the next texel leaves
    the matrix exactly as it was, and `OnChange` keeps the map.
  - **It's the default, and `distance` is the quality setting.** The default 70° camera with
    `distance = 30` needs a radius of about 35, so a 128² map has texels about 0.55 units wide, against
    0.16 with `setBounds(center, 10)`. Lower `distance` for small scenes. Past it, surfaces
    may fall outside the map and render unshadowed.
  - An `OrthographicCamera` counts from its `near` too, which is −100 by default. Raise `near`, or use
    `Fixed`.
  - With `Manual`, the map stays where the camera was when it was last drawn.
- **`Fixed` fit** uses the sphere from `setBounds`, or radius 10 around the origin without one. It is
  what makes static scenes cheap, because moving the view camera doesn't affect the map.
- **`OnChange` compares with the last draw, not the last frame,** so changes made while shadows were off
  still count. `ShadowMap.checkAndSnapshotDrawn` checks these, and saves the new values as it goes:
  - Each caster in the light's frustum: its `_worldStamp` (§3), mesh and `cull`. This also catches
    casters that were added, removed, hidden, or moved in or out of the frustum.
  - The shadow camera's view-projection matrix, which covers the light's direction and `setBounds`.
    Moving a directional light without turning it changes nothing, so it doesn't redraw.
  - `mapSize`, `bias` and `slopeBias`. `strength` isn't used until after the map is drawn.
- **Editing a mesh's arrays in place isn't detected.** Set `needsUpdate` afterwards. It works with
  `OnChange` as well as `Manual`, and is cleared once the map is drawn.
- **`Manual` still draws the first frame,** and again when `mapSize` changes, since the old map has the
  wrong size. On other frames it leaves the shadow camera alone too, because `ShadowPass.apply` needs
  the camera the map was drawn with.
- **Bias is per caster triangle.** The depth slope is already known at triangle setup in the shadow
  pass, so `bias + slopeBias × slope` is added there and costs nothing per texel.
- **Receiver bias covers nearly edge-on faces.** A pixel on a steep face can land in a texel filled by
  a flatter neighbour, which only got that neighbour's small caster bias. So the resolve also allows
  for the receiving face's own slope. $C_i$ gives the angle to the light, so `_receiverBiasBuf` holds
  one bias per possible value (one texel × tan, with tan capped at 10), and each pixel costs one lookup.
- **Spot and point lights need another receiver bias,** for two reasons: $C_i$ also has falloff and the cone in it,
  so it doesn't give the angle, and a texel covers more the farther away it is.
  - A flat face's NDC depth is linear across a perspective map, so one number per face is exact at any
    distance. With $h$ the distance from the light to the face's plane, $\theta$ the angle between the
    face's normal and the light's axis, and $k = 2fn/(f - n)$, NDC depth changes by
    $k \sin\theta / h$ per unit of $\tan$ across the map. It is capped at the same 10 texels.
  - `_shadeLocal` stores $\sin\theta \cdot range / h$ as a 6-bit logarithmic code above the 20 bits of
    $C_i$ (`CONTRIB_BITS`), so the rasterizers copy it along without knowing about it.
    `_slopeBiasBuf` holds the bias for each code.
  - The constant `bias` is applied in the resolve, scaled by $1/distance^2$, instead of in the shadow
    pass. Added to NDC depth directly, it would be worth far more world depth far from the light.
  - It costs a little shadow at the edges, and on faces that get less than about one level from the
    light a shadow can go missing.
- **Pixels behind a spot light** ($w \le 0$) are skipped, since they could land on a valid texel.
- **Nothing outside a spot light's map is shadowed.** The map covers the cone, up to a half-angle of 1.4,
  where a flat map already stretches a lot. Past that the light still shines, without shadows. A large
  face can also be lit outside the cone, because it only has one level.
- **Point lights use a cube map:** six 90° cameras at the light, facing ±X, ±Y and ±Z in
  world space, with `far` at `range`. They ignore the light's rotation, so turning it redraws nothing.
  - **Every side that needs a redraw gets it in the same frame.** Spreading the sides over several frames
    was considered and dropped: if the light moved partway through, the sides would be drawn from
    different places, and shadows would break where they meet.
  - **Each side has its own snapshot for `OnChange`,** so a side whose casters didn't change keeps its
    map. A character walking past a lamp only redraws the sides that see it, before or after the move.
    Moving the light redraws all six, and so do `needsUpdate` and a new `mapSize`.
  - **The resolve picks the side from the largest component** of the light-to-pixel vector $\mathbf{v}$,
    ignoring signs. Dividing the other two by it gives the place on that side's map. That can land
    exactly on the far edge, so clamp it to the last texel.
  - **One reciprocal per pixel is enough,** like for spot lights. $M$ gives $(w\mathbf{v}, w)$, and
    neither picking the side nor the division needs $w$ taken out first. With $a$ the largest component
    of $w\mathbf{v}$ without its sign, the texel comes from the other two times $1/a$, and the depth from
    $w/a$. $w$ is positive for every visible pixel, so it can't flip the side.
  - **Maps store NDC depth, like spot maps.** `_drawDepth` interpolates linearly across a triangle, which
    is right for NDC depth but not for view depth. The sides share `near` and `far`, so one formula turns
    a pixel's depth into it: $(f + n)/(f - n) - k\,w/a$, with $k$ as for spot lights. No `sqrt` is needed.
  - **The receiver bias assumes $\sin\theta = 1$,** so the slope code holds $range / h$. The real angle
    depends on the side, and one face can cover several. The guess is exact for a floor seen by a sideways
    camera, where the slope matters most. Straight below the light it should be 0, but there it only
    forgives one texel, about 3% of the distance at the default `mapSize`. The 10 texel cap uses the
    distance to the middle of the face, since there's no axis to measure along.
  - **There is no direction without shadows,** unlike a spot light's map. In return, a texel is about
    three times as wide as in a default spot light's map, because 64 of them cover 90°.
  - **A model around the light, like a lampshade or bulb, needs `castShadow = false`,** or it blocks all of
    the light.
- **Shadow slots.** Each shadow-casting light takes one plane of `contrib`. Past
  `maxShadowLights`, shadow lights still shine but render unshadowed. Directional lights go first, and
  siblings added to the scene earlier before later ones, since they have no position to rank by. Spot
  lights get what's left, closest to the camera first, ranked together with point lights. Unshadowed
  lights have no cap.
- **Every slot is written for every drawn pixel,** zeros included. Otherwise a pixel would keep the
  share of a farther surface that was drawn there first.
- **Several `View` fits all redraw when the camera moves.** Give secondary lights `Fixed` bounds, so
  their maps only redraw when a caster or the light changes.
- **Limiting the resolve to a light's screen rectangle isn't built.** The rectangle around the range
  sphere is too small: a large face can be lit past the range, and its shadow would stop at the edge of
  the rectangle. Pixels with $C_i = 0$ are already skipped after one read.
- **`renderer.drawShadowMap`** draws a light's map into an image, from white for the nearest depth in
  it to black for the farthest. Empty texels leave the image as it was, and a light with no map yet
  draws nothing. It's for checking fit and bias, and isn't meant for gameplay. For a point light, `side`
  picks one of the six maps, because all of them don't fit on the screen at the default size. They share
  one scale from white to black, so they can be compared.

#### Costs

These are upper bounds from the per-op table (simulator-performance.md §2); the bunny timing suggests
real numbers are lower.

| Work | Cost |
|---|---|
| Directional or spot map, re-rendered | About one depth-only view of the casters in range (128² ≈ the screen's 19 200 pixels) |
| Point-light cube, all six sides | About one or two depth-only views, since each side only draws the casters in its sixth. Less when only some sides changed |
| Resolve, per shadowed light | ≤ ~100 ns × the pixels it touches: ~2 ms full screen, much less after $C_i = 0$ skips |
| Extra main-pass writes | ~0.8 ns per value per drawn pixel: base colour, $U$, and one $C_i$ per slot |

The biggest lever is `OnChange` with a `Fixed` fit: with a static sun over static geometry, the map
costs almost nothing most frames and only the resolve is paid. With 200 static cubes, `timeShadowMap`
went from ~9–10 ms with `EveryFrame` to ~0.3 ms, which is the check for changes.

Each extra shadow light costs about 2.5 ms where most of the screen is lit: ~2.2 ms in the shadow test
and ~0.4 ms of `contrib` writes. The `main_*lights` benchmarks, with cached maps, take 5.2, 7.8, 10.3
and 12.9 ms for one to four lights. Scenes with one shadow light or none didn't measurably change when
slots were added.

A spot light's shadow over about a third of the screen (`spot_shadow`) adds ~1.6 ms with a cached map,
and redrawing its map from ~1300 triangles (`spot_redrawn`) another ~5 ms.

A point light in the same place (`point_shadow`) adds ~2.6 ms with cached maps, because it lights more
of the screen, and redrawing all six sides (`point_redrawn`) another ~5 ms. In the middle of 200 cubes,
redrawing every side takes ~24 ms (`cubes200_redrawn`), and only checking them for changes ~1.2 ms,
against ~0.3 ms for a directional light, because every caster is tested against six frustums. So keep
a point light's `range` short, and avoid moving one through many casters.

Frames longer than 20 ms include a pause of ~6 ms from the simulator's scheduler, counted in whichever
stage is running at the time. That can look like a slower `resolve` in `cubes200_4lights`.

#### Later

- **Static and dynamic caster layers.** Keep a cached map of the casters that haven't moved, copy it
  each frame, and draw only the movers on top. A caster that moves is demoted to the dynamic layer;
  the static layer is rebuilt when that happens. This is the big win for "static level, a few moving
  characters" and needs no API. Copying a 128² map is ~16k reads and writes, or one `buf.write` if
  maps become `Buffer`s.
- **Cascades** for large outdoor views. At 160×120, `View` fit with a sensible `distance` is probably
  enough.

#### Open questions

- **Map format.** `number[]` of floats, `getNumber(UInt16LE)` on a `Buffer`, or two byte buffers.
  With caching, the format matters as much for the per-frame copy as for the resolve's reads.
  Measure.
- **Alpha-tested casters.** Leaves and fences with colour-0 holes need a textured depth loop in the
  shadow pass. Per material (`castsAlphaShadow`?), or always on for `TextureMaterial`?
- **Billboards** (§8): cast as a light-facing quad, as a blob shadow, or not at all?
- **Gouraud with shadows** interpolates one $C_i$ per slot in the span loop. That's fine at one or
  two slots; count the frame properties at four.

### Fog

```ts
class Fog {
    near: number
    far: number
    table: ShadeTable = null  // null: fade to dark through ShadeTable.global
}
```

- **Fog turns depth into a fog level** per face (per vertex for Gouraud). It's nearly free, and it
  hides the far plane. When the resolve pass is running for shadows, fog moves there and becomes
  per pixel, since the resolve already reads each pixel's depth.
- **Without a table of its own, fog just lowers the light level**, so distant things fade to black
  through the same ramps as lighting. This needs no extra setup and suits dark scenes.
- **For coloured fog, give it its own `ShadeTable`** whose ramps start at the fog colour. For example,
  for white fog, `setRamp(2, [1, 3, 2])` makes red fade through pink to white. Level 0 means fully
  fogged.
- **Fog adds little per-face work.** A flat face looks up both tables once. A textured face combines
  the two into one 16-byte table per face.
- **Fog applies after shadows**, so a shadowed pixel in the distance fades toward the fog colour like
  any other.

---

## 8. Arcade integration (planned)

```ts
namespace Engine {
    function start(scene: Scene, camera: Camera): void   // owns the frame loop
    function stop(): void
    function renderer(): Renderer
    function deltaTime(): number
    function onBeforeRender(cb: () => void): void
    function onAfterRender(cb: () => void): void         // draw HUD here
}

class Billboard extends Object3D {
    image: Image
    lockY: boolean = false    // true: turn about Y only (trees, characters)
}

class RaycastHit {
    object: Model
    distance: number
    point: Vec3
    faceIndex: number
}
function raycast(root: Object3D, origin: Vec3, dir: Vec3, maxDistance: number, out: RaycastHit): boolean
```

- **`Engine.start`** hooks `game.onUpdate`, then runs `updateWorldMatrix`, `camera.updateMatrices`
  and `render` into the screen image every frame. The manual path stays available.
- **`Billboard`** earns its place because every extension in the survey ended up needing one. Size
  comes from the normal `scale`. Whether it casts shadows is open (§7).
- **`raycast`** returns only the nearest hit, written into `out`; it returns `false` on a miss and
  allocates nothing. It tests bounding spheres first, then triangles. That covers picking (feed it a
  ray from `unproject`), line-of-sight checks and ground snapping.
- **To put a sprite over a 3D point**, call `camera.project(node.getWorldPosition(tmp), out)` and
  place the sprite at `out.x, out.y` when `out.z` is within [−1, 1].

---

## 9. Blocks (planned)

Blocks get a flat façade in a separate file, e.g. `Blocks3D.setPosition(model, x, y, z)` and
`Blocks3D.rotateBy(model, x, y, z)`, with `//% fixedInstance` for things like a default camera. The
render path never calls it. The engine's own names (`multiplyAWithThis`) aren't meant to be block
labels. Design this layer before the core API settles.

---

## 10. Known issues

- **`Mat4.extractNormalMat`'s uniform-scale path returns R/s.** That is the correct normal matrix,
  but normals transformed by it come out with length 1/s, so a model at scale 2 would be lit at half
  intensity. The renderer isn't affected: it lights uniformly scaled models without this matrix (§7), and
  renormalizes otherwise. Any other caller has to renormalize, or the fast path could return R.
- **`Mat4.extractNormalMat` leaves `out` untouched when a scale axis is 0.** Set `out` to something
  sensible first, as `shadeFaces` does with `identity()`.
- **Two-sided faces are lit from their front normal only.** With `CullMode.None` or `Front`, a face
  seen from behind gets the front's brightness. The fix is a second level per face from the negated
  normal, picked in the rasterizer by the sign of `area2`, allowing for mirrored models.
- **`OrthographicCamera.frameSphere` only sets `height`.** On a viewport taller than it is wide, the
  sphere can get clipped horizontally, which contradicts the method's comment. It doesn't happen at
  160×120, and shadow maps are square, so they aren't affected either.
- **`_setParent` silently does nothing when a reparent would create a cycle** (the `throw`s are
  commented out). That is easy to miss while debugging.
- **Scratch objects are per instance and created lazily** (`Quat._aTemp/_xTemp/_yTemp/_zTemp/_mTemp`,
  `Object3D._mTmp`, `Camera._invTmp`). Any `Quat` that ever does a look-at keeps three `Vec3`s and a
  `Mat4` forever. Shared module-level scratch would be smaller, since nothing here is reentrant.
  Check that namespace-level initializers run in the right order across files before switching.
- **`computeVertexNormals` misaligns short `uvs`.** It only treats `uvs` as present when there are
  at least 2 per vertex. A non-null array shorter than that is kept unchanged while the vertices
  around it get reordered, so it no longer matches them. Either treat it as an error or set it to
  `null`.
- **`computeVertexNormals` doesn't recompute `boundingRadius`.** Dropping unreferenced vertices can
  only shrink the true radius, so the stale value is conservative and culling stays correct, just
  slightly looser.

---

## 11. Build order

1. **Done.** `Object3D` convenience methods and `Mesh.box`.
2. **Done.** Renderer: transform, near and side clipping over the strided buffer, a flat-colour rasterizer,
   z-buffer and per-model frustum culling. Unlit only at this step (§5).
3. **Done.** `ShadeTable` with the default ramps, `scene.ambient`, `DirectionalLight` and `Flat` shading
   (§7). One dot product per face gives most of the visual payoff.
4. **Done.** Directional shadows: the depth-only shadow pass, the G-buffers, the resolve pass, `Hard`
   filter, `View` and `Fixed` fit, `ShadowUpdate`, `renderer.shadows` and `drawShadowMap`.
5. **Done.** UVs in the vertex stride and the textured rasterizer path (§6).
6. **Done.** `Mesh.plane`, `sphere`, `cylinder` and `cone`.
7. **Done.** Several shadow lights at once: one `contrib` plane and one map per light, and
   `maxShadowLights` (§7). Tested with directional lights.
8. **Done.** `SpotLight` and its shadow, which needs a single perspective map.
9. **Done.** `PointLight` and its cube-map shadow. Per-pixel falloff is not planned (§7,
   Lights), so split up large faces near a light.
10. `PCF2x2`, and the ordered dithering that smooths its edges.
11. Gouraud shading, with its per-slot $C_i$ interpolants and the dithering from step 10.
12. Fog.
13. `Engine.start`, `Billboard`, `raycast`, `Mesh.fromHeightmap` and `Model.fromOBJ`.
14. Blocks façade.

Shadows came straight after directional lighting because the G-buffer changes what every span loop
writes. Gouraud comes after the other light types and their shadows for the same reason: several shadow
lights add a $C_i$ per slot. Waiting means the Gouraud loop, and the per-vertex lighting behind it, get
written once with every light type in place. Until then, spot and point lights give each face a single
level, so large faces near one look evenly lit.

Several shadow lights come before spot and point lights because their shadows need the slots too. The
rest is flexible: fog doesn't depend on the other steps.

---

## 12. Benchmarking

- **`tools/snapshots/snapshots.js` compares two versions of the engine**, pixel by pixel over fixed
  scenes (`capture`, `diff`) and by frame time (`bench`, `times`). It can build any commit, so there are
  no stored baselines. Add a scene to `scenes.ts` for anything new that draws, between `// #if ClassName`
  and `// #endif` if it needs a class that older commits don't have. A pure refactor or a
  caching change should differ by 0 pixels.
- **The old benchmark scene is a worst case.** It has 1000 unit cubes in a ±5 box with the camera at
  z = 10, which gives ~112 covered pixels per triangle with ~93% of them z-rejected. It measures
  triangle setup and overdraw, not span throughput. Keep a second scene with fewer, larger triangles,
  so you can tell which half of the pipeline a change moved.
- **The transform floor** is `compose` plus `multiplyAWithB` for each moving node: about 1 µs, since
  floats cost ~8 ns per op. A thousand nodes is ~1 ms of the 20 ms budget, but only if clean subtrees
  really get skipped. To check, measure a deep hierarchy with one moving root: its descendants should
  redo the world multiply and recompose nothing.
- **Shadows need their own scene:** many low-poly models under one shadowed directional light, timed
  three ways: map cached (`Fixed`, nothing moving), one caster moving, and `View` fit with the camera
  moving. Time the shadow pass, main pass and resolve separately, so the cost of each is visible.
- **`helpers.imageFillTriangle`** draws a flat triangle natively. Diff it pixel by pixel against the
  rasterizer to check correctness during refactors.
