// C3D benchmark. test.ts starts it when the project is opened or served: a warm-up, a
// few rounds over every test, then a results screen. It takes a minute or two.
// "snapshots.js bench" runs it on any commit, see tools/snapshots/snapshots.js.
//
// Tests come in three groups:
//   stage  one part of the pipeline each, with the rest kept as cheap as possible
//   combo  parts that affect each other, together
//   game   small game scenes, each at low, medium, high and ultra graphics
//
// Score = 10 x average frames per second, without a frame rate limit. Averages are
// geometric, so making any test 10% faster is worth the same, and the games count as
// much as the other two groups together. Only compare scores from the same version
// of this file.
//
// Everything is also logged to the console. Lines starting with C3D_BENCH_JSON hold
// one JSON object each, with a "type" of start, progress, result, summary or error.
// Times in them are in ms. The very last line is C3D_BENCH_DONE, unless the simulator
// itself crashes, which it logs as "sim error".
//
// snapshots.js sets ROUNDS to 1 and loads the page again for more, so it can take turns
// between two versions of the engine.
//
// snapshots.js leaves out lines between "#if Name" and "#endif" comments for versions of
// the engine without a class or enum of that name. They can't be nested. Without the
// games there is no score, only the results of each test.
//
// For steady numbers keep the tab visible, since browsers slow down hidden ones. The
// simulator also pauses for about 5 ms after every 20 ms of work, so times over 20 ms
// include that, like they would in a game.
namespace C3DBench {
  const VERSION = 2; // change this whenever scores stop being comparable

  const WARMUP_FRAMES = 20; // per test, once for all of them before the first round
  const ROUNDS = 3;
  const SETTLE_FRAMES = 10; // per test and round, not measured
  const MEASURED_FRAMES = 40; // per test and round
  // very slow devices stop a test early, but never before MIN_FRAMES
  const MAX_ROUND_MS = 4000;
  const MIN_FRAMES = 10;
  // animations go by frame number, so every run and device draws the same frames
  const SECONDS_PER_FRAME = 1 / 30;
  const SMOOTH_FPS = 30;

  enum Group {
    Stage,
    Combo,
    Game,
  }
  const GROUP_NAMES = ["stage", "combo", "game"];

  enum Quality {
    Low,
    Medium,
    High,
    Ultra,
  }
  const QUALITY_NAMES = ["low", "medium", "high", "ultra"];

  // the times from RendererStats, in the order they happen. setup is whatever isn't
  // in another one: world matrices, clearing and copying to the screen
  const PART_NAMES = [
    "setup",
    "collect",
    "shadowMap",
    "cull",
    "mvp",
    "normals",
    "vertex",
    "clip",
    "project",
    "raster",
    "resolve",
  ];

  // what a test draws
  class World {
    public readonly scene: C3D.Scene;
    public readonly camera: C3D.PerspectiveCamera;
    // moves things, gets the time in seconds. counts towards the frame time
    public update: (t: number) => void;

    public constructor() {
      this.scene = new C3D.Scene();
      this.camera = new C3D.PerspectiveCamera(70, 0.1, 100);
      this.scene.addChild(this.camera);
      this.update = null;
    }

    public add(
      mesh: C3D.Mesh,
      material: C3D.Material,
      x: number = 0,
      y: number = 0,
      z: number = 0,
    ): C3D.Model {
      const model = new C3D.Model(mesh, material);
      model.position.set(x, y, z);
      this.scene.addChild(model);
      return model;
    }

    public look(
      x: number,
      y: number,
      z: number,
      atX: number,
      atY: number,
      atZ: number,
    ) {
      this.camera.position.set(x, y, z);
      this.camera.lookAt(new C3D.Vec3(atX, atY, atZ));
    }
  }

  class Test {
    public readonly name: string;
    public readonly group: Group;
    public readonly quality: Quality; // only for games
    public readonly build: (w: World, q: Quality) => void;

    public rounds: number[][] = []; // frame times in micros, a list per round
    public updateMicros: number = 0;
    public parts: number[] = []; // micros, summed over all measured frames
    public frames: number = 0;
    public models: number = 0;
    public modelsDrawn: number = 0;
    public trianglesIn: number = 0;
    public trianglesDrawn: number = 0;
    public trianglesClipped: number = 0;
    public pixelsTested: number = 0;
    public pixelsWritten: number = 0;
    public capped: boolean = false;

    // filled in by finish
    public ms: number = 0;
    public mean: number = 0;
    public p95: number = 0;
    public max: number = 0;

    public constructor(
      name: string,
      group: Group,
      build: (w: World, q: Quality) => void,
      quality: Quality = Quality.Low,
    ) {
      this.name = name;
      this.group = group;
      this.build = build;
      this.quality = quality;
      for (let i = 0; i < PART_NAMES.length; i++) this.parts.push(0);
    }

    public addFrame(update: number, s: C3D.RendererStats) {
      this.frames++;
      this.updateMicros += update;
      const parts = this.parts;
      const others =
        s.timeModelCollect +
        s.timeShadowMap +
        s.timeModelSetupAndMats +
        s.timeModelMVPs +
        s.timeModelShadeFaces +
        s.timeModelVertexTrans +
        s.timeModelTriangleClip +
        s.timeModelProjection +
        s.timeModelRasterize +
        s.timeResolve;
      parts[0] += s.timeElapsed - others;
      parts[1] += s.timeModelCollect;
      parts[2] += s.timeShadowMap;
      parts[3] += s.timeModelSetupAndMats;
      parts[4] += s.timeModelMVPs;
      parts[5] += s.timeModelShadeFaces;
      parts[6] += s.timeModelVertexTrans;
      parts[7] += s.timeModelTriangleClip;
      parts[8] += s.timeModelProjection;
      parts[9] += s.timeModelRasterize;
      parts[10] += s.timeResolve;
      this.models += s.modelsVisible;
      this.modelsDrawn += s.modelsRendered;
      this.trianglesIn += s.trianglesInput;
      this.trianglesDrawn += s.trianglesRasterized;
      this.trianglesClipped += s.trianglesClipped;
      this.pixelsTested += s.pixelsTested;
      this.pixelsWritten += s.pixelsWritten;
    }

    public finish() {
      // every round draws the same frames, so the median of each frame over the
      // rounds leaves out garbage collection and other one-off hitches, but keeps
      // frames that are really slower
      let count = this.rounds[0].length;
      const all: number[] = [];
      for (const round of this.rounds) {
        if (round.length < count) count = round.length;
        for (const time of round) all.push(time);
      }
      let sum = 0;
      for (let i = 0; i < count; i++) {
        const same: number[] = [];
        for (const round of this.rounds) same.push(round[i]);
        same.sort((a, b) => a - b);
        sum += same[same.length >> 1];
      }
      this.ms = sum / count / 1000;

      all.sort((a, b) => a - b);
      sum = 0;
      for (const time of all) sum += time;
      this.mean = sum / all.length / 1000;
      this.p95 = all[Math.floor(all.length * 0.95)] / 1000;
      this.max = all[all.length - 1] / 1000;
    }

    public fps(): number {
      return 1000 / this.ms;
    }

