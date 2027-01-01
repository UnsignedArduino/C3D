// Fixed scenes that check what the engine draws. test.ts starts them in "scenes" mode.
// They log every pixel, and "snapshots.js capture" and "capture-diff" compare those
// between two versions of the engine, see tools/snapshots/snapshots.js. Nothing in here
// can tell whether a picture is right.
//
// They only use the public API plus _drawShadowMap, so they build against older versions
// too. Anything newer goes between "#if Name" and "#endif" comments, which snapshots.js
// leaves out for versions without a class or enum of that name. They can't be nested.
//
// The very last line logged is C3D_SCENES_DONE, unless the simulator itself crashes.
namespace C3DScenes {
  const HEX = "0123456789abcdef";
  let picture: Image; // what the renderer draws to, and what's logged
  let display: Image; // the picture with text on top, what the player sees
  let renderer: C3D.Renderer;

  let counting = false; // only count the scenes, for the progress bar
  let total = 0;
  let done = 0;

  let seed = 1;
  function rnd(): number {
    // Park-Miller, exact in doubles
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  }
  function reseed(s: number) {
    seed = s;
  }

  const letterTexture = img`
    2 2 2 2 2 2 2 4
    2 1 1 1 1 1 1 4
    2 1 f f f f 1 4
    2 1 f 1 1 1 1 4
    2 1 f f f 1 1 4
    2 1 f 1 1 1 1 4
    2 1 f 1 1 1 1 4
    2 1 f 1 1 1 1 4
    2 1 1 1 1 1 1 4
    8 8 8 8 8 8 8 8
  `;
  const fenceTexture = img`
    5 5 5 5
    5 . . 5
    5 . . 5
    5 5 5 5
  `;
  const checkerTexture = img`
    1 c
    c 7
  `;
  const COLORS = [2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7];

  function dumpImage(name: string, im: Image) {
    console.log("SNAP " + name + " " + im.width + " " + im.height);
    for (let x = 0; x < im.width; x++) {
      let s = "";
      for (let y = 0; y < im.height; y++) s += HEX.charAt(im.getPixel(x, y));
      console.log("COL " + s);
    }
    console.log("END " + name);
  }

  function showProgress(name: string) {
    const font = image.font5;
    display.drawImage(picture, 0, 0);
    display.fillRect(0, 0, display.width, 8, 15);
    display.print(name, 2, 1, 1, font);
    const y = display.height - 10;
    display.fillRect(0, y, display.width, 10, 15);
    display.print(`scene ${done} of ${total}`, 2, y + 1, 1, font);
    display.fillRect(
      0,
      display.height - 2,
      (display.width * done) / total,
      2,
      7,
    );
  }

  function shoot(name: string, scene: C3D.Scene, cam: C3D.Camera) {
    if (counting) {
      total++;
      return;
    }
    renderer.collectStats = true;
    // twice, so leftovers from the previous scene or frame would show up
    renderer.render(scene, cam);
    renderer.render(scene, cam);
    dumpImage(name, picture);
    const s = renderer.stats;
    console.log(
      "STATS " +
        name +
        " " +
        [
          s.modelsVisible,
          s.modelsRendered,
          s.modelsCulled,
          s.trianglesInput,
          s.trianglesTrivialReject,
          s.trianglesTrivialAccept,
          s.trianglesClipped,
          s.trianglesClippedAway,
          s.trianglesClipOutput,
          s.trianglesCulled,
          s.trianglesRasterized,
          s.pixelsTested,
          s.pixelsWritten,
        ].join(","),
    );
    done++;
    showProgress(name);
    pause(1);
  }

  function shootMap(name: string) {
    if (counting) return;
    const m = renderer._drawShadowMap();
    if (m) dumpImage(name, m);
  }

  function makeSun(shadow: boolean): C3D.DirectionalLight {
    const sun = new C3D.DirectionalLight();
    sun.position.set(-6, 9, -4);
    sun.lookAt(new C3D.Vec3(0, 0, 0));
    sun.castShadow = shadow;
    sun.shadow.setBounds(new C3D.Vec3(0, -1, 0), 10);
    return sun;
  }

  // up to 5 lights from different sides that add up to about full brightness, the
  // first `casting` of them with shadows. versions with a single shadow light only
  // use the last one
  function addLights(w: C3D.Scene, count: number, casting: number) {
    const from = [-6, 9, -4, 6, 9, -3, 1, 9, 6, -7, 6, 5, 7, 5, 6];
    for (let i = 0; i < count; i++) {
      const light = makeSun(i < casting);
      light.position.set(from[i * 3], from[i * 3 + 1], from[i * 3 + 2]);
      light.lookAt(new C3D.Vec3(0, 0, 0));
      light.intensity = 1.2 / count;
      w.addChild(light);
    }
  }

  // two lights, either of which can cast
  function pairScene(w: C3D.Scene, first: boolean, second: boolean): C3D.Scene {
    const a = makeSun(first);
    a.intensity = 0.6;
    w.addChild(a);
    const b = makeSun(second);
    b.position.set(6, 9, -3);
    b.lookAt(new C3D.Vec3(0, 0, 0));
    b.intensity = 0.4;
    b.shadow.mapSize = 96; // not the same as the first one's
    w.addChild(b);
    return w;
  }

