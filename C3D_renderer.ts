namespace C3D {
  export class Scene extends Object3D {
    public background: number = 0;
    // drawn over background from the top left, unscaled. colour 0 and anything
    // the image doesn't cover show background
    public backgroundImage: Image = null;
    public ambient: number = 0.2;
    // add fog later

    // pxt needs an explicit constructor for field initializers
    public constructor() {
      super();
    }
  }

  // only updated while Renderer.collectStats is on, otherwise it keeps the values
  // from the last frame that collected
  export class RendererStats {
    // all times are in micros
    public timeElapsed = 0;
    public timeModelCollect = 0;
    // drawing the scene's depth from each light, 0 on frames without a shadow light
    public timeShadowMap = 0;
    public timeResolve = 0; // all the lights, shadow tests included, and the final colours
    public timeModelSetupAndMats = 0;
    public timeModelMVPs = 0;
    public timeModelShadeFaces = 0; // only saves the normals, see timeResolve
    public timeModelVertexTrans = 0;
    public timeModelTriangleClip = 0;
    public timeModelProjection = 0;
    public timeModelRasterize = 0;

    public modelsVisible = 0;
    public modelsRendered = 0;
    public modelsCulled = 0;

    // per frame, these two always hold:
    //   trianglesInput = trianglesTrivialReject + trianglesTrivialAccept + trianglesClipped
    //   trianglesTrivialAccept + trianglesClipOutput = trianglesCulled + trianglesRasterized
    // trianglesInput only counts models that passed frustum culling
    public trianglesInput = 0;
    public trianglesTrivialReject = 0;
    public trianglesTrivialAccept = 0;
    public trianglesClipped = 0; // sent to the clipper
    public trianglesClippedAway = 0; // sent to the clipper, nothing left
    public trianglesClipOutput = 0; // fan triangles the clipper emitted

    public trianglesCulled = 0;
    public trianglesRasterized = 0;
    public pixelsTested = 0;
    public pixelsWritten = 0;

    public constructor() {}
  }

  // one per time in RendererStats, Other is only counted in timeElapsed
  enum Lap {
    Other,
    ModelCollect,
    ShadowMap,
    SetupAndMats,
    MVPs,
    ShadeFaces,
    VertexTrans,
    TriangleClip,
    Projection,
    Rasterize,
    Resolve,
  }

  // adds the time since the last lap to one stage's total
  class LapTimer {
    public readonly times: number[] = [];
    private _start: number = 0;
    private _last: number = 0;

    public constructor() {
      this.begin();
    }

    public begin() {
      for (let i = 0; i <= Lap.Resolve; i++) this.times[i] = 0;
      this._start = control.micros();
      this._last = this._start;
    }

    public lap(stage: number) {
      const now = control.micros();
      this.times[stage] += now - this._last;
      this._last = now;
    }

    // up to the last lap
    public elapsed(): number {
      return this._last - this._start;
    }
  }

  // Runs the stages in order. Each one lives in its own file and only passes its
  // results on through its buffers:
  //
  //   per frame  Lighting.begin, ShadowPass.renderMaps
  //   per model  Lighting.addFaces, GeometryStage, Rasterizer -> GBuffer
  //   per frame  Lighting.apply, Lighting.resolve -> _frameBuf -> target
  export class Renderer {
    private _target: Image;
    private _frameBuf: Buffer;
    private _gbuffer: GBuffer;

    private _geometry: GeometryStage;
    private _raster: Rasterizer;
    private _lighting: Lighting;
    private _shadows: ShadowPass;
    private _timer: LapTimer;

    // scene traversal scratch, all empty between frames
    private _traverseStack: Object3D[] = [];
    private _models: Model[] = [];
    private _lights: Light[] = [];

    // master switch for shadows. when false, shadow lights still shine, but
    // nothing blocks them
    public shadows: boolean = true;

    // how many lights can have shadows at once. directional lights go first, in the
    // order they were added to the scene, then the spot and point lights closest to
    // the camera. any past the limit still shine, but nothing blocks them
    public maxShadowLights: number = 4;

    // debug view: draws triangle edges instead of filling them. there is no depth
    // test, but face culling still applies. textured models are drawn in colour 1
    public wireframe: boolean = false;
    public collectStats: boolean = false;
    public readonly stats: RendererStats;

    public constructor(target: Image) {
      this._target = target;
      this._frameBuf = control.createBuffer(target.width * target.height);
      this._gbuffer = new GBuffer(target.width, target.height);
      this._geometry = new GeometryStage();
      this._raster = new Rasterizer(this._gbuffer);
      this._lighting = new Lighting();
      this._shadows = new ShadowPass();
      this._timer = new LapTimer();
      this.stats = new RendererStats();
    }

    private _collect(scene: Scene) {
      // traverse the scene tree for models
      // order doesn't matter for models because of z buffer, but
      // ShadowPass.pickLights depends on it for lights
      const stack = this._traverseStack;
      const models = this._models;
      const lights = this._lights;
      // a throw in the middle of the last frame can leave models behind
      // (models.length = 0 compiles, but crashes the simulator)
      while (models.length > 0) {
        models.pop();
      }
      while (lights.length > 0) {
        lights.pop();
      }
      stack.push(scene);
      while (stack.length > 0) {
        const obj = stack.pop();
        if (!obj.visible) {
          continue;
        }
        if (obj instanceof Model) {
          models.push(obj);
        } else if (obj instanceof Light) {
          lights.push(obj);
        }
        for (const child of obj.children) {
          stack.push(child);
        }
      }
    }

    private _clear(scene: Scene) {
      if (scene.backgroundImage) {
        // compose on the target, which gets overwritten at the end of the frame
        // anyway, so every step is native and any image size works
        this._target.fill(scene.background);
        this._target.drawTransparentImage(scene.backgroundImage, 0, 0);
        this._target.getRows(0, this._frameBuf);
      } else {
        this._frameBuf.fill(scene.background);
      }
      this._gbuffer.clear();
    }

    // debug view of a light's shadow map, one pixel per texel, with its top left
    // at (x, y). draws nothing where the map is empty, and nothing at all if the
    // light has no map yet. call it after render, which overwrites its target. a
    // point light has six maps, side picks one and other lights ignore it
    public drawShadowMap(
      light: Light,
      target: Image,
      x: number,
      y: number,
      side: CubeSide = CubeSide.PositiveX,
    ) {
      const shadow = light._shadow;
      if (!shadow) return;
      const index = shadow._maps.length > 1 ? side : 0;
      ShadowPass.drawMap(shadow, index, target, x, y);
    }

    // the first shadow light's map as a new image. kept for tools/snapshots,
    // which also has to build against versions without drawShadowMap
    public _drawShadowMap(): Image {
      return this._shadows.debugImage();
    }

    public render(scene: Scene, camera: Camera) {
      // read once, so a frame is never half one mode and half the other
      const timed = this.collectStats;
      const wireframe = this.wireframe;

      const target = this._target;
      const width = target.width;
      const height = target.height;
      const geometry = this._geometry;
      const raster = this._raster;
      const lighting = this._lighting;
      const shadows = this._shadows;
      const timer = this._timer;
      let modelsCulled = 0;
      if (timed) timer.begin();

      //// frame setup
      scene.updateWorldMatrix();
      camera.updateMatrices(width, height);
      this._clear(scene);
      if (wireframe) {
        // lines go straight onto the target, so the background has to be there
        // before the first model
        target.setRows(0, this._frameBuf);
      }
      if (timed) timer.lap(Lap.Other);

      this._collect(scene);
      const models = this._models;
      const lights = this._lights;
      const shadowLights = shadows.pickLights(
        lights,
        this.shadows,
        this.maxShadowLights,
        camera,
      );
      const shadowsOn = shadowLights.length > 0 && !wireframe;
      lighting.begin();
      if (timed) timer.lap(Lap.ModelCollect);

      if (shadowsOn) {
        shadows.renderMaps(models, geometry, camera);
        if (timed) timer.lap(Lap.ShadowMap);
      }

      //// main pass
      geometry.resetCounts(); // leaves out the shadow map's triangles
      raster.resetCounts();
      const modelsVisible = models.length;
      for (const model of models) {
        raster.setMaterial(model);
        const culled = GeometryStage.definitelyOutsideFrustum(model, camera);
        if (timed) timer.lap(Lap.SetupAndMats);
        if (culled) {
          modelsCulled++;
          continue;
        }

        geometry.begin(model, camera, width, height, raster.needsUVs());
        if (timed) timer.lap(Lap.MVPs);

        // wireframe draws unshaded colours
        if (!wireframe) lighting.addFaces(model);
        if (timed) timer.lap(Lap.ShadeFaces);

        geometry.transform();
        if (timed) timer.lap(Lap.VertexTrans);
        geometry.clip();
        if (timed) timer.lap(Lap.TriangleClip);
        geometry.project();
        if (timed) timer.lap(Lap.Projection);

        if (wireframe) {
          raster.drawWireframe(geometry, target);
        } else {
          geometry.setup();
          raster.draw(geometry, lighting);
        }
        if (timed) timer.lap(Lap.Rasterize);
      }
      // don't keep removed models alive until the next frame
      while (models.length > 0) {
        models.pop();
      }
      if (timed) timer.lap(Lap.Other);

      //// screen passes
      if (!wireframe) {
        lighting.apply(
          lights,
          shadowLights,
          scene.ambient,
          camera,
          this._gbuffer,
        );
        lighting.resolve(this._gbuffer, this._frameBuf);
        if (timed) timer.lap(Lap.Resolve);
        target.setRows(0, this._frameBuf);
      }

      while (lights.length > 0) {
        lights.pop();
      }

      if (timed) {
        timer.lap(Lap.Other);
        this._writeStats(modelsVisible, modelsCulled);
      }
    }

    private _writeStats(modelsVisible: number, modelsCulled: number) {
      const s = this.stats;
      const times = this._timer.times;
      s.timeElapsed = this._timer.elapsed();
      s.timeModelCollect = times[Lap.ModelCollect];
      s.timeShadowMap = times[Lap.ShadowMap];
      s.timeResolve = times[Lap.Resolve];
      s.timeModelSetupAndMats = times[Lap.SetupAndMats];
      s.timeModelMVPs = times[Lap.MVPs];
      s.timeModelShadeFaces = times[Lap.ShadeFaces];
      s.timeModelVertexTrans = times[Lap.VertexTrans];
      s.timeModelTriangleClip = times[Lap.TriangleClip];
      s.timeModelProjection = times[Lap.Projection];
      s.timeModelRasterize = times[Lap.Rasterize];

      s.modelsVisible = modelsVisible;
      s.modelsRendered = modelsVisible - modelsCulled;
      s.modelsCulled = modelsCulled;

      const g = this._geometry;
      s.trianglesInput = g._trianglesInput;
      s.trianglesTrivialReject = g._trianglesTrivialReject;
      s.trianglesTrivialAccept = g._trianglesTrivialAccept;
      s.trianglesClipped = g._trianglesClipped;
      s.trianglesClippedAway = g._trianglesClippedAway;
      s.trianglesClipOutput = g._trianglesClipOutput;
      s.trianglesCulled = g._trianglesCulled;

      const r = this._raster;
      s.trianglesRasterized = r._trianglesRasterized;
      s.pixelsTested = r._pixelsTested;
      s.pixelsWritten = r._pixelsWritten;
    }
  }
}