    // mean per frame of a sum over all measured frames
    public perFrame(sum: number): number {
      return sum / this.frames;
    }
  }

  // ---- textures

  const GRASS = img`
    7 7 7 7 7 7 7 7
    7 6 7 7 7 7 7 7
    7 7 7 7 7 6 7 7
    7 7 7 7 7 7 7 7
    7 7 6 7 7 7 7 7
    7 7 7 7 7 7 7 6
    7 7 7 7 7 7 7 7
    6 7 7 7 6 7 7 7
  `;
  const ROAD = img`
    1 b b b b b b 1
    1 b b b b b b 1
    2 b b b b b b 2
    2 b b c b b b 2
    1 b b b b b b 1
    1 b b b b c b 1
    2 b b b b b b 2
    2 b b b b b b 2
  `;
  const BRICK = img`
    d d d d d d d d
    e e e d e e e e
    e e e d e e e e
    d d d d d d d d
    e e e e e e e d
    e e e e e e e d
    d d d d d d d d
    e e e d e e e e
  `;
  const STONE = img`
    b b b c b b b c
    b b b c b b b c
    b b b c b b b c
    c c c c c c c c
    b c b b b c b b
    b c b b b c b b
    b c b b b c b b
    c c c c c c c c
  `;
  const CRATE = img`
    e e e e e e e e
    e d d d d d e e
    e d d d d e d e
    e d d d e d d e
    e d d e d d d e
    e d e d d d d e
    e e d d d d d e
    e e e e e e e e
  `;
  // colour 0 is see-through
  const FENCE = img`
    5 5 5 5 5 5 5 5
    5 . . . . . . 4
    5 . . . . . . 4
    5 . . . . . . 4
    5 . . . . . . 4
    5 . . . . . . 4
    5 . . . . . . 4
    5 4 4 4 4 4 4 4
  `;
  const HULL = img`
    1 1 1 b 1 1 1 1
    1 d d b d d d 1
    1 d d b d 2 2 1
    b b b b b b b b
    1 d d d d b d 1
    1 8 8 d d b d 1
    1 8 8 d d b d 1
    1 1 1 1 1 b 1 1
  `;
  const ROCK = img`
    e e e c e e e e
    e d e e e e c e
    e e e e d e e e
    c e e e e e e c
    e e d e e c e e
    e e e e e e e e
    e c e e d e e e
    e e e e e e d e
  `;

  // ---- helpers for building worlds

  // the same numbers on every run
  let seed = 1;
  function random(min: number, max: number): number {
    seed = (seed * 16807) % 2147483647;
    return min + (seed / 2147483647) * (max - min);
  }

  function color(c: number): C3D.Material {
    return new C3D.SingleColorMaterial(c);
  }

  function texture(i: Image): C3D.Material {
    return new C3D.TextureMaterial(i);
  }

  function unlit(material: C3D.Material): C3D.Material {
    material.shading = C3D.ShadingMode.Unlit;
    return material;
  }

  function twoSided(material: C3D.Material): C3D.Material {
    material.cull = C3D.CullMode.None;
    return material;
  }

  // shows the texture this many times instead of once
  function repeat(mesh: C3D.Mesh, u: number, v: number): C3D.Mesh {
    for (let i = 0; i < mesh.uvs.length; i += 2) {
      mesh.uvs[i] *= u;
      mesh.uvs[i + 1] *= v;
    }
    return mesh;
  }

  function addSun(w: World, intensity: number): C3D.DirectionalLight {
    const sun = new C3D.DirectionalLight();
    sun.position.set(-5, 9, 4);
    sun.lookAt(new C3D.Vec3(0, 0, 0));
    sun.intensity = intensity;
    w.scene.addChild(sun);
    return sun;
  }

  // #if SpotLight
  function addSpot(
    w: World,
    x: number,
    y: number,
    z: number,
    intensity: number,
  ): C3D.SpotLight {
    const spot = new C3D.SpotLight();
    spot.position.set(x, y, z);
    spot.lookAt(new C3D.Vec3(0, 0, 0));
    spot.range = 25;
    spot.intensity = intensity;
    w.scene.addChild(spot);
    return spot;
  }
  // #endif

  // #if PointLight
  function addPoint(
    w: World,
    x: number,
    y: number,
    z: number,
    intensity: number,
  ): C3D.PointLight {
    const point = new C3D.PointLight();
    point.position.set(x, y, z);
    point.intensity = intensity;
    w.scene.addChild(point);
    return point;
  }
  // #endif

  // boxes spread over a w x h x d space around the origin
  function addBoxes(
    w: World,
    count: number,
    size: number,
    width: number,
    height: number,
    depth: number,
  ): C3D.Model[] {
    const mesh = C3D.Mesh.box(size, size, size);
    const material = new C3D.FaceColorMaterial([
      2, 2, 3, 3, 4, 4, 5, 5, 9, 9, 7, 7,
    ]);
    const boxes: C3D.Model[] = [];
    for (let i = 0; i < count; i++) {
      const box = w.add(
        mesh,
        material,
        random(-width / 2, width / 2),
        random(-height / 2, height / 2),
        random(-depth / 2, depth / 2),
      );
      box.rotation.setFromEuler(random(0, 6), random(0, 6), 0);
      boxes.push(box);
    }
    return boxes;
  }

  function spin(models: C3D.Model[], t: number) {
    for (let i = 0; i < models.length; i++) {
      models[i].rotation.setFromEuler(t + i, t * 0.7 + i, 0);
    }
  }

  // a floor that fills most of the screen with a few things on it
  function addLitRoom(w: World, material: C3D.Material): C3D.Model[] {
    const floor = repeat(C3D.Mesh.plane(24, 24), 8, 8);
    w.add(floor, material).castShadow = false;
    const wall = w.add(floor, material, 0, 0, -6);
    wall.rotation.setFromEuler(Math.PI / 2, 0, 0);
    wall.castShadow = false;
    const things = [
      w.add(C3D.Mesh.box(1.5, 1.5, 1.5), color(4), -2.5, 1, 0),
      w.add(C3D.Mesh.sphere(1, 12, 8), color(3), 0, 1.2, -1),
      w.add(C3D.Mesh.cylinder(0.7, 2, 10), color(9), 2.5, 1.2, 0),
      w.add(C3D.Mesh.cone(0.8, 1.6, 10), color(5), 0.5, 0.9, 2),
    ];
    w.look(0, 4, 7, 0, 0.5, 0);
    return things;
  }

  // the view keeps moving a little, so no two frames in a row have the same numbers
  function sway(w: World, t: number) {
    w.camera.position.x = Math.sin(t * 2) * 0.5;
  }

  // ---- stage tests

  // the fixed cost of a frame
  function buildEmpty(w: World) {
    w.scene.background = 8;
  }

  // a binary tree of joints. not a closure inside buildSceneGraph, since one that
  // calls itself crashes the simulator
  function addJoints(
    parent: C3D.Object3D,
    depth: number,
    joints: C3D.Object3D[],
  ) {
    const joint = new C3D.Object3D();
    joint.position.set(1, 0, 0);
    parent.addChild(joint);
    joints.push(joint);
    if (depth == 0) return;
    addJoints(joint, depth - 1, joints);
    addJoints(joint, depth - 1, joints);
  }