  // the scene from main.ts, frozen
  function mainScene(sun: C3D.DirectionalLight): C3D.Scene {
    const w = new C3D.Scene();
    w.background = 9;
    const cube = new C3D.Model(
      C3D.Mesh.box(2, 2, 2),
      new C3D.FaceColorMaterial(COLORS),
    );
    cube.rotation.setFromEuler(0.5, 0.7, 0.3);
    w.addChild(cube);
    const letterBox = new C3D.Model(
      C3D.Mesh.box(2, 2, 2),
      new C3D.TextureMaterial(letterTexture),
    );
    letterBox.position.set(-3, 0, 0);
    letterBox.scale.set(0.5, 2, 0.5);
    letterBox.rotation.setFromEuler(0.3, 0.6, 0);
    w.addChild(letterBox);
    const fence = new C3D.Model(
      new C3D.Mesh(
        [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0],
        [0, 1, 2, 0, 2, 3],
        [-2, 2, 2, 2, 2, -2, -2, -2],
      ),
      new C3D.TextureMaterial(fenceTexture, C3D.CullMode.None),
    );
    fence.position.set(3, 0, 0);
    w.addChild(fence);
    const behind = new C3D.Model(
      C3D.Mesh.box(),
      new C3D.SingleColorMaterial(2),
    );
    behind.position.set(3, 0, -2);
    w.addChild(behind);
    const floor = new C3D.Model(
      new C3D.Mesh(
        [-20, -2, 20, 20, -2, 20, 20, -2, -20, -20, -2, -20],
        [0, 1, 2, 0, 2, 3],
        [0, 10, 10, 10, 10, 0, 0, 0],
      ),
      new C3D.TextureMaterial(checkerTexture),
    );
    w.addChild(floor);
    if (sun) w.addChild(sun);
    return w;
  }

  function cubes(
    count: number,
    spread: number,
    sun: C3D.DirectionalLight,
  ): C3D.Scene {
    reseed(12345);
    const w = new C3D.Scene();
    w.background = 15;
    const mesh = C3D.Mesh.box(1, 1, 1);
    const mats: C3D.Material[] = [
      new C3D.FaceColorMaterial(COLORS),
      new C3D.TextureMaterial(letterTexture),
      new C3D.SingleColorMaterial(1),
      new C3D.TextureMaterial(checkerTexture),
    ];
    for (let i = 0; i < count; i++) {
      const m = new C3D.Model(mesh, mats[i % 4]);
      m.position.set(
        (rnd() - 0.5) * spread,
        (rnd() - 0.5) * spread,
        (rnd() - 0.5) * spread,
      );
      m.rotation.setFromEuler(rnd() * 6, rnd() * 6, rnd() * 6);
      w.addChild(m);
    }
    if (sun) w.addChild(sun);
    return w;
  }

  function cam(
    x: number,
    y: number,
    z: number,
    tx: number,
    ty: number,
    tz: number,
  ): C3D.PerspectiveCamera {
    const c = new C3D.PerspectiveCamera(70, 0.1, 100);
    c.position.set(x, y, z);
    c.lookAt(new C3D.Vec3(tx, ty, tz));
    c.updateWorldMatrix(true);
    return c;
  }

  // mirrored, unevenly scaled, unlit, opted-out and inside-out models
  function oddScene(sun: C3D.DirectionalLight): C3D.Scene {
    const w = new C3D.Scene();
    w.background = 0;
    const bg = image.create(100, 70);
    for (let x = 0; x < 100; x++)
      for (let y = 0; y < 70; y++)
        bg.setPixel(x, y, (x >> 3) % 3 == 0 ? 0 : ((y >> 3) % 14) + 1);
    w.backgroundImage = bg;
    w.ambient = 0.3;
    const mats: C3D.Material[] = [
      new C3D.FaceColorMaterial(COLORS),
      new C3D.TextureMaterial(letterTexture),
      new C3D.SingleColorMaterial(1),
      new C3D.TextureMaterial(checkerTexture),
      new C3D.SingleColorMaterial(5),
      new C3D.TextureMaterial(letterTexture, C3D.CullMode.Front),
    ];
    mats[3].shading = C3D.ShadingMode.Unlit;
    mats[4].shading = C3D.ShadingMode.Unlit;
    for (let i = 0; i < 6; i++) {
      const m = new C3D.Model(C3D.Mesh.box(1.4, 1.4, 1.4), mats[i]);
      m.position.set(((i % 3) - 1) * 2.4, i < 3 ? 1.2 : -1, i < 3 ? 0 : 1);
      m.rotation.setFromEuler(0.4 + i * 0.3, 0.2 + i * 0.5, 0.1 * i);
      if (i == 0) m.scale.set(-1, 1, 1);
      if (i == 1) m.scale.set(0.4, 1.5, 0.9);
      if (i == 2) m.receiveShadow = false;
      if (i == 5) m.castShadow = false;
      w.addChild(m);
    }
    const floor = new C3D.Model(
      C3D.Mesh.box(12, 0.5, 12),
      new C3D.SingleColorMaterial(7),
    );
    floor.position.set(0, -2.5, 0);
    w.addChild(floor);
    if (sun) w.addChild(sun);
    return w;
  }

