// main.ts of the benchmark build
namespace Bench {
  function median(a: number[]): number {
    a.sort((x, y) => x - y);
    return a[a.length >> 1];
  }
  export function run(name: string, sc: C3D.Scene, cam: C3D.Camera) {
    const r = Snapshots.renderer;
    r.collectStats = true;
    const total: number[] = [];
    const shade: number[] = [];
    const clip: number[] = [];
    const raster: number[] = [];
    const map: number[] = [];
    const resolve: number[] = [];
    for (let i = 0; i < 140; i++) {
      // move a little so it isn't the same floats every frame
      cam.position.x += i & 1 ? 0.013 : -0.0127;
      cam.updateWorldMatrix(true);
      pause(1); // start every frame with a fresh 20 ms yield budget
      r.render(sc, cam);
      if (i < 40) continue;
      const s = r.stats;
      total.push(s.timeElapsed);
      shade.push(s.timeModelShadeFaces);
      clip.push(
        s.timeModelVertexTrans +
          s.timeModelTriangleClip +
          s.timeModelProjection,
      );
      raster.push(s.timeModelRasterize);
      map.push(s.timeShadowMap);
      resolve.push(s.timeResolve);
    }
    console.log(
      "BENCH " +
        [
          name,
          median(total),
          median(shade),
          median(clip),
          median(raster),
          median(map),
          median(resolve),
          total[Math.floor(total.length * 0.95)],
          total[total.length - 1],
        ].join(" "),
    );
  }
}
scene.setBackgroundImage(Snapshots.picture);
control.runInParallel(() => {
  pause(500);
  for (let round = 0; round < 4; round++) {
    Bench.run(
      "main_sun",
      Snapshots.mainScene(Snapshots.makeSun(false)),
      Snapshots.cam(4, 5, 6, 0, -1, 0),
    );
    Bench.run(
      "main_shadow",
      Snapshots.mainScene(Snapshots.makeSun(true)),
      Snapshots.cam(4, 5, 6, 0, -1, 0),
    );
    Bench.run(
      "cubes200_sun",
      Snapshots.cubes(200, 9, Snapshots.makeSun(false)),
      Snapshots.cam(0, 0, 9, 0, 0, 0),
    );
    Bench.run(
      "cubes200_shadow",
      Snapshots.cubes(200, 9, Snapshots.makeSun(true)),
      Snapshots.cam(0, 0, 9, 0, 0, 0),
    );
    // the same total brightness from more and more shadow lights
    for (let lights = 1; lights <= 4; lights++) {
      const w = Snapshots.mainScene(null);
      Snapshots.addLights(w, lights, lights);
      Bench.run(
        "main_" + lights + "lights",
        w,
        Snapshots.cam(4, 5, 6, 0, -1, 0),
      );
    }
    const many = Snapshots.cubes(200, 9, null);
    Snapshots.addLights(many, 4, 4);
    Bench.run("cubes200_4lights", many, Snapshots.cam(0, 0, 9, 0, 0, 0));
    // #if SpotLight
    const spots = Snapshots.cubes(200, 9, Snapshots.makeSun(false));
    for (let i = 0; i < 4; i++) {
      const spot = Snapshots.makeSpot(i * 4 - 6, 8, 6, 0, 0, 0);
      spot.range = 20;
      spots.addChild(spot);
    }
    Bench.run("cubes200_4spots", spots, Snapshots.cam(0, 0, 9, 0, 0, 0));
    // #endif
    // #if PointLight
    // in the same places as the spot lights
    const points = Snapshots.cubes(200, 9, Snapshots.makeSun(false));
    for (let i = 0; i < 4; i++) {
      const point = Snapshots.makePoint(i * 4 - 6, 8, 6);
      point.range = 20;
      points.addChild(point);
    }
    Bench.run("cubes200_4points", points, Snapshots.cam(0, 0, 9, 0, 0, 0));
    // #endif
    // #if SpotLightShadow
    // a cached map, one that's redrawn every frame, and no shadow to compare with
    for (let mode = 0; mode < 3; mode++) {
      const w = Snapshots.spotScene();
      const spot = Snapshots.makeSpot(0, 4, 2, 0, -1, 0);
      spot.castShadow = mode > 0;
      if (mode == 2) spot.shadow.update = C3D.ShadowUpdate.EveryFrame;
      w.addChild(spot);
      Bench.run(
        ["spot_noshadow", "spot_shadow", "spot_redrawn"][mode],
        w,
        Snapshots.cam(4, 5, 6, 0, -1, 0),
      );
    }
    // #endif
    // #if PointLightShadow
    // the same with a point light
    for (let mode = 0; mode < 3; mode++) {
      const w = Snapshots.spotScene();
      const point = Snapshots.makePoint(0, 4, 2);
      point.castShadow = mode > 0;
      if (mode == 2) point.shadow.update = C3D.ShadowUpdate.EveryFrame;
      w.addChild(point);
      Bench.run(
        ["point_noshadow", "point_shadow", "point_redrawn"][mode],
        w,
        Snapshots.cam(4, 5, 6, 0, -1, 0),
      );
    }
    // in the middle of 200 casters, cached and redrawn
    for (let mode = 0; mode < 2; mode++) {
      const w = Snapshots.cubes(200, 9, null);
      const point = Snapshots.makePoint(0, 0, 0);
      point.castShadow = true;
      if (mode == 1) point.shadow.update = C3D.ShadowUpdate.EveryFrame;
      w.addChild(point);
      Bench.run(
        ["cubes200_point", "cubes200_redrawn"][mode],
        w,
        Snapshots.cam(0, 0, 9, 0, 0, 0),
      );
    }
    // #endif
  }
  console.log("ALLDONE");
});