  // 511 moving nodes and nothing to draw
  function buildSceneGraph(w: World) {
    const joints: C3D.Object3D[] = [];
    addJoints(w.scene, 8, joints);
    w.update = (t) => {
      for (let i = 0; i < joints.length; i++) joints[i].position.y = t + i;
    };
  }

  // everything is behind the camera
  function buildCulling(w: World) {
    addBoxes(w, 800, 0.5, 20, 20, 20);
    w.look(0, 0, -15, 0, 0, -30);
    w.update = (t) => sway(w, t);
  }

  // many models with almost nothing in them
  function buildDrawCalls(w: World) {
    const mesh = new C3D.Mesh([-1, -1, 0, 1, -1, 0, 0, 1, 0], [0, 1, 2]);
    const material = unlit(color(5));
    for (let i = 0; i < 400; i++) {
      w.add(mesh, material, (i % 25) - 12, Math.idiv(i, 25) - 8, 0).scale.set(
        0.15,
        0.15,
        0.15,
      );
    }
    w.look(0, 0, 14, 0, 0, 0);
    w.update = (t) => sway(w, t);
  }

  // few models with many small triangles
  function buildGeometry(w: World) {
    const mesh = C3D.Mesh.sphere(1, 40, 25); // 1920 triangles
    const balls: C3D.Model[] = [];
    for (let i = 0; i < 4; i++) {
      balls.push(w.add(mesh, unlit(color(i + 2)), i * 2.4 - 3.6, 0, 0));
    }
    w.look(0, 0, 30, 0, 0, 0); // far away, so they cover few pixels
    w.update = (t) => spin(balls, t);
  }

  // small triangles along all four edges of the view, so most of them get clipped but
  // cover few pixels
  function buildClipping(w: World) {
    const positions: number[] = [];
    const indices: number[] = [];
    const halfHeight = Math.tan(w.camera.fovY / 2); // at a distance of 1
    const halfWidth = (halfHeight * screen.width) / screen.height;
    for (let i = 0; i < 1500; i++) {
      const distance = random(4, 20);
      const along = random(-1, 1);
      const side = i & 1 ? 1 : -1;
      const x = (i & 2 ? along : side) * halfWidth * distance;
      const y = (i & 2 ? side : along) * halfHeight * distance;
      const size = distance * 0.04;
      positions.push(x - size);
      positions.push(y - size);
      positions.push(-distance);
      positions.push(x + size);
      positions.push(y - size * 0.9);
      positions.push(-distance);
      positions.push(x + size * 0.1);
      positions.push(y + size);
      positions.push(-distance);
      for (let j = 0; j < 3; j++) indices.push(i * 3 + j);
    }
    const mesh = new C3D.Mesh(positions, indices);
    w.add(mesh, twoSided(unlit(color(6))));
    w.update = (t) => {
      w.camera.position.x = Math.sin(t * 2) * 0.05;
    };
  }

  // full screen quads behind each other. models are drawn last added first
  function addLayers(
    w: World,
    nearestFirst: boolean,
    materials: C3D.Material[],
  ) {
    const mesh = C3D.Mesh.plane(40, 40);
    for (let i = 0; i < mesh.uvs.length; i++) mesh.uvs[i] *= 24;
    const count = 10;
    for (let i = 0; i < count; i++) {
      const z = nearestFirst ? i - count : -1 - i;
      const layer = w.add(mesh, materials[i % materials.length], 0, 0, z - 2);
      layer.rotation.setFromEuler(Math.PI / 2, 0, 0);
    }
    w.update = (t) => sway(w, t);
  }

  function buildFillFlat(w: World) {
    addLayers(w, false, [unlit(color(2)), unlit(color(4)), unlit(color(5))]);
  }

  function buildFillHidden(w: World) {
    addLayers(w, true, [unlit(color(2)), unlit(color(4)), unlit(color(5))]);
  }

  function buildFillTexture(w: World) {
    addLayers(w, false, [unlit(texture(BRICK)), unlit(texture(STONE))]);
  }

  function buildSuns(w: World) {
    addLitRoom(w, color(1));
    for (let i = 0; i < 4; i++) addSun(w, 0.2).position.x = i * 3 - 5;
    w.update = (t) => sway(w, t);
  }

  // #if SpotLight
  function buildSpots(w: World) {
    addLitRoom(w, color(1));
    for (let i = 0; i < 4; i++) addSpot(w, i * 4 - 6, 7, 4, 0.5);
    w.update = (t) => sway(w, t);
  }
  // #endif

  // #if PointLight
  function buildPoints(w: World) {
    addLitRoom(w, color(1));
    for (let i = 0; i < 4; i++) addPoint(w, i * 3 - 4.5, 3, 2, 0.4);
    w.update = (t) => sway(w, t);
  }
  // #endif

  // #if PointLight
  // lights that only reach a small part of the screen each
  function buildSmallLights(w: World) {
    addLitRoom(w, color(1));
    for (let i = 0; i < 8; i++) {
      const x = (i % 4) * 3 - 4.5;
      const z = i < 4 ? -2 : 2;
      if (i % 2) addPoint(w, x, 1, z, 0.9).range = 2.5;
      else {
        const spot = addSpot(w, x, 2, z, 0.9);
        spot.lookAt(new C3D.Vec3(x, 0, z));
        spot.range = 3;
      }
    }
    w.update = (t) => sway(w, t);
  }

  // lights that don't reach anything on the screen: half are behind the camera or to
  // the side, half are in front of it but too far from everything
  function buildFarLights(w: World) {
    addLitRoom(w, color(1));
    for (let i = 0; i < 8; i++) {
      const side = i < 4 ? -1 : 1;
      const x = i % 2 ? side * 18 : side * 3;
      const y = i % 4 < 2 ? 3 : 7;
      const z = i % 4 < 2 ? 14 : -14;
      if (i % 2) addPoint(w, x, y, z, 0.9).range = 4;
      else {
        const spot = addSpot(w, x, y, z, 0.9);
        spot.lookAt(new C3D.Vec3(x, 0, z));
        spot.range = 4;
      }
    }
    w.update = (t) => sway(w, t);
  }
  // #endif

  // #if ShadowUpdate
  // redraws one flat map with a lot in it. the camera looks at very little of it
  function buildShadowMap(w: World) {
    addBoxes(w, 150, 0.8, 14, 14, 14);
    const sun = addSun(w, 0.6);
    sun.castShadow = true;
    sun.shadow.setBounds(new C3D.Vec3(0, 0, 0), 11);
    sun.shadow.mapSize = 256;
    sun.shadow.update = C3D.ShadowUpdate.EveryFrame;
    w.look(0, 0, 50, 0, 0, 0);
    w.update = (t) => sway(w, t);
  }
  // #endif

  // #if PointLightShadow
  // redraws all six sides of a point light's map
  function buildShadowCube(w: World) {
    addBoxes(w, 150, 0.8, 14, 14, 14);
    const point = addPoint(w, 0, 0, 0, 0.8);
    point.castShadow = true;
    point.shadow.mapSize = 128;
    point.shadow.update = C3D.ShadowUpdate.EveryFrame;
    w.look(0, 0, 50, 0, 0, 0);
    w.update = (t) => sway(w, t);
  }

