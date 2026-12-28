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
| Scene, renderer: `Scene`, `Renderer`, `RendererStats` | `C3D_renderer.ts`, with stages in `C3D_geometry.ts`, `C3D_raster.ts` and `C3D_lighting.ts` (§5) | Core done: transform, near/far/side clipping, per-model frustum culling, back/front-face culling, float z-buffer, single and per-face colour, perspective-correct textures, deferred lighting, shadow maps, background image, wireframe, opt-in stats. Scene traversal and the clipper reuse their scratch arrays |
| Lighting: `ShadeTable`, `ShadingMode`, `Light`, `DirectionalLight`, `SpotLight`, `PointLight`, `LightShadow`, `DirectionalLightShadow`, `SpotLightShadow`, `PointLightShadow`, `ShadowUpdate`, `ShadowFit`, `CubeSide` | `C3D_lights.ts`, `C3D_lighting.ts` | Ambient, directional, spot and point lights done, worked out per pixel after everything is drawn (§7). Faces are flat; smooth shading and highlights are designed (§7), not started |
| Shadows | `C3D_lights.ts`, `C3D_shadows.ts`, `C3D_lighting.ts` | Hard shadows from several directional, spot and point lights at once (`maxShadowLights`), redrawn only when something changed (`ShadowUpdate`). Directional ones follow the view camera or stay fixed in place (`ShadowFit`), point ones use a cube map. `PCF2x2` not yet |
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

- **Clip every vertex attribute.** The vertex buffer is strided (`x y z w  u v`), and the near-plane
  clip lerp loops over the whole stride. The old `_clipLerp` hardcoded four components, which smears
  UVs on any clipped triangle.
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
| `Lighting.begin` | `C3D_lighting.ts` | per frame | Forgets the last frame's faces |
| `ShadowPass.renderMaps` | `C3D_shadows.ts` | per frame, with a shadow light | Redraws each light's shadow map that's out of date (§7) |
| `Lighting.addFaces` | `C3D_lighting.ts` | per model | Saves which way each face points, in world space |
| `GeometryStage` | `C3D_geometry.ts` | per model | Transform, clip, project, then cull and set up triangles |
| `Rasterizer.draw` | `C3D_raster.ts` | per model | Writes depth, colour and face ID to the `GBuffer` |
| `Lighting.apply` | `C3D_lighting.ts` | per frame | Ambient, then one pass over the screen per light, shadows included |
| `Lighting.resolve` | `C3D_lighting.ts` | per frame | Level and colour to the final colour |

- **The rasterizer knows nothing about light.** It records what each pixel shows, and all lighting
  happens afterwards. Anything that changes a pixel's brightness is one more pass between `draw` and
  `resolve`.
- **Every frame goes through the G-buffer, with or without lights.** The rasterizers used to have a
  second copy each that wrote final colours when nothing cast shadows. Dropping those cost ~0.7 ms per
  frame without shadows and saved 58 KB.
- **The shadow pass reuses `GeometryStage`** with the light's camera and map size, so it only has its
  own depth-only span loop.
- **Wireframe skips the G-buffer** and draws straight onto the target.

### Internal data

```
// GeometryStage, overwritten by every model
_vertexBuf: number[]   x y z w  u v per vertex, clip space; u v are unused without a TextureMaterial.
                       Projection turns these into screen x y, NDC z, 1/w, u/w, v/w.
_indicesBuf: number[]  read only: the mesh's own indices when nothing needed clipping
_faceBuf: number[]     source face index per output triangle. Read only too, 0 1 2 ... when nothing
                       needed clipping
_triBuf: number[]      corners, gradients and edge slopes per triangle that isn't culled. Leftovers from
                       older triangles where start >= end in _triIntBuf, so check that first
_triIntBuf: number[]   its source face, columns and corner offsets, apart from the decimals because V8
                       stores whole numbers differently

// GBuffer, column-major (x * 120 + y)
depth: number[]        float NDC depth; 2 means background
color: Buffer          palette colour before shading
level: number[]        light level × 16, whole numbers that can go past full brightness. Written by
                       Lighting.apply, but only when a light differs per pixel
faceId: number[]       which face is visible, an index into Lighting._faceBuf. 0 means unlit

// Rasterizer
_matTextureBuffer: Buffer  the current model's texture, column-major (x * height + y)

// Lighting
_faceBuf: number[]     4 numbers per face drawn this frame, from every model: unit world normal
                       x y z, then 1 if it receives shadows. Face 0 is reserved for unlit
_firstFace: number     where the current model's faces start in it, or -1 if it's unlit
_faceLevels: number[]  level × 16 per face from ambient and the directional lights without shadows
_perPixel: boolean     whether level was filled this frame
_pixelToWorld: Mat4    pixel and depth to world position, rebuilt once per frame
_toMap: Mat4           world position to texel and depth on the current light's shadow map

// ShadowPass
_casters: Model[]      models that go in the shadow map, empty between frames

// Renderer
_frameBuf: Buffer      column-major like the GBuffer; one setRows to the screen per frame

Each light keeps its own shadow maps in shadow._maps: one ShadowMap, or six for a point light. Each has
its camera, depths: number[] in that camera's NDC, and what it was last drawn with (§7).
```