  // #if SpotLight
  function makeSpot(
    x: number,
    y: number,
    z: number,
    tx: number,
    ty: number,
    tz: number,
  ): C3D.SpotLight {
    const spot = new C3D.SpotLight();
    spot.position.set(x, y, z);
    spot.lookAt(new C3D.Vec3(tx, ty, tz));
    return spot;
  }

  // a floor in small enough pieces to show the shape of a cone, with a few things
  // standing on it
  function spotScene(): C3D.Scene {
    const w = new C3D.Scene();
    w.background = 15;
    w.ambient = 0.1;
    const floor = new C3D.Model(
      C3D.Mesh.plane(12, 12, 24, 24),
      new C3D.SingleColorMaterial(1),
    );
    floor.position.set(0, -1, 0);
    w.addChild(floor);
    const box = new C3D.Model(
      C3D.Mesh.box(1, 1, 1),
      new C3D.FaceColorMaterial(COLORS),
    );
    box.position.set(-1.5, -0.5, 0);
    w.addChild(box);
    const ball = new C3D.Model(
      C3D.Mesh.sphere(0.8, 12, 8),
      new C3D.SingleColorMaterial(5),
    );
    ball.position.set(1.2, -0.2, 0.5);
    w.addChild(ball);
    return w;
  }

  function runSpots(view: C3D.Camera) {
    const soft = spotScene();
    soft.addChild(makeSpot(0, 4, 2, 0, -1, 0));
    shoot("spot_floor", soft, view);

    const hard = spotScene();
    const edge = makeSpot(0, 4, 2, 0, -1, 0);
    edge.penumbra = 0;
    edge.range = 100;
    hard.addChild(edge);
    shoot("spot_hard_edge", hard, view);

    // two overlapping spots and a dim sun with shadows, which only take away the
    // sun's share
    const mixed = spotScene();
    const sun = makeSun(true);
    sun.intensity = 0.4;
    mixed.addChild(sun);
    mixed.addChild(makeSpot(-3, 3, 2, -1, -1, 0));
    mixed.addChild(makeSpot(3, 3, 2, 1, -1, 0));
    shoot("spot_mixed", mixed, view);

    // mirrored, unevenly scaled and unlit models
    const odd = oddScene(null);
    const wide = makeSpot(3, 4, 4, 0, 0, 0);
    wide.angle = 1;
    wide.range = 15;
    odd.addChild(wide);
    shoot("spot_odd", odd, view);

    // out of reach, so this has to match main_high_sun
    const far = mainScene(makeSun(false));
    far.addChild(makeSpot(0, 60, 0, 0, 0, 0));
    shoot("spot_out_of_range", far, view);
  }
  // #endif

  // #if SpotLightShadow
  function runSpotShadows(view: C3D.Camera) {
    // the same as spot_floor, so only shadows may differ
    const soft = spotScene();
    const lamp = makeSpot(0, 4, 2, 0, -1, 0);
    lamp.castShadow = true;
    soft.addChild(lamp);
    shoot("spot_shadow_floor", soft, view);
    shootMap("spot_shadow_floor_map");

    // low and wide, so it grazes the floor and part of the floor is behind it
    const low = spotScene();
    const torch = makeSpot(3, 0.2, 3, -1, -0.6, 0);
    torch.angle = 1.1;
    torch.range = 14;
    torch.intensity = 3;
    torch.castShadow = true;
    low.addChild(torch);
    shoot("spot_shadow_low", low, view);

    // crossing shadows from two spots and a sun, in three slots
    const mixed = spotScene();
    const sun = makeSun(true);
    sun.intensity = 0.4;
    mixed.addChild(sun);
    for (let side = -1; side <= 1; side += 2) {
      const spot = makeSpot(side * 3, 3, 2, side, -1, 0);
      spot.castShadow = true;
      spot.shadow.mapSize = side < 0 ? 64 : 128;
      mixed.addChild(spot);
    }
    shoot("spot_shadow_mixed", mixed, view);

    // mirrored, unevenly scaled, unlit and opted-out models, at half strength
    const odd = oddScene(null);
    const wide = makeSpot(3, 4, 4, 0, 0, 0);
    wide.angle = 1;
    wide.range = 15;
    wide.intensity = 2;
    wide.castShadow = true;
    wide.shadow.strength = 0.5;
    odd.addChild(wide);
    shoot("spot_shadow_odd", odd, view);

    // only one slot, which has to go to the spot closest to the camera. the same as
    // if only that one cast shadows
    renderer.maxShadowLights = 1;
    for (let all = 0; all < 2; all++) {
      const ranked = spotScene();
      for (let i = 0; i < 3; i++) {
        const spot = makeSpot(i * 2 - 2, 3, i * 2 - 2, 0, -1, 0);
        spot.intensity = 0.6;
        spot.castShadow = all == 1 || i == 2;
        ranked.addChild(spot);
      }
      shoot(all ? "spot_rank_all" : "spot_rank_one", ranked, view);
    }
    renderer.maxShadowLights = 4;
  }
  // #endif