  // nothing that casts a shadow moves, so the maps are only looked up, never redrawn
  function buildShadowLookup(w: World) {
    addLitRoom(w, color(1));
    const sun = addSun(w, 0.25);
    sun.castShadow = true;
    sun.shadow.setBounds(new C3D.Vec3(0, 0, 0), 9);
    addSpot(w, 5, 7, 4, 0.5).castShadow = true;
    addPoint(w, -3, 3, 3, 0.4).castShadow = true;
    addPoint(w, 3, 3, 3, 0.4).castShadow = true;
    w.update = (t) => sway(w, t);
  }
  // #endif

  // ---- combo tests

  // a tunnel of small textured tiles around the camera
  function buildTextureClipping(w: World) {
    const mesh = repeat(C3D.Mesh.plane(4, 40, 6, 30), 6, 60);
    const material = unlit(texture(BRICK));
    for (let i = 0; i < 4; i++) {
      const side = w.add(mesh, material);
      const a = (i * Math.PI) / 2;
      side.position.set(Math.sin(a) * 2, -Math.cos(a) * 2, 0);
      side.rotation.setFromEuler(0, 0, a);
    }
    w.update = (t) => {
      w.camera.position.z = 10 - t * 3;
      w.camera.rotation.setFromEuler(0, Math.sin(t * 2) * 0.5, t * 0.3);
    };
  }

  // fences in front of each other, so most pixels are looked up and then skipped
  function buildTransparency(w: World) {
    addLayers(w, false, [twoSided(unlit(texture(FENCE)))]);
    w.scene.background = 9;
  }

  // #if PointLight
  function buildTextureLighting(w: World) {
    addLitRoom(w, texture(STONE));
    addSun(w, 0.3);
    addSpot(w, 5, 7, 4, 0.6);
    addPoint(w, -3, 3, 3, 0.5);
    w.update = (t) => sway(w, t);
  }
  // #endif

  function buildModelsLighting(w: World) {
    const boxes = addBoxes(w, 250, 0.9, 14, 10, 10);
    addSun(w, 0.7);
    w.look(0, 0, 13, 0, 0, 0);
    w.update = (t) => spin(boxes, t);
  }

  function buildModelsShadows(w: World) {
    const boxes = addBoxes(w, 150, 0.9, 14, 10, 10);
    const sun = addSun(w, 0.7);
    sun.castShadow = true;
    sun.shadow.setBounds(new C3D.Vec3(0, 0, 0), 10);
    w.look(0, 0, 13, 0, 0, 0);
    w.update = (t) => spin(boxes, t);
  }

  // #if PointLightShadow
  function buildMovingLights(w: World) {
    addLitRoom(w, color(1));
    const spot = addSpot(w, 5, 7, 4, 0.5);
    const a = addPoint(w, -3, 3, 3, 0.5);
    const b = addPoint(w, 3, 3, 3, 0.5);
    spot.castShadow = true;
    a.castShadow = true;
    b.castShadow = true;
    w.update = (t) => {
      spot.position.x = 5 * Math.cos(t);
      a.position.set(-3 + Math.sin(t * 2), 3, 3 * Math.cos(t));
      b.position.set(3 + Math.cos(t * 2), 3, 3 * Math.sin(t));
    };
  }

  function buildEverything(w: World) {
    const things = addLitRoom(w, texture(STONE));
    const crate = C3D.Mesh.box(0.6, 0.6, 0.6);
    const material = texture(CRATE);
    for (let i = 0; i < 80; i++) {
      things.push(
        w.add(crate, material, random(-7, 7), random(0.5, 5), random(-5, 4)),
      );
    }
    const sun = addSun(w, 0.3);
    const spot = addSpot(w, 5, 7, 4, 0.5);
    const point = addPoint(w, -3, 3, 3, 0.5);
    sun.castShadow = true;
    sun.shadow.setBounds(new C3D.Vec3(0, 1, 0), 9);
    spot.castShadow = true;
    point.castShadow = true;
    w.scene.background = 9;
    w.update = (t) => {
      sway(w, t);
      spin(things, t);
      point.position.x = -3 + Math.sin(t * 2);
    };
  }

  // ---- games. every quality adds to the one before it:
  //   low     plain colours, no lights, few and simple models
  //   medium  textures, one main light, a background image, more models
  //   high    shadows, extra lights, more detailed models
  //   ultra   bigger shadow maps, more lights with shadows, the most models

  // picks the value for a quality
  function pick(
    q: Quality,
    low: number,
    medium: number,
    high: number,
    ultra: number,
  ): number {
    return [low, medium, high, ultra][q];
  }

  // a plain unlit colour on low, a texture after that
  function surface(q: Quality, c: number, i: Image): C3D.Material {
    return q == Quality.Low ? unlit(color(c)) : texture(i);
  }

  function paint(q: Quality, c: number): C3D.Material {
    return q == Quality.Low ? unlit(color(c)) : color(c);
  }

  function makeSky(): Image {
    const sky = image.create(screen.width, screen.height);
    sky.fill(9);
    for (let i = 0; i < 12; i++) {
      const x = random(0, sky.width) | 0;
      const y = random(5, sky.height / 2) | 0;
      sky.fillRect(x, y, 20, 3, 1);
      sky.fillRect(x + 4, y - 2, 11, 2, 1);
    }
    return sky;
  }