`Object3D`, `Mat4` and friends show up in the pipeline only at frame, light or model scale: when a
light's pass starts, when a model's normals are transformed, and when its matrix is read into locals
before the vertex loop. Nothing per face, vertex or pixel calls a method.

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
  (`Lighting.apply` and `Lighting.resolve`), so `timeResolve` is where almost all lighting shows up.
  `timeShadowMap` is 0 on frames without shadows, and only covers checking for changes on frames that
  keep the old map. `timeModelShadeFaces` is only `Lighting.addFaces`; the name is from when faces were
  lit there.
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
    vertexNormals: number[]   // 3 per vertex; unset until computeVertexNormals. For smooth shading, nothing reads them yet (§7)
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
  are opt-in, because only smooth shading will read them and computing them can rewrite the vertex list (below).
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
  switching on an integer. `Light` has a `type` field instead (§7), from when
  lights were flattened into number arrays each frame. `Lighting.apply` reads it once per light.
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
  two writes per vertex and nothing per pixel, which is cheaper than the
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
  centre vertex (`segs`) and looks the same with one normal per face.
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

## 7. Lighting, shadows and fog (flat shading and hard shadows done)

Built so far: `ShadeTable`, `scene.ambient`, directional, spot and point lights, the `Unlit` and `Flat`
shading modes, and hard shadows from all three kinds of light. Smooth shading, specular
highlights, softer shadows and fog are still designs.

Everything in this section computes one thing: a brightness **level** for each pixel. The level selects
a row of the shade table, and that row turns the surface's palette colour into the colour that gets
drawn.

**Lighting is deferred:** nothing is lit until every model has been drawn. A frame then goes:

```
every face's level = ambient + each directional light without shadows
every pixel's level = its face's level
for each other light:
    for each pixel that isn't background or unlit:
        position = rebuilt from the pixel's depth
        normal   = _faceBuf[faceId]
        amount   = how much this light gives (position, normal)
        if the light's shadow map says something is in the way: amount *= 1 - strength
        level += amount
final colour = shadeTable[level, colour]
```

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

Flat colours, textures, shadows and fog all use this one mechanism. It's a generalized
version of U3D's `shadeLUT` (see the survey).

### Why light is deferred

Light can be worked out in one of two places:

- **Forward:** per face or vertex while a model is drawn, before anyone knows which pixels stay visible.
- **Deferred:** per visible pixel, from what the G-buffer remembers.

C3D started out in between. Light was added up per face, the rasterizers copied the total and every
shadow light's share of it into each pixel, and a shadow pass subtracted the share again where the light
was blocked. It's fully deferred now, mainly because that is easier to understand and change:

1. **Each light is one function that reads from top to bottom,** in world space: how far, which angle,
   is it blocked, add. A blocked light just doesn't add, so nothing has to be taken away again. A new
   kind of light is one more function, and nothing else has to know about it.
2. **The span loops stay simple.** They write one face ID, however many lights there are. Shadows in the
   span loops would push the raster functions toward the frame size cliff (§1), since each light adds
   three or four interpolants and a perspective divide.
3. **Spot and point lights look right on large faces.** Distance and angle are measured at every pixel,
   so a light makes a smooth circle on a floor of two triangles. Per face, that floor had to be split
   into many small ones.