  // #if PointLight
  function makePoint(x: number, y: number, z: number): C3D.PointLight {
    const point = new C3D.PointLight();
    point.position.set(x, y, z);
    return point;
  }

  function runPoints(view: C3D.Camera) {
    // low, between the box and the ball, so they're lit on the sides facing it
    const low = spotScene();
    low.addChild(makePoint(0, 0.5, 0.5));
    shoot("point_floor", low, view);

    // balls on all six sides of the light, for the directions a cone would miss
    const around = new C3D.Scene();
    around.background = 15;
    around.ambient = 0.1;
    for (let i = 0; i < 6; i++) {
      const ball = new C3D.Model(
        C3D.Mesh.sphere(0.8, 12, 8),
        new C3D.SingleColorMaterial(i + 2),
      );
      const d = i & 1 ? 2 : -2;
      ball.position.set(i < 2 ? d : 0, i >> 1 == 1 ? d : 0, i > 3 ? d : 0);
      around.addChild(ball);
    }
    around.addChild(makePoint(0, 0, 0));
    shoot("point_around", around, view);

    // mirrored, unevenly scaled and unlit models. a cone that goes all the way
    // around is the same as a point light, so the two images have to match
    for (let i = 0; i < 2; i++) {
      const odd = oddScene(null);
      if (i == 0) {
        const point = makePoint(1, 2, 2);
        point.range = 15;
        odd.addChild(point);
      } else {
        const spot = makeSpot(1, 2, 2, 0, 0, 0);
        spot.range = 15;
        spot.angle = Math.PI;
        spot.penumbra = 0;
        odd.addChild(spot);
      }
      shoot(i ? "point_odd_as_spot" : "point_odd", odd, view);
    }

    // without shadows, next to a spot light and a sun that both have them
    const mixed = spotScene();
    const sun = makeSun(true);
    sun.intensity = 0.4;
    mixed.addChild(sun);
    const spot = makeSpot(3, 3, 2, 1, -1, 0);
    spot.castShadow = true;
    mixed.addChild(spot);
    const lamp = makePoint(-3, 1, 1);
    lamp.range = 6;
    mixed.addChild(lamp);
    shoot("point_mixed", mixed, view);

    // out of reach or without a range, so this has to match main_high_sun
    const far = mainScene(makeSun(false));
    far.addChild(makePoint(0, 60, 0));
    const none = makePoint(0, 2, 0);
    none.range = 0;
    far.addChild(none);
    shoot("point_out_of_range", far, view);
  }
  // #endif

  // #if PointLight
  // lights with a short range, for anything that skips pixels they can't reach. every
  // scene is drawn with point lights, then with spot lights that shine all around or
  // straight down
  function runSmallLights() {
    const view = cam(0, 5, 1, 0, -1, 0);
    const ortho = new C3D.OrthographicCamera(7, -50, 50);
    ortho.position.set(0, 3, 5);
    ortho.lookAt(new C3D.Vec3(0, -1, 0));
    ortho.updateWorldMatrix(true);
    const inside = cam(0.5, 0, 2.5, 0, -0.7, 0);
    const shootAll = (
      name: string,
      from: C3D.Camera,
      range: number,
      at: number[],
    ) => {
      for (let kind = 0; kind < 3; kind++) {
        const w = spotScene();
        for (let i = 0; i < at.length; i += 3) {
          const x = at[i];
          const y = at[i + 1];
          const z = at[i + 2];
          if (kind == 0) {
            const point = makePoint(x, y, z);
            point.range = range;
            point.intensity = 4; // or most of the range is too dark to see
            w.addChild(point);
          } else {
            const spot = makeSpot(x, y, z, x, y - 1, z + 0.001);
            spot.range = range;
            spot.intensity = 4;
            spot.angle = kind == 1 ? Math.PI : 0.8;
            w.addChild(spot);
          }
        }
        shoot(`small_${name}_${["point", "round", "spot"][kind]}`, w, from);
      }
    };
    // one in the middle, then cut off by each side of the screen and two corners
    const edges = [0, 0, 0, -5.2, 0, 0, 5.2, 0, 0, 0, 0, -4.2, 0, 0, 3.6];
    shootAll("edges", view, 1.6, edges);
    shootAll("corners", view, 1.6, [-5.2, 0, -4.2, 4.8, 0, 3.4]);
    shootAll("ortho", ortho, 1.6, edges);
    // the camera is within reach, with the light in front of it and behind it
    shootAll("inside", inside, 4, [0, 0.5, 0.5]);
    shootAll("behind", inside, 4, [0.5, 0.3, 3.5]);
    // level with the camera, so the sphere goes through the near plane to one side
    shootAll("beside", inside, 2.5, [2, 0, 2.5]);
  }
  // #endif