  // a flat ring around the Y axis, with the texture's u across and v along it
  function makeTrack(radius: number, width: number, segs: number): C3D.Mesh {
    const positions: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * 2 * Math.PI;
      for (let side = 0; side < 2; side++) {
        const r = radius + (side - 0.5) * width;
        positions.push(r * Math.sin(a));
        positions.push(0);
        positions.push(r * Math.cos(a));
        uvs.push(side);
        uvs.push((i / segs) * 48);
      }
      if (i == segs) break;
      const v = i * 2;
      indices.push(v);
      indices.push(v + 1);
      indices.push(v + 3);
      indices.push(v);
      indices.push(v + 3);
      indices.push(v + 2);
    }
    return new C3D.Mesh(positions, indices, uvs);
  }

  // karts going around a round track, seen from behind the player's
  function buildRacing(w: World, q: Quality) {
    const RADIUS = 30;
    const scene = w.scene;
    scene.background = 9;
    if (q >= Quality.Medium) scene.backgroundImage = makeSky();
    scene.ambient = 0.35;

    const ground = repeat(C3D.Mesh.plane(140, 140, 4, 4), 35, 35);
    w.add(ground, surface(q, 7, GRASS)).castShadow = false;
    const track = makeTrack(RADIUS, 9, pick(q, 24, 36, 48, 64));
    w.add(track, surface(q, 11, ROAD), 0, 0.05, 0).castShadow = false;

    const segs = pick(q, 4, 6, 8, 12);
    const trunk = C3D.Mesh.cylinder(0.3, 1.5, segs);
    const leaves = C3D.Mesh.cone(1.5, 3.5, segs);
    const trunkMaterial = paint(q, 14);
    const leavesMaterial = paint(q, 6);
    const trees = pick(q, 24, 48, 80, 130);
    for (let i = 0; i < trees; i++) {
      const a = (i / trees) * 2 * Math.PI;
      const r = RADIUS + (i % 2 == 0 ? random(7, 16) : random(-16, -7));
      const x = r * Math.sin(a);
      const z = r * Math.cos(a);
      w.add(trunk, trunkMaterial, x, 0.75, z);
      w.add(leaves, leavesMaterial, x, 3, z);
    }

    const bodyMesh = C3D.Mesh.box(1.4, 0.5, 2.4);
    const seatMesh = C3D.Mesh.box(0.8, 0.6, 0.8);
    const wheelMesh = C3D.Mesh.cylinder(0.35, 0.3, segs);
    const wheelMaterial = paint(q, 15);
    const karts: C3D.Model[] = [];
    const wheels: C3D.Model[] = [];
    const kartCount = pick(q, 3, 5, 7, 10);
    for (let i = 0; i < kartCount; i++) {
      const kart = w.add(bodyMesh, paint(q, [2, 8, 5, 10, 4][i % 5]));
      const seat = new C3D.Model(seatMesh, paint(q, 1));
      seat.position.set(0, 0.5, 0.3);
      kart.addChild(seat);
      for (let j = 0; j < 4; j++) {
        const wheel = new C3D.Model(wheelMesh, wheelMaterial);
        wheel.position.set(j & 1 ? 0.8 : -0.8, -0.1, j & 2 ? 0.8 : -0.8);
        kart.addChild(wheel);
        wheels.push(wheel);
      }
      karts.push(kart);
    }

    if (q >= Quality.Medium) {
      const sun = addSun(w, 0.6);
      if (q >= Quality.High) {
        sun.castShadow = true;
        sun.shadow.mapSize = pick(q, 0, 0, 128, 256);
        sun.shadow.distance = 25;
      }
    }
    const headlights = pick(q, 0, 0, 1, 2);
    for (let i = 0; i < headlights; i++) {
      const light = new C3D.SpotLight();
      light.position.set(0, 0.6, -1.3);
      light.rotation.setFromEuler(-0.15, 0, 0);
      light.range = 18;
      light.intensity = 0.5;
      light.castShadow = q == Quality.Ultra;
      karts[i].addChild(light);
    }

    w.update = (t) => {
      for (let i = 0; i < karts.length; i++) {
        // the player's kart is the last one of the pack
        const a = t * 0.35 + i * 0.12;
        const r = RADIUS + ((i * 2) % 5) - 2;
        karts[i].position.set(r * Math.sin(a), 0.5, r * Math.cos(a));
        karts[i].rotation.setFromEuler(0, a - Math.PI / 2, 0);
      }
      for (const wheel of wheels) {
        wheel.rotation.setFromEuler(t * 12, 0, Math.PI / 2);
      }
      const back = t * 0.35 - 0.17;
      const r = RADIUS - 2;
      w.look(
        r * Math.sin(back),
        2.6,
        r * Math.cos(back),
        r * Math.sin(back + 0.3),
        0.8,
        r * Math.cos(back + 0.3),
      );
    };
  }

  // walking through a dungeon with torches and monsters
  function buildDungeon(w: World, q: Quality) {
    const map = [
      "############",
      "#....#.....#",
      "#.o..#..o..#",
      "#..........#",
      "#....#.....#",
      "##.######.##",
      "#....#.....#",
      "#.o..#..o..#",
      "#..........#",
      "#....#.....#",
      "#....#.....#",
      "############",
    ];
    const CELL = 2.5;
    const scene = w.scene;
    scene.ambient = 0.35;

    const size = map.length * CELL;
    // whole tiles rather than one big plane, like a level editor would make
    const tiles = map.length;
    const flat = repeat(C3D.Mesh.plane(size, size, tiles, tiles), 24, 24);
    const middle = size / 2 - CELL / 2;
    w.add(flat, surface(q, 11, STONE), middle, 0, middle).castShadow = false;
    const ceiling = w.add(flat, surface(q, 12, STONE), middle, CELL, middle);
    ceiling.rotation.setFromEuler(Math.PI, 0, 0);
    ceiling.castShadow = false;

    const wallMesh = C3D.Mesh.box(CELL, CELL, CELL);
    // low has no lights, so it shades the walls by hand
    const wallMaterial =
      q == Quality.Low
        ? unlit(
            new C3D.FaceColorMaterial([
              14, 14, 14, 14, 13, 13, 13, 13, 13, 13, 13, 13,
            ]),
          )
        : texture(BRICK);
    const pillarMesh = C3D.Mesh.cylinder(0.4, CELL, pick(q, 5, 6, 10, 16));
    for (let row = 0; row < map.length; row++) {
      for (let col = 0; col < map[row].length; col++) {
        const c = map[row].charAt(col);
        if (c == "#") {
          w.add(wallMesh, wallMaterial, col * CELL, CELL / 2, row * CELL);
        } else if (c == "o") {
          const material = surface(q, 13, STONE);
          w.add(pillarMesh, material, col * CELL, CELL / 2, row * CELL);
        }
      }
    }

    // barrels and crates against the walls
    const crateMesh = C3D.Mesh.box(0.7, 0.7, 0.7);
    const crateMaterial = surface(q, 14, CRATE);
    const crates = pick(q, 6, 12, 20, 36);
    for (let i = 0; i < crates; i++) {
      const x = i % 3 == 0 ? 3.9 : random(3, 10);
      const crate = w.add(crateMesh, crateMaterial, x, 0.35, random(16, 25));
      crate.rotation.setFromEuler(0, random(0, 6), 0);
    }

    const segs = pick(q, 6, 8, 10, 14);
    const headMesh = C3D.Mesh.sphere(0.45, segs, pick(q, 4, 5, 7, 10));
    const bodyMesh = C3D.Mesh.cone(0.5, 1.2, segs);
    const eyeMesh = C3D.Mesh.box(0.12, 0.12, 0.1);
    const monsters: C3D.Object3D[] = [];
    const monsterCount = pick(q, 3, 5, 8, 12);
    for (let i = 0; i < monsterCount; i++) {
      const monster = new C3D.Object3D();
      const body = new C3D.Model(bodyMesh, paint(q, 10));
      body.position.set(0, 0.6, 0);
      const head = new C3D.Model(headMesh, paint(q, 7));
      head.position.set(0, 1.3, 0);
      monster.addChild(body);
      monster.addChild(head);
      for (let j = 0; j < 2; j++) {
        const eye = new C3D.Model(eyeMesh, unlit(color(2)));
        eye.position.set(j * 0.3 - 0.15, 1.35, 0.42);
        eye.castShadow = false;
        monster.addChild(eye);
      }
      scene.addChild(monster);
      monsters.push(monster);
    }

    // the player's lantern, then torches on the walls
    const torches: C3D.PointLight[] = [];
    const lights = pick(q, 0, 1, 3, 4);
    for (let i = 0; i < lights; i++) {
      const x = [0, 7.5, 3, 9][i];
      const z = [0, 15, 21, 24][i];
      const torch = addPoint(w, x, 1.8, z, 0.8);
      torch.range = 12;
      // the lantern moves, so its map is redrawn every frame
      torch.castShadow = q == Quality.Ultra ? i < 3 : i == 1;
      torches.push(torch);
    }

    w.update = (t) => {
      const x = 6.2 + Math.sin(t) * 0.8;
      const z = 25 - t * 1.6;
      w.look(x, 1.4, z, 6.5 + Math.sin(t * 1.5) * 2, 1.1, z - 5);
      if (torches.length > 0) torches[0].position.set(x, 1.6, z - 0.3);
      for (let i = 1; i < torches.length; i++) {
        torches[i].intensity = 0.8 + 0.1 * Math.sin(t * 9 + i);
      }
      for (let i = 0; i < monsters.length; i++) {
        monsters[i].position.set(
          4 + ((i * 1.7) % 5.5) + Math.sin(t * 2 + i) * 0.4,
          Math.abs(Math.sin(t * 5 + i)) * 0.2,
          20.5 - (i % 6) * 1.1,
        );
        monsters[i].rotation.setFromEuler(0, Math.sin(t + i) * 0.5, 0);
      }
    };
  }

  // a dogfight between asteroids
  function buildSpace(w: World, q: Quality) {
    const scene = w.scene;
    scene.background = 15;
    scene.ambient = 0.3;
    if (q >= Quality.Medium) {
      const stars = image.create(screen.width, screen.height);
      stars.fill(15);
      for (let i = 0; i < 150; i++) {
        const c = [1, 1, 11, 12, 9][i % 5];
        stars.setPixel(random(0, stars.width), random(0, stars.height), c);
      }
      scene.backgroundImage = stars;
    }

    const detail = pick(q, 8, 12, 16, 24);
    const planetMesh = repeat(C3D.Mesh.sphere(14, detail * 2, detail), 8, 4);
    const planet = w.add(planetMesh, surface(q, 8, GRASS), 18, -10, -45);
    planet.castShadow = false;

    const rockMesh = C3D.Mesh.sphere(
      1,
      pick(q, 5, 6, 7, 8),
      pick(q, 3, 4, 5, 6),
    );
    // knock the corners in and out. the seam and the poles repeat positions, so
    // the amount has to come from the position
    const p = rockMesh.positions;
    for (let i = 0; i < p.length; i += 3) {
      const bump = 1 + 0.25 * Math.sin(p[i] * 5 + p[i + 1] * 9 + p[i + 2] * 7);
      p[i] *= bump;
      p[i + 1] *= bump;
      p[i + 2] *= bump;
    }
    rockMesh.computeFaceNormals();
    rockMesh.computeBoundingRadius();
    const rockMaterial = surface(q, 14, ROCK);
    const rocks: C3D.Model[] = [];
    const rockCount = pick(q, 25, 45, 65, 90);
    for (let i = 0; i < rockCount; i++) {
      const rock = w.add(
        rockMesh,
        rockMaterial,
        random(-16, 16),
        random(-9, 9),
        random(-34, -5),
      );
      const s = random(0.3, 1.3);
      rock.scale.set(s, s, s);
      rocks.push(rock);
    }

    const hullMesh = C3D.Mesh.cone(0.5, 2, pick(q, 4, 6, 8, 12));
    const wingMesh = C3D.Mesh.box(2, 0.1, 0.7);
    const flameMesh = C3D.Mesh.cone(0.25, 0.8, 5);
    const hullMaterial = surface(q, 1, HULL);
    const ships: C3D.Object3D[] = [];
    const shipCount = pick(q, 6, 12, 18, 26);
    for (let i = 0; i < shipCount; i++) {
      const ship = new C3D.Object3D();
      const hull = new C3D.Model(hullMesh, hullMaterial);
      hull.rotation.setFromEuler(-Math.PI / 2, 0, 0); // the tip points forward
      const wing = new C3D.Model(wingMesh, paint(q, i == 0 ? 9 : 2));
      wing.position.set(0, 0, 0.4);
      const flame = new C3D.Model(flameMesh, unlit(color(5)));
      flame.position.set(0, 0, 1.3);
      flame.rotation.setFromEuler(Math.PI / 2, 0, 0);
      flame.castShadow = false;
      ship.addChild(hull);
      ship.addChild(wing);
      ship.addChild(flame);
      scene.addChild(ship);
      ships.push(ship);
    }

    const boltMesh = C3D.Mesh.box(0.08, 0.08, 1.2);
    const boltMaterial = unlit(color(7));
    const bolts: C3D.Model[] = [];
    const boltCount = pick(q, 8, 16, 30, 50);
    for (let i = 0; i < boltCount; i++) {
      const bolt = w.add(boltMesh, boltMaterial);
      bolt.castShadow = false;
      bolts.push(bolt);
    }

    if (q >= Quality.Medium) {
      const sun = addSun(w, 0.7);
      if (q >= Quality.High) {
        sun.castShadow = true;
        sun.shadow.setBounds(new C3D.Vec3(0, 0, -12), 18);
        sun.shadow.mapSize = pick(q, 0, 0, 128, 256);
      }
    }
    // explosions
    const blasts: C3D.PointLight[] = [];
    const blastCount = pick(q, 0, 0, 2, 3);
    for (let i = 0; i < blastCount; i++) {
      const blast = addPoint(w, i * 5 - 5, i * 2 - 2, -9 - i * 3, 1);
      blast.castShadow = q == Quality.Ultra && i == 0;
      blasts.push(blast);
    }

    w.look(0, 1.6, 5, 0, 0.6, -5);
    w.update = (t) => {
      spin(rocks, t);
      ships[0].position.set(Math.sin(t) * 1.5, Math.sin(t * 1.4) * 0.5, 0);
      ships[0].rotation.setFromEuler(0, 0, -Math.cos(t) * 0.5);
      for (let i = 1; i < ships.length; i++) {
        const a = t * 0.8 + i * 2.4;
        const r = 3 + (i % 5) * 1.6;
        ships[i].position.set(
          Math.sin(a) * r,
          Math.cos(a * 1.3) * r * 0.5,
          -7 - (i % 7) * 2.5,
        );
        ships[i].rotation.setFromEuler(Math.sin(a) * 0.4, a, Math.cos(a) * 0.6);
      }
      for (let i = 0; i < bolts.length; i++) {
        const far = (t * 20 + i * 3.7) % 30;
        bolts[i].position.set(((i * 7) % 11) - 5, ((i * 5) % 7) - 3, -far);
      }
      for (let i = 0; i < blasts.length; i++) {
        blasts[i].intensity = 0.6 + 0.4 * Math.sin(t * 8 + i * 2);
      }
      w.camera.position.x = Math.sin(t) * 0.7;
    };
  }
  // #endif

  function makeTests(): Test[] {
    const tests = [
      new Test("empty", Group.Stage, buildEmpty),
      new Test("scene-graph", Group.Stage, buildSceneGraph),
      new Test("frustum-cull", Group.Stage, buildCulling),
      new Test("draw-calls", Group.Stage, buildDrawCalls),
      new Test("geometry", Group.Stage, buildGeometry),
      new Test("clipping", Group.Stage, buildClipping),
      new Test("fill-flat", Group.Stage, buildFillFlat),
      new Test("fill-hidden", Group.Stage, buildFillHidden),
      new Test("fill-texture", Group.Stage, buildFillTexture),
      new Test("light-directional", Group.Stage, buildSuns),
      // #if SpotLight
      new Test("light-spot", Group.Stage, buildSpots),
      // #endif
      // #if PointLight
      new Test("light-point", Group.Stage, buildPoints),
      new Test("light-small", Group.Stage, buildSmallLights),
      new Test("light-far", Group.Stage, buildFarLights),
      // #endif
      // #if ShadowUpdate
      new Test("shadow-map", Group.Stage, buildShadowMap),
      // #endif
      // #if PointLightShadow
      new Test("shadow-cube", Group.Stage, buildShadowCube),
      new Test("shadow-lookup", Group.Stage, buildShadowLookup),
      // #endif

      new Test("texture+clip", Group.Combo, buildTextureClipping),
      new Test("texture+holes", Group.Combo, buildTransparency),
      // #if PointLight
      new Test("texture+light", Group.Combo, buildTextureLighting),
      // #endif
      new Test("models+light", Group.Combo, buildModelsLighting),
      new Test("models+shadow", Group.Combo, buildModelsShadows),
      // #if PointLightShadow
      new Test("moving-lights", Group.Combo, buildMovingLights),
      new Test("everything", Group.Combo, buildEverything),
      // #endif
    ];
    // #if PointLightShadow
    const addGame = (name: string, build: (w: World, q: Quality) => void) => {
      for (let q = 0; q < QUALITY_NAMES.length; q++) {
        // hands q to the test rather than capturing it in a function, which would
        // see its value after the loop
        tests.push(
          new Test(name + "-" + QUALITY_NAMES[q], Group.Game, build, q),
        );
      }
    };
    addGame("racing", buildRacing);
    addGame("dungeon", buildDungeon);
    addGame("space", buildSpace);
    // #endif
    return tests;
  }

  // ---- running

  let picture: Image; // what the renderer draws to
  let display: Image; // the picture with text on top, what the player sees
  let renderer: C3D.Renderer;
  let lastUpdate = 0; // micros the last frame spent in World.update

  function microsSince(start: number): number {
    const elapsed = control.micros() - start;
    // the simulator's clock starts over every 2^30 microseconds
    return elapsed < 0 ? elapsed + 0x40000000 : elapsed;
  }

  function buildWorld(test: Test): World {
    seed = 1;
    const w = new World();
    test.build(w, test.quality);
    return w;
  }

  // returns how long the frame took in micros
  function drawFrame(w: World, frame: number): number {
    // starts every frame with the simulator's full 20 ms before it has to pause
    pause(1);
    const start = control.micros();
    if (w.update) w.update(frame * SECONDS_PER_FRAME);
    lastUpdate = microsSince(start);
    renderer.render(w.scene, w.camera);
    return microsSince(start);
  }

  function showFrame(
    name: string,
    phase: string,
    done: number,
    micros: number,
  ) {
    const font = image.font5;
    display.drawImage(picture, 0, 0);
    display.fillRect(0, 0, display.width, 8, 15);
    display.print(name, 2, 1, 1, font);
    const time = `${toFixed(micros / 1000, 1)}ms`;
    const x = display.width - 1 - time.length * font.charWidth;
    display.print(time, x, 1, 5, font);
    const y = display.height - 10;
    display.fillRect(0, y, display.width, 10, 15);
    display.print(phase, 2, y + 1, 1, font);
    display.fillRect(0, display.height - 2, display.width * done, 2, 7);
  }

  function warmUp(tests: Test[]) {
    for (let i = 0; i < tests.length; i++) {
      const w = buildWorld(tests[i]);
      for (let frame = 0; frame < WARMUP_FRAMES; frame++) {
        const micros = drawFrame(w, frame);
        showFrame(tests[i].name, "warming up", i / tests.length, micros);
      }
    }
  }

  function runRound(test: Test, phase: string, done: number) {
    const w = buildWorld(test);
    for (let frame = 0; frame < SETTLE_FRAMES; frame++) {
      const micros = drawFrame(w, frame);
      showFrame(test.name, phase, done, micros);
    }
    const times: number[] = [];
    const start = control.millis();
    for (let i = 0; i < MEASURED_FRAMES; i++) {
      const micros = drawFrame(w, SETTLE_FRAMES + i);
      times.push(micros);
      test.addFrame(lastUpdate, renderer.stats);
      showFrame(test.name, phase, done, micros);
      if (i + 1 >= MIN_FRAMES && control.millis() - start > MAX_ROUND_MS) {
        if (i + 1 < MEASURED_FRAMES) test.capped = true;
        break;
      }
    }
    test.rounds.push(times);
  }

  // ---- reporting

  // geometric mean of the frame rates
  function averageFps(tests: Test[]): number {
    let sum = 0;
    for (const test of tests) sum += Math.log(test.fps());
    return Math.exp(sum / tests.length);
  }

  function round3(x: number): number {
    return Math.round(x * 1000) / 1000;
  }

  function toFixed(x: number, digits: number): string {
    const scale = Math.pow(10, digits);
    const n = Math.round(x * scale);
    if (digits == 0) return "" + n;
    let fraction = "" + (n % scale);
    while (fraction.length < digits) fraction = "0" + fraction;
    return Math.idiv(n, scale) + "." + fraction;
  }

  function padRight(s: string, length: number): string {
    while (s.length < length) s += " ";
    return s;
  }

  function padLeft(s: string, length: number): string {
    while (s.length < length) s = " " + s;
    return s;
  }

  function logJson(data: any) {
    console.log("C3D_BENCH_JSON " + JSON.stringify(data));
  }

  function logStart(tests: Test[]) {
    console.log(`C3D benchmark v${VERSION}: ${tests.length} tests`);
    console.log(
      `${ROUNDS} rounds of ${MEASURED_FRAMES} frames each, after a warm-up`,
    );
    logJson({
      type: "start",
      version: VERSION,
      width: picture.width,
      height: picture.height,
      warmupFrames: WARMUP_FRAMES,
      rounds: ROUNDS,
      settleFrames: SETTLE_FRAMES,
      framesPerRound: MEASURED_FRAMES,
      tests: tests.map((test) => test.name),
    });
  }

  function logResult(test: Test) {
    const parts: any = {};
    let slowest = 0;
    for (let i = 0; i < PART_NAMES.length; i++) {
      parts[PART_NAMES[i]] = round3(test.perFrame(test.parts[i]) / 1000);
      if (test.parts[i] > test.parts[slowest]) slowest = i;
    }
    const share = (test.parts[slowest] / test.frames / 10 / test.mean) | 0;
    console.log(
      padRight(test.name, 18) +
        padLeft(toFixed(test.ms, 2), 7) +
        " ms" +
        padLeft(toFixed(test.fps(), 0), 6) +
        " fps  p95" +
        padLeft(toFixed(test.p95, 2), 7) +
        "  max" +
        padLeft(toFixed(test.max, 2), 7) +
        `  mostly ${PART_NAMES[slowest]} (${share}%)` +
        (test.capped ? "  stopped early" : ""),
    );
    logJson({
      type: "result",
      name: test.name,
      group: GROUP_NAMES[test.group],
      quality: test.group == Group.Game ? QUALITY_NAMES[test.quality] : null,
      ms: round3(test.ms),
      fps: round3(test.fps()),
      meanMs: round3(test.mean),
      p95Ms: round3(test.p95),
      maxMs: round3(test.max),
      roundMs: test.rounds.map((round) => {
        let sum = 0;
        for (const time of round) sum += time;
        return round3(sum / round.length / 1000);
      }),
      // of the first round, which is the only one in the builds of snapshots.js
      frameMs: test.rounds[0].map((time) => round3(time / 1000)),
      frames: test.frames,
      capped: test.capped,
      // these add up to about meanMs
      updateMs: round3(test.perFrame(test.updateMicros) / 1000),
      partsMs: parts,
      perFrame: {
        models: Math.round(test.perFrame(test.models)),
        modelsDrawn: Math.round(test.perFrame(test.modelsDrawn)),
        trianglesIn: Math.round(test.perFrame(test.trianglesIn)),
        trianglesClipped: Math.round(test.perFrame(test.trianglesClipped)),
        trianglesDrawn: Math.round(test.perFrame(test.trianglesDrawn)),
        pixelsTested: Math.round(test.perFrame(test.pixelsTested)),
        pixelsWritten: Math.round(test.perFrame(test.pixelsWritten)),
      },
    });
  }

  function finishRun(tests: Test[], seconds: number) {
    if (!tests.some((test) => test.group == Group.Game)) {
      console.log("No score, this version of the engine can't run every test");
      display.fill(15);
      display.printCenter("BENCHMARK FINISHED", 40, 7);
      display.printCenter("No score without the games", 60, 1, image.font5);
      return;
    }
    const groups: number[] = [];
    for (let g = 0; g < GROUP_NAMES.length; g++) {
      groups.push(averageFps(tests.filter((test) => test.group == g)) * 10);
    }
    // the games count twice
    const score = Math.round(
      Math.exp(
        (Math.log(groups[Group.Stage]) +
          Math.log(groups[Group.Combo]) +
          2 * Math.log(groups[Group.Game])) /
          4,
      ),
    );

    // per quality, over all the games
    const fps: number[] = [];
    let best = "none";
    let stillSmooth = true;
    for (let q = 0; q < QUALITY_NAMES.length; q++) {
      const games = tests.filter(
        (test) => test.group == Group.Game && test.quality == q,
      );
      fps.push(averageFps(games));
      for (const game of games) {
        if (game.fps() < SMOOTH_FPS) stillSmooth = false;
      }
      if (stillSmooth) best = QUALITY_NAMES[q];
    }

    console.log("");
    console.log(`SCORE ${score}`);
    for (let g = 0; g < groups.length; g++) {
      console.log(
        "  " + padRight(GROUP_NAMES[g], 8) + padLeft(toFixed(groups[g], 0), 6),
      );
    }
    console.log("Average fps in the games, without a limit:");
    for (let q = 0; q < fps.length; q++) {
      console.log(
        "  " + padRight(QUALITY_NAMES[q], 8) + padLeft(toFixed(fps[q], 0), 6),
      );
    }
    console.log(
      `Best quality with at least ${SMOOTH_FPS} fps in every game: ${best}`,
    );
    console.log(`Took ${toFixed(seconds, 0)} s`);

    const times: any = {};
    for (const test of tests) times[test.name] = round3(test.ms);
    const scores: any = {};
    for (let g = 0; g < groups.length; g++) {
      scores[GROUP_NAMES[g]] = Math.round(groups[g]);
    }
    const qualityFps: any = {};
    for (let q = 0; q < fps.length; q++) {
      qualityFps[QUALITY_NAMES[q]] = round3(fps[q]);
    }
    logJson({
      type: "summary",
      version: VERSION,
      score: score,
      groupScores: scores,
      qualityFps: qualityFps,
      bestSmoothQuality: best,
      smoothFps: SMOOTH_FPS,
      seconds: round3(seconds),
      ms: times,
    });

    showResults(score, groups, fps, best);
  }

  function showResults(
    score: number,
    groups: number[],
    fps: number[],
    best: string,
  ) {
    const small = image.font5;
    const big = image.doubledFont(image.font8);
    display.fill(15);
    display.printCenter("C3D BENCHMARK SCORE", 5, 9, small);
    display.printCenter("" + score, 15, 5, big);
    const groupLabels = ["Stages", "Combos", "Games"];
    for (let g = 0; g < groups.length; g++) {
      const x = 8 + g * 50;
      display.print(groupLabels[g], x, 38, 11, small);
      display.print(toFixed(groups[g], 0), x, 46, 1, small);
    }
    display.print("Average fps in games", 8, 59, 11, small);
    for (let q = 0; q < fps.length; q++) {
      const y = 69 + q * 9;
      display.print(QUALITY_NAMES[q], 8, y, 1, small);
      // full at 120 fps
      const width = Math.max(1, Math.min(1, fps[q] / 120) * 74);
      display.fillRect(48, y, width, 5, fps[q] >= SMOOTH_FPS ? 7 : 2);
      display.print(toFixed(fps[q], 0), 128, y, 1, small);
    }
    display.printCenter(`Best smooth quality: ${best}`, 109, 5, small);
  }

  function showError(message: string) {
    display.fill(15);
    display.printCenter("BENCHMARK FAILED", 40, 2);
    display.printCenter(message, 60, 1, image.font5);
  }

  function runAll() {
    const start = control.millis();
    const tests = makeTests();
    logStart(tests);
    console.log("Warming up");
    warmUp(tests);
    for (let round = 0; round < ROUNDS; round++) {
      const phase = `round ${round + 1} of ${ROUNDS}`;
      console.log(phase);
      logJson({
        type: "progress",
        round: round + 1,
        rounds: ROUNDS,
        seconds: round3((control.millis() - start) / 1000),
      });
      for (let i = 0; i < tests.length; i++) {
        const done = (round + i / tests.length) / ROUNDS;
        runRound(tests[i], phase, done);
        if (round == ROUNDS - 1) {
          tests[i].finish();
          logResult(tests[i]);
        }
      }
    }
    finishRun(tests, (control.millis() - start) / 1000);
  }

  export function start() {
    // a scene of its own, so nothing else in this file keeps drawing and updating
    // while this measures
    game.pushScene();
    game.stats = false;
    picture = image.create(screen.width, screen.height);
    display = image.create(screen.width, screen.height);
    scene.setBackgroundImage(display);
    renderer = new C3D.Renderer(picture);
    // also slows it down a little, by the same amount in every run
    renderer.collectStats = true;
    control.runInParallel(() => {
      try {
        runAll();
      } catch (e) {
        console.log(`Benchmark failed: ${e}`);
        logJson({ type: "error", message: `${e}` });
        showError(`${e}`);
      }
      console.log("C3D_BENCH_DONE");
    });
  }
}