4. **Cost scales with screen pixels, not triangles or overdraw.** At 160×120 that is at most 19 200
   pixels per light.

**The price is that spot, point and shadowed lights cost time per pixel,** even if they reach nothing.
Directional lights without shadows only cost time per face. See Costs.

### Shading modes

Lighting adds one field to the `Material` base class, so every subclass gets it:

```ts
class Material {
    // ...the §6 fields
    shading: ShadingMode = ShadingMode.Flat
}
enum ShadingMode { Unlit, Flat }   // Smooth is planned
```

| Mode | What the lights see |
|---|---|
| `Unlit` | Nothing. Its pixels get face ID 0, every light skips them, and the colour is drawn as stored |
| `Flat` | One normal for the whole face. Distance, cone and shadows are still per pixel |
| `Smooth` | Planned: a normal per pixel, blended from the triangle's corners |

- **`Unlit` is still useful once lights exist**, for skies, glowing objects and anything that
  should ignore lighting. Unlit surfaces are never shadowed.
- **There's no Gouraud shading.** It lights the vertices and blends the levels across the triangle, which
  is forward lighting. The enum had a `Gouraud` that was never built and drew the same as `Flat`, so it
  was removed.

### Smooth shading (planned)

`ShadingMode.Smooth` is Phong shading: blend the vertex *normals* across the triangle, and light each
pixel with the result. It's called `Smooth` because "Phong" also names a kind of highlight (below).

The blending doesn't need the rasterizers. Across a flat triangle, the blended normal is a linear
function of the position on it, and every pixel's position can already be rebuilt from its depth. So it's
one more screen pass, before the lights:

```
for each pixel on a smooth face:
    position = rebuilt from the pixel's depth
    normal   = G * position + c, made length 1 again
```

- **$G$ (3×3) and $c$ (3 numbers) are per face,** worked out in `addFaces` from the corners' world
  positions and normals. The rasterizers and the clipper don't change, and there's nothing to correct for
  perspective, because the blending happens in world space.
- **The lights read a normal per pixel** instead of one from `_faceBuf`, and otherwise stay as they are.
- **Shadow bias keeps using the face's own normal.** The shadow map contains the flat triangles, so the
  smooth normal would give the wrong slope. Faces turned away from the light can still get some light from
  their smooth normal, and then shadow themselves with a jagged edge. Check for that where the light fades
  out.
- **It will band** when a ramp has only a few colours: curved bands instead of facets. The classic fix is
  ordered dithering: add a 4×4 Bayer offset to the level in `resolve`, for one more table read per pixel.
  `PCF2x2` shadow edges need the same dither.
- **Open:** what it costs per frame, and what a `Smooth` material does on a mesh whose `vertexNormals`
  haven't been computed. Throwing, like a `TextureMaterial` without `uvs`, would be consistent.

### Specular highlights (planned)

The shiny spot where a surface reflects a light toward the camera (Phong reflection). A real one gets
gradually brighter than the surface, which the shade table can't do, because every ramp ends in the
surface's own colour. So C3D's are on or off: where the reflection is strong enough, the pixel is drawn in
a highlight colour, such as white. That gives a crisp, cartoon-like shine, and skips the slow `pow` that
normally shapes the falloff.

- **Each light's pass marks the pixels,** and `resolve` draws them. A blocked light makes no highlight.
- **The settings go on the material:** the highlight's colour, and how large it is. Off by default.
- **It comes after smooth shading.** On a flat face the highlight often covers all of it or none.
- **A highlight in the surface's own colour doesn't show,** like white on white.
- **`_addSpot` and `_addPoint` probably have to be split first.** They have 109 frame properties of the ~128 they
  can have (§1), and this needs a direction to the camera and a reflection on top.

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

- **`addFaces` saves each model's normals,** turned into world space and made length 1 again, so any
  scale works, mirrored models included. The faces of every model go into one array, `_faceBuf`, and
  `_firstFace` is where the current model starts. It runs before clipping, and the rasterizers write
  `_firstFace` + the source face index, so every piece of a clipped triangle keeps its face.
- **`apply` runs one pass per light,** straight from the `Light` object, except for directional lights
  without shadows. Its settings are read into locals before the loop. The order
  doesn't matter, because the passes only add.