  // #if PointLightShadow
  // a room with a light in the middle, 6 units to every wall, and a ball in each of
  // the given directions
  function roomScene(directions: number[]): C3D.Scene {
    const w = new C3D.Scene();
    w.background = 15;
    w.ambient = 0.1;
    const wall = C3D.Mesh.plane(12, 12, 12, 12); // faces up
    const turns = [
      [0, 0, 0],
      [Math.PI, 0, 0],
      [Math.PI / 2, 0, 0],
      [-Math.PI / 2, 0, 0],
      [0, 0, Math.PI / 2],
      [0, 0, -Math.PI / 2],
    ];
    for (let i = 0; i < 6; i++) {
      const m = new C3D.Model(wall, new C3D.SingleColorMaterial(1));
      m.rotation.setFromEuler(turns[i][0], turns[i][1], turns[i][2]);
      m.position.set(0, -6, 0);
      m.position.applyUnitQuat(m.rotation);
      w.addChild(m);
    }
    const ball = C3D.Mesh.sphere(0.6, 12, 8);
    for (let i = 0; i < directions.length; i += 3) {
      const m = new C3D.Model(ball, new C3D.SingleColorMaterial(5));
      m.position.set(directions[i], directions[i + 1], directions[i + 2]);
      w.addChild(m);
    }
    const lamp = makePoint(0, 0, 0);
    lamp.range = 14;
    lamp.intensity = 1.5;
    lamp.castShadow = true;
    w.addChild(lamp);
    return w;
  }

  function runPointShadows(view: C3D.Camera) {
    // the same as point_floor, so only shadows may differ
    const low = spotScene();
    const near = makePoint(0, 0.5, 0.5);
    near.castShadow = true;
    near.shadow.mapSize = 48; // small enough for all six to fit in one image
    low.addChild(near);
    shoot("point_shadow_floor", low, view);
    shootMap("point_shadow_floor_map");

    // a shadow on every side, seen from two opposite corners of the room
    const a = cam(5.5, 5, 5.7, -1, -1, -1);
    const b = cam(-5.5, -5, -5.7, 1, 1, 1);
    const middles = [
      -2.5, 0, 0, 2.5, 0, 0, 0, -2.5, 0, 0, 2.5, 0, 0, 0, -2.5, 0, 0, 2.5,
    ];
    const sides = roomScene(middles);
    shoot("point_shadow_sides_a", sides, a);
    shoot("point_shadow_sides_b", sides, b);
    // and across the seams, where two or three sides meet
    const edges = [
      2, 2, 0, -2, 0, 2, 0, -2, -2, 1.6, 1.6, 1.6, -1.6, -1.6, -1.6, -2, 2, 0,
      1.6, -1.6, 1.6, 0, 2, -2,
    ];
    const seams = roomScene(edges);
    shoot("point_shadow_seams_a", seams, a);
    shoot("point_shadow_seams_b", seams, b);

    // next to a spot light in the same place, whose shadows should land in the same
    // spots, in two slots
    const both = spotScene();
    for (let i = 0; i < 2; i++) {
      const light: C3D.Light = i
        ? makeSpot(0, 4, 2, 0, -1, 0)
        : makePoint(0, 4, 2);
      light.castShadow = true;
      light.intensity = 0.7;
      both.addChild(light);
    }
    shoot("point_shadow_with_spot", both, view);

    // mirrored, unevenly scaled, unlit and opted-out models, at half strength
    const odd = oddScene(null);
    const half = makePoint(1, 3, 3);
    half.range = 15;
    half.intensity = 2;
    half.castShadow = true;
    half.shadow.strength = 0.5;
    odd.addChild(half);
    shoot("point_shadow_odd", odd, view);

    // each pair below has to match. a map that only redraws the sides that changed
    // against one that's all new, after moving a ball from one side to another,
    // removing one, and turning the light
    for (let fresh = 0; fresh < 2; fresh++) {
      const w = roomScene(middles);
      const lamp = w.children[w.children.length - 1];
      if (!fresh) renderer.render(w, a);
      w.children[6].position.set(-1.5, 1, 2);
      w.children[8].visible = false;
      lamp.rotation.setFromEuler(0.4, 1, 0.2);
      shoot(fresh ? "point_moved_fresh" : "point_moved", w, a);
    }
    // moving the light has to redraw all of them
    for (let fresh = 0; fresh < 2; fresh++) {
      const w = roomScene(edges);
      const lamp = w.children[w.children.length - 1];
      if (!fresh) renderer.render(w, a);
      lamp.position.set(0.7, -0.4, 0.3);
      shoot(fresh ? "point_light_moved_fresh" : "point_light_moved", w, a);
    }
    // only one slot, which has to go to the point light because it's closer to the
    // camera than the spot light
    renderer.maxShadowLights = 1;
    for (let all = 0; all < 2; all++) {
      const ranked = spotScene();
      const close = makePoint(2, 2, 2);
      close.castShadow = true;
      ranked.addChild(close);
      const away = makeSpot(-2, 3, -2, 0, -1, 0);
      away.castShadow = all == 1;
      ranked.addChild(away);
      shoot(all ? "point_rank_all" : "point_rank_one", ranked, view);
    }
    renderer.maxShadowLights = 4;
  }
  // #endif