- **Directional lights** only need the normal: brightness is its dot product with the direction
  *towards* the light (the light's local +Z axis). Without shadows that is the same for a whole face, so
  `_addFaceLevels` adds them up once per face, together with ambient.
- **Without any other lights, `level` is never filled.** `resolve` then reads each face's level directly.
  A new pass that changes `level` has to set `_perPixel`, and call `_fillLevels` if `apply` didn't.
- **Spot and point lights** rebuild the pixel's world position (see Shadows). Brightness is the dot
  product with the direction to the light, times `1 - distance / range`. A spot light also fades
  linearly between `cos(angle)` and `cos(angle · (1 − penumbra))`.
- **Tests that skip a pixel go first, cheapest first:** background, unlit, out of range, facing away,
  outside the cone.
- **Levels are stored × 16 and not clamped until `resolve`,** which also rounds them. That's why `level`
  is a `number[]`: a `Buffer` would stop at 255, a brightness of about 2.3 with 8 levels.
- **Whole numbers in these loops make V8 throw away its optimized code** (simulator-performance.md §1).
  `NUDGE` is a tiny offset that avoids them. Run `pnpm test:speed` after any change to a light's pass,
  since a slow version looks exactly the same on screen.
- **The passes repeat each other on purpose.** Sharing the code that rebuilds a position or tests a
  shadow would take a function call per pixel, ~45 ns each or up to ~0.9 ms per light. `_addSpot` and
  `_addPoint` have 109 frame properties, so there's little room before the limit (§1).
- **There's no light culling.** Every light visits every pixel. See Later for what would help.

Not built: hemisphere ambient (sky and ground levels mixed by `normal.y`, which would be one more
field on `Scene`).

### Shadows

**Built so far:** shadow maps for up to `maxShadowLights` visible lights of any type with `castShadow`.
Each one's `shadow` has `mapSize`, `bias`, `slopeBias`, `strength`, `update`, `needsUpdate` and `camera`
(`cameras` for a point light), directional ones also have `fit`, `distance` and `setBounds`, and models
have `castShadow` and `receiveShadow`. The filter is always hard. Both `ShadowFit`s and all three
`ShadowUpdate` modes work. `renderer.shadows` turns all of it off, and `renderer.drawShadowMap` shows a
light's map.

**Not yet:** `PCF2x2`. It reads four texels instead of one, and `_addSpot` and `_addPoint` are close to the
frame size limit (109 of ~128 properties, §1), so they may have to be split first.

#### Frame pipeline

When at least one light has `castShadow` set (and `renderer.shadows` is on), two things are added to a
frame:

1. **Shadow maps, before the models are drawn.** For each shadow-casting light whose map is stale,
   `ShadowPass` rasterizes the models with `castShadow` into its map, depth only: transform, clip, and
   a z-only span loop, with no materials and no shading. Casters are culled against the light's frustum,
   not the view's.
2. **A shadow test, inside the light's own pass.** Once a pixel is known to be lit, its position is
   turned into a texel and a depth on the light's map. If the map has something nearer to the light
   there, the pixel only gets `1 - strength` of the light.

Doing the test last means it only runs for pixels the light reaches. `receiveShadow = false` is a flag in
`_faceBuf` that skips it.

#### Level arithmetic

$$
L = \operatorname{clamp}\!\Big(A + \sum_i v_i\, C_i\Big)
$$

where $A$ is ambient, $C_i$ what light $i$ gives the pixel, and $v_i$ how much of that arrives: 1 if
nothing is in the way, $1 - strength$ if something is, and in between for `PCF2x2`.

- **Clamping happens once, in the resolve.** A pixel that several lights push past full brightness still
  darkens correctly when one of them is blocked.
- **Acne doesn't hide itself.** Self-shadowing artefacts appear near grazing angles, where $C_i$ is
  small, but with only 8 levels even a small change can visibly change the colour. Receiver bias
  (see Behaviour) deals with it.

#### Rebuilding the pixel position

The z-buffer holds NDC depth. `_pixelToWorld` undoes everything that happened to a vertex on its way to
the screen, with $S$ the mapping from NDC to pixels:

$$
\mathbf{p}_{world} = (P\, V)^{-1}\, S^{-1} \begin{bmatrix} x \\ y \\ z \\ 1 \end{bmatrix}
$$

followed by a divide by $w$. `_toMap` then takes a world position to the light's map: the light camera's
view-projection $P_L V_L$, then NDC to texels.

- **Spot lights** use the two matrices one after the other, because they need the world position anyway.
- **Directional lights** don't, so the two are multiplied into one matrix once per light, and each pixel
  goes straight from the screen to the map.
- **Point lights** don't use `_toMap`. They pick a side of the cube from the vector between the light and
  the pixel (see Behaviour).

The framebuffer is column-major, so the passes walk down columns, and the part of the product that only
depends on $x$ is worked out once per column.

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
  wrong size. On other frames it leaves the shadow camera alone too, because `Lighting.apply` needs
  the camera the map was drawn with.
- **Bias is per caster triangle.** The depth slope is already known at triangle setup in the shadow
  pass, so `bias + slopeBias × slope` is added there and costs nothing per texel.
- **Receiver bias covers nearly edge-on faces.** A pixel on a steep face can land in a texel filled by
  a flatter neighbour, which only got that neighbour's small caster bias. So the light's pass also allows
  for the receiving face's own slope: one texel × tan of the angle between its normal and the light, with
  tan capped at 10.
- **Spot and point lights need another receiver bias,** because a texel covers more the farther away it
  is.
  - A flat face's NDC depth is linear across a perspective map, so the same slope is right for the whole
    face at any distance. With $h$ the distance from the light to the face's plane, $\theta$ the angle
    between the face's normal and the light's axis, and $k = 2fn/(f - n)$, NDC depth changes by
    $k \sin\theta / h$ per unit of $\tan$ across the map. It is capped at the same 10 texels.
  - The constant `bias` is applied in the light's pass, scaled by $1/distance^2$, instead of in the shadow
    map. Added to NDC depth directly, it would be worth far more world depth far from the light.
  - It costs a little shadow at the edges.
- **Pixels behind a spot light** ($w \le 0$) are skipped, since they could land on a valid texel.
- **Nothing outside a spot light's map is shadowed.** The map covers the cone, up to a half-angle of 1.4,
  where a flat map already stretches a lot. Past that the light still shines, without shadows.
- **Point lights use a cube map:** six 90° cameras at the light, facing ±X, ±Y and ±Z in
  world space, with `far` at `range`. They ignore the light's rotation, so turning it redraws nothing.
  - **Every side that needs a redraw gets it in the same frame.** Spreading the sides over several frames
    was considered and dropped: if the light moved partway through, the sides would be drawn from
    different places, and shadows would break where they meet.
  - **Each side has its own snapshot for `OnChange`,** so a side whose casters didn't change keeps its
    map. A character walking past a lamp only redraws the sides that see it, before or after the move.
    Moving the light redraws all six, and so do `needsUpdate` and a new `mapSize`.
  - **The side comes from the largest component** of the light-to-pixel vector, ignoring signs. Dividing
    the other two by it gives the place on that side's map. That can land exactly on the far edge, so
    clamp it to the last texel.
  - **Maps store NDC depth, like spot maps.** `_drawDepth` interpolates linearly across a triangle, which
    is right for NDC depth but not for view depth. The sides share `near` and `far`, so one formula turns
    a pixel's depth into it: $(f + n)/(f - n) - k/a$, with $a$ the largest component and $k$ as for spot
    lights.
  - **The vector starts where the maps were drawn from,** not where the light is now. Those only differ
    with `Manual`.
  - **The receiver bias assumes $\sin\theta = 1$.** The real angle depends on the side, and one face can
    cover several. The guess is exact for a floor seen by a sideways camera, where the slope matters
    most. Straight below the light it should be 0, but there it only forgives one texel, about 3% of the
    distance at the default `mapSize`. The 10 texel cap uses the distance to the pixel, since there's no
    axis to measure along.
  - **There is no direction without shadows,** unlike a spot light's map. In return, a texel is about
    three times as wide as in a default spot light's map, because 64 of them cover 90°.
  - **A model around the light, like a lampshade or bulb, needs `castShadow = false`,** or it blocks all of
    the light.
- **`maxShadowLights` limits how many lights get shadows.** Any past it still shine, but nothing blocks
  them. Directional lights go first, and siblings added to the scene earlier before later ones, since
  they have no position to rank by. Spot and point lights get what's left, closest to the camera first.
  Each shadow light costs a map and the test in its pass, but no extra G-buffer memory.
- **Several `View` fits all redraw when the camera moves.** Give secondary lights `Fixed` bounds, so
  their maps only redraw when a caster or the light changes.
- **`renderer.drawShadowMap`** draws a light's map into an image, from white for the nearest depth in
  it to black for the farthest. Empty texels leave the image as it was, and a light with no map yet
  draws nothing. It's for checking fit and bias, and isn't meant for gameplay. For a point light, `side`
  picks one of the six maps, because all of them don't fit on the screen at the default size. They share
  one scale from white to black, so they can be compared.

#### Costs

Measured in the simulator with an older `snapshots.js bench`, which had its own scenes, in ms per frame.
*Before* is the last version that lit faces instead of pixels.

| Scene | Before | Deferred |
|---|---|---|
| `main_sun`: small scene, no shadow | 3.0 | 4.8 |
| `main_shadow`: with a cached shadow map | 5.1 | 7.1 |
| `main_4lights`: four shadowed suns | 13.0 | 18.7 |
| `cubes200_shadow`: 200 cubes, shadowed sun | 14.2 | 15.4 |
| `spot_shadow` | 6.3 | 8.1 |
| `point_shadow` | 8.0 | 9.0 |
| `cubes200_4spots`: a sun and four spot lights, no shadows | 16.9 | 34.5 |
| `cubes200_4points`: the same with point lights | 17.0 | 33.0 |

- **One light costs about 1–2 ms more than before.** Each extra shadowed directional light takes about
  4 ms where most of the screen is lit.
- **Several spot or point lights are the bad case,** at about 5 ms each when models cover most of the
  screen, before any shadow test. Four of them don't fit in a 30 fps frame (33 ms) next to 200 cubes.
- **A cached shadow map is cheap to test:** it added ~2.3 ms for a sun over most of the screen, ~0.9 ms
  for a spot light and ~1.8 ms for a point light.
- **Redrawing a map costs about one depth-only view of its casters.** With ~1300 triangles that is ~3 ms
  for a spot light and ~5 ms for all six sides of a point light. In the middle of 200 cubes, redrawing
  every side takes ~25 ms (`cubes200_redrawn`).
- **So the biggest lever is `OnChange` with a `Fixed` fit.** With 200 static cubes, `timeShadowMap` went
  from ~9–10 ms with `EveryFrame` to ~0.3 ms, which is the check for changes. A point light's check takes
  ~1.2 ms there, because every caster is tested against six frustums. Keep its `range` short, and avoid
  moving one through many casters.

Frames longer than 20 ms include a pause of ~6 ms from the simulator's scheduler, counted in whichever
stage is running at the time. That can look like a slower `timeResolve` in scenes with many lights.

#### Later

- **Only visit the pixels a spot or point light can reach.** Its light now stops exactly at `range`, so
  a screen rectangle around that sphere can't cut anything off. That should make small lights much
  cheaper, but does nothing for one that covers the screen. Tried once: about 100 lines, the right
  pixels, and no measurable gain, because the benchmark's lights cover 68–100% of the screen. It needs
  a test with small or distant lights first.
- **Work out shadowed directional lights per face too,** leaving only the shadow test per pixel. Tried
  once, and no consistent gain in the benchmark. Those without shadows already work this way.
- **Static and dynamic caster layers.** Keep a cached map of the casters that haven't moved, copy it
  each frame, and draw only the movers on top. A caster that moves is demoted to the dynamic layer;
  the static layer is rebuilt when that happens. This is the big win for "static level, a few moving
  characters" and needs no API. Copying a 128² map is ~16k reads and writes, or one `buf.write` if
  maps become `Buffer`s.
- **Cascades** for large outdoor views. At 160×120, `View` fit with a sensible `distance` is probably
  enough.

#### Open questions

- **Map format.** `number[]` of floats, `getNumber(UInt16LE)` on a `Buffer`, or two byte buffers.
  With caching, the format matters as much for the per-frame copy as for the reads in the light's pass.
  Measure.
- **Alpha-tested casters.** Leaves and fences with colour-0 holes need a textured depth loop in the
  shadow pass. Per material (`castsAlphaShadow`?), or always on for `TextureMaterial`?
- **Billboards** (§8): cast as a light-facing quad, as a blob shadow, or not at all?

### Fog

```ts
class Fog {
    near: number
    far: number
    table: ShadeTable = null  // null: fade to dark through ShadeTable.global
}
```

- **Fog turns each pixel's depth into a fog level,** in a pass between `Lighting.apply` and `resolve`.
  It needs `level` to be filled, see `_perPixel` in Lights.
  The depth is already in the G-buffer, so the rasterizers don't change. It hides the far plane.
- **Without a table of its own, fog just lowers the light level**, so distant things fade to black
  through the same ramps as lighting. This needs no extra setup and suits dark scenes.
- **For coloured fog, give it its own `ShadeTable`** whose ramps start at the fog colour. For example,
  for white fog, `setRamp(2, [1, 3, 2])` makes red fade through pink to white. Level 0 means fully
  fogged.
- **With its own table, `resolve` does two lookups per pixel:** the light's table, then the fog's.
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
  intensity. The renderer isn't affected, because `Lighting.addFaces` makes every normal length 1 again.
  Any other caller has to do the same, or the fast path could return R.
- **`Mat4.extractNormalMat` leaves `out` untouched when a scale axis is 0.** Set `out` to something
  sensible first, as `Lighting.addFaces` does with `identity()`.
- **Two-sided faces are lit from their front normal only.** With `CullMode.None` or `Front`, a face
  seen from behind gets the front's brightness. The fix is for the rasterizer to also record which side is
  visible, from the sign of `area2` (allowing for mirrored models), and for the lights to flip the normal.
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
4. **Done.** Directional shadows: the depth-only shadow pass, the G-buffer, the resolve pass, `Hard`
   filter, `View` and `Fixed` fit, `ShadowUpdate`, `renderer.shadows` and `drawShadowMap`.
5. **Done.** UVs in the vertex stride and the textured rasterizer path (§6).
6. **Done.** `Mesh.plane`, `sphere`, `cylinder` and `cone`.
7. **Done.** Several shadow lights at once, with one map per light, and `maxShadowLights` (§7).
8. **Done.** `SpotLight` and its shadow, which needs a single perspective map.
9. **Done.** `PointLight` and its cube-map shadow.
10. **Done.** Fully deferred lighting: every light is worked out per pixel, after everything is drawn (§7).
11. Smooth shading, with a normal per pixel (§7).
12. Specular highlights (§7).
13. `PCF2x2`, and the ordered dithering that smooths its edges and smooth shading's bands.
14. Fog.
15. `Engine.start`, `Billboard`, `raycast`, `Mesh.fromHeightmap` and `Model.fromOBJ`.
16. Blocks façade.

Deferred lighting came before the rest because it changes what they build on. Smooth shading, highlights,
softer shadows and fog are now each a change to the screen passes. Highlights come after smooth shading
because they look best on it. Apart from that, the order is flexible. Making spot and point lights cheaper
(§7, Shadows, Later) can go anywhere in it too.

---

## 12. Benchmarking

- **`pnpm test:visual` and `pnpm test:speed` compare the working tree with `master`**, or with the commit
  given with `--ref`: pixel by pixel over fixed scenes, and by frame time. Both run
  `tools/snapshots/snapshots.js`, which builds the older version itself, so there are no stored baselines.
  Its separate steps (`capture`, `capture-diff`, `bench`, `bench-diff`) are for anything else, like comparing
  three benchmarks. The scenes are in `test_C3D_scenes.ts` and the benchmark is `test_C3D_benchmark.ts`.
- **Add a scene for anything new that draws,** between `// #if ClassName` and `// #endif` if it needs a class
  or enum that older commits don't have. `test:visual` lists those as new instead of failing. A pure
  refactor or a caching change should differ by 0 pixels.
- **Frame times are noisy.** Comparing the same engine code twice in a cloud container gave -5% and +14% in
  score, so only trust a change that shows up in several runs.
  Only one test runs at a time on a computer, because two would slow each other down.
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