  // #if SpotLightShadow
  // cylinders and cones, with the fewest sides they can have and with more
  function runMeshes() {
    const w = new C3D.Scene();
    w.background = 9;
    w.ambient = 0.4;
    const meshes = [
      C3D.Mesh.cylinder(0.8, 1.6, 10),
      C3D.Mesh.cylinder(0.8, 1.6, 3),
      C3D.Mesh.cone(0.8, 1.6, 10),
      C3D.Mesh.cone(0.8, 1.6, 3),
    ];
    for (let i = 0; i < 8; i++) {
      const m = new C3D.Model(
        meshes[i % 4],
        i < 4
          ? new C3D.TextureMaterial(letterTexture)
          : new C3D.SingleColorMaterial(i - 1),
      );
      m.position.set((i % 4) * 2 - 3, 0, i < 4 ? -1.5 : 1.5);
      w.addChild(m);
    }
    const floor = new C3D.Model(
      C3D.Mesh.plane(12, 12, 1, 1),
      new C3D.SingleColorMaterial(1),
    );
    floor.position.set(0, -1, 0);
    w.addChild(floor);
    w.addChild(makeSun(true));
    shoot("mesh_round", w, cam(-3, 5, -6, 0, -0.5, 0)); // from the sun's side
    // the floor faces up, so it doesn't hide the caps from here
    shoot("mesh_round_below", w, cam(-2, -6, -3, 0, 0, 0));
  }

  // a model on a model on an arm, a spot light on another arm, and a camera on a
  // third one. returns the arms, then the things
  // on them with the camera last
  function addArms(w: C3D.Scene): C3D.Object3D[] {
    const arm = new C3D.Object3D();
    arm.position.set(-0.5, 0.5, 0);
    arm.rotation.setFromEuler(0.1, 0.6, 0.2);
    w.addChild(arm);
    const box = new C3D.Model(
      C3D.Mesh.box(1, 1, 1),
      new C3D.FaceColorMaterial(COLORS),
    );
    box.position.set(1.2, 0, 0.3);
    box.rotation.setFromEuler(0, 0.4, 0);
    arm.addChild(box);
    const cone = new C3D.Model(
      C3D.Mesh.cone(0.5, 1, 8),
      new C3D.SingleColorMaterial(4),
    );
    cone.position.set(0, 1.1, 0);
    cone.rotation.setFromEuler(0.3, 0, 0);
    box.addChild(cone);

    const lampArm = new C3D.Object3D();
    lampArm.position.set(0, 4, 0);
    lampArm.rotation.setFromEuler(0, 0.5, 0);
    w.addChild(lampArm);
    const lamp = makeSpot(0, 0, 2, 0, -5, 0);
    lamp.castShadow = true;
    lampArm.addChild(lamp);

    const cameraArm = new C3D.Object3D();
    cameraArm.rotation.setFromEuler(0, 0.3, 0);
    w.addChild(cameraArm);
    const camera = cam(3, 4, 6, 0, -1, 0);
    cameraArm.addChild(camera);
    return [arm, lampArm, cameraArm, cone, box, lamp, camera];
  }

  function runParents() {
    // has to match: the same things on arms, and then directly in the scene
    for (let flat = 0; flat < 2; flat++) {
      const w = spotScene();
      const things = addArms(w);
      if (flat) {
        w.updateWorldMatrix();
        for (let i = 3; i < 7; i++) things[i].attachToParent(w);
      }
      const camera = things[6] as C3D.PerspectiveCamera;
      shoot(flat ? "parent_flat" : "parent_arms", w, camera);
    }
    // each pair has to match: only an arm is moved after the first frame, and what's
    // on it has to follow, shadows included
    const names = ["parent_models", "parent_light", "parent_camera"];
    for (let i = 0; i < 3; i++) {
      for (let fresh = 0; fresh < 2; fresh++) {
        const w = spotScene();
        const things = addArms(w);
        const camera = things[6] as C3D.PerspectiveCamera;
        if (!fresh) renderer.render(w, camera);
        things[i].position.x += 0.8;
        things[i].rotation.setFromEuler(0, -0.4, 0);
        shoot(names[i] + (fresh ? "_moved_fresh" : "_moved"), w, camera);
      }
    }
  }

  function makeCaster(spot: boolean): C3D.Light {
    const light: C3D.Light = spot
      ? makeSpot(0, 4, 2, 0, -1, 0)
      : makeSun(false);
    light.castShadow = true;
    return light;
  }

  // when shadow maps are redrawn. runPointShadows has the same for point lights
  function runShadowUpdates(view: C3D.Camera) {
    for (let kind = 0; kind < 2; kind++) {
      const name = kind ? "spot" : "sun";
      // each pair has to match: one changed after the first frame, one new
      for (let fresh = 0; fresh < 2; fresh++) {
        const end = fresh ? "_fresh" : "";
        const model = spotScene();
        model.addChild(makeCaster(kind == 1));
        if (!fresh) renderer.render(model, view);
        model.children[1].position.set(-0.5, 0.3, 1);
        model.children[2].visible = false;
        shoot(name + "_model_moved" + end, model, view);

        const lit = spotScene();
        const light = makeCaster(kind == 1);
        lit.addChild(light);
        if (!fresh) renderer.render(lit, view);
        light.position.set(2, 4, 1);
        light.lookAt(new C3D.Vec3(0, -1, 0));
        shoot(name + "_light_moved" + end, lit, view);
      }
    }

    // Manual keeps the shadow where the box was, until needsUpdate. after that it
    // has to match sun_model_moved
    const manual = spotScene();
    const sun = makeSun(true);
    sun.shadow.update = C3D.ShadowUpdate.Manual;
    manual.addChild(sun);
    renderer.render(manual, view);
    manual.children[1].position.set(-0.5, 0.3, 1);
    manual.children[2].visible = false;
    shoot("manual_stale", manual, view);
    sun.shadow.needsUpdate = true;
    shoot("manual_updated", manual, view);

    // a mesh edited in place, which OnChange can't detect. all but "stale" have to
    // match
    const names = [
      "edit_fresh",
      "edit_everyframe",
      "edit_updated",
      "edit_stale",
    ];
    for (let i = 0; i < 4; i++) {
      const w = spotScene();
      const light = makeSun(true);
      if (i == 1) light.shadow.update = C3D.ShadowUpdate.EveryFrame;
      w.addChild(light);
      if (i > 0) renderer.render(w, view);
      const mesh = (w.children[1] as C3D.Model).mesh;
      for (let j = 1; j < mesh.positions.length; j += 3) mesh.positions[j] *= 3;
      mesh.computeFaceNormals();
      mesh.computeBoundingRadius();
      if (i == 2) light.shadow.needsUpdate = true;
      shoot(names[i], w, view);
    }
  }

  function runShadowSettings(view: C3D.Camera) {
    // has to match main_high_sun
    renderer.shadows = false;
    shoot("shadows_off", mainScene(makeSun(true)), view);
    renderer.shadows = true;

    // surfaces must not shadow themselves even without any bias, because Lighting
    // allows for their slope. with too much, shadows shrink away from what casts them.
    // slopeBias does nothing for spot lights
    for (let kind = 0; kind < 2; kind++) {
      for (let much = 0; much < 2; much++) {
        const w = spotScene();
        const light = makeCaster(kind == 1);
        light._shadow.bias = much ? (kind ? 0.3 : 0.05) : 0;
        light._shadow.slopeBias = much ? 4 : 0;
        w.addChild(light);
        const name =
          (kind ? "spot" : "sun") + (much ? "_much_bias" : "_no_bias");
        shoot(name, w, view);
      }
    }

    // following the view camera, but only up close
    const follow = new C3D.DirectionalLight();
    follow.position.set(-6, 9, -4);
    follow.lookAt(new C3D.Vec3(0, 0, 0));
    follow.castShadow = true;
    follow.shadow.distance = 8;
    shoot("fit_short_distance", mainScene(follow), view);
    shootMap("fit_short_distance_map");
  }

  function runRamps(view: C3D.Camera) {
    const table = C3D.ShadeTable.global;
    table.setRamp(1, [15, 14, 2, 4, 1]);
    table.setRamp(7, [2, 7]);
    shoot("ramp_custom", mainScene(makeSun(true)), view);
    // has to match main_high_shadow
    table.resetToDefault();
    shoot("ramp_reset", mainScene(makeSun(true)), view);
  }
  // #endif

  // #if PointLightShadow
  function runDrawShadowMap(view: C3D.Camera) {
    // the second light's map, over something, and partly outside the image
    const w = spotScene();
    w.addChild(makeSun(true));
    const spot = makeCaster(true);
    spot._shadow.mapSize = 64;
    w.addChild(spot);
    const point = makePoint(0, 0.5, 0.5);
    point.castShadow = true;
    point.shadow.mapSize = 48;
    w.addChild(point);
    if (counting) return;
    renderer.render(w, view);
    const over = image.create(100, 60);
    over.fill(9);
    renderer.drawShadowMap(spot, over, 50, -10);
    dumpImage("draw_map_spot", over);
    // has to match point_shadow_floor_map
    const sides = image.create(144, 96);
    for (let i = 0; i < 6; i++) {
      renderer.drawShadowMap(point, sides, (i % 3) * 48, i < 3 ? 0 : 48, i);
    }
    dumpImage("draw_map_point", sides);
  }
  // #endif

  function runAll() {
    const front = cam(0, 0, 5, 0, 0, 0);
    const high = cam(4, 5, 6, 0, -1, 0);
    const low = cam(0, -1.7, 3, -1, -1.2, -3); // near-plane clipping

    shoot("main_nolight", mainScene(null), front);
    shoot("main_sun", mainScene(makeSun(false)), front);
    shoot("main_shadow", mainScene(makeSun(true)), front);
    shootMap("main_shadow_map");
    shoot("main_high_sun", mainScene(makeSun(false)), high);
    shoot("main_high_shadow", mainScene(makeSun(true)), high);
    shoot("main_low_sun", mainScene(makeSun(false)), low);
    shoot("main_low_shadow", mainScene(makeSun(true)), low);

    shoot("cubes_sun", cubes(200, 9, makeSun(false)), front);
    shoot("cubes_shadow", cubes(200, 9, makeSun(true)), front);
    shootMap("cubes_shadow_map");

    shoot("odd_sun", oddScene(makeSun(false)), high);
    const half = makeSun(true);
    half.shadow.strength = 0.5;
    half.shadow.mapSize = 64;
    shoot("odd_shadow_half", oddScene(half), high);
    shootMap("odd_shadow_half_map");

    // two lights, brighter than full, only the second in the list casts
    const fill = makeSun(false);
    fill.position.set(5, 4, 8);
    fill.lookAt(new C3D.Vec3(0, 0, 0));
    fill.intensity = 0.8;
    const two = mainScene(makeSun(true));
    two.addChild(fill);
    shoot("two_lights_shadow", two, high);

    const ortho = new C3D.OrthographicCamera(9, -50, 50);
    ortho.position.set(3, 3, 3);
    ortho.lookAt(new C3D.Vec3(0, 0, 0));
    ortho.updateWorldMatrix(true);
    shoot("ortho_sun", mainScene(makeSun(false)), ortho);
    shoot("ortho_shadow", mainScene(makeSun(true)), ortho);

    // default bounds: follows the view camera since ShadowFit, fixed before it
    const follow = new C3D.DirectionalLight();
    follow.position.set(-6, 9, -4);
    follow.lookAt(new C3D.Vec3(0, 0, 0));
    follow.castShadow = true;
    shoot("default_fit_shadow", mainScene(follow), high);
    shootMap("default_fit_shadow_map");

    renderer.wireframe = true;
    shoot("wire_shadow", mainScene(makeSun(true)), high);
    renderer.wireframe = false;
    // several shadow lights. in each set, "both" has to match "none" wherever
    // neither light is blocked, and "a" or "b" where only that one is. colours with
    // short ramps can hide a single shadow, so there "both" can be darker than all
    shoot("pair_none", pairScene(mainScene(null), false, false), high);
    shoot("pair_a", pairScene(mainScene(null), true, false), high);
    shoot("pair_b", pairScene(mainScene(null), false, true), high);
    shoot("pair_both", pairScene(mainScene(null), true, true), high);
    shoot("pair_odd_none", pairScene(oddScene(null), false, false), high);
    shoot("pair_odd_a", pairScene(oddScene(null), true, false), high);
    shoot("pair_odd_b", pairScene(oddScene(null), false, true), high);
    shoot("pair_odd_both", pairScene(oddScene(null), true, true), high);
    // one more than the default maxShadowLights, so these two have to match
    const four = mainScene(null);
    addLights(four, 5, 4);
    shoot("five_lights_4", four, high);
    const five = mainScene(null);
    addLights(five, 5, 5);
    shoot("five_lights_5", five, high);

    // far past full brightness. full shadows still have to go down to ambient, so
    // on the floor every "shadow" pixel matches either "ambient" or "lit"
    shoot("bright_ambient", mainScene(null), high);
    const strong = makeSun(false);
    strong.intensity = 3;
    shoot("bright_lit", mainScene(strong), high);
    strong.castShadow = true;
    shoot("bright_shadow", mainScene(strong), high);
    // together too bright, but not on their own
    const pair = mainScene(null);
    addLights(pair, 2, 2);
    for (const child of pair.children) {
      if (child instanceof C3D.Light) (child as C3D.Light).intensity = 2;
    }
    shoot("bright_pair_shadow", pair, high);

    // #if SpotLight
    runSpots(high);
    // #endif
    // #if SpotLightShadow
    runSpotShadows(high);
    // #endif
    // #if PointLight
    runPoints(high);
    runSmallLights();
    // #endif
    // #if PointLightShadow
    runPointShadows(high);
    // #endif
    // #if SpotLightShadow
    runMeshes();
    runParents();
    runShadowUpdates(high);
    runShadowSettings(high);
    runRamps(high);
    // #endif
    // #if PointLightShadow
    runDrawShadowMap(high);
    // #endif

    // back to unshadowed after shadowed and wireframe frames
    shoot("after_all", mainScene(makeSun(false)), front);
  }

  function showEnd(title: string, color: number, message: string) {
    display.fill(15);
    display.printCenter(title, 40, color);
    display.printCenter(message, 60, 1, image.font5);
  }

  export function start() {
    // a scene of its own, like the benchmark
    game.pushScene();
    game.stats = false;
    picture = image.create(160, 120);
    display = image.create(160, 120);
    scene.setBackgroundImage(display);
    renderer = new C3D.Renderer(picture);
    control.runInParallel(() => {
      pause(500);
      try {
        counting = true;
        runAll();
        counting = false;
        runAll();
        showEnd("ALL SCENES DRAWN", 7, `${done} scenes in the console`);
      } catch (e) {
        console.log(`EXCEPTION ${e}`);
        showEnd("SCENES FAILED", 2, `${e}`);
      }
      console.log("C3D_SCENES_DONE");
    });
  }
}
