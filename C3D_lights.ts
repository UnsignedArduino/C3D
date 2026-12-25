namespace C3D {
  export class ShadeTable {
    public readonly levels: number;
    public readonly table: Buffer;

    // between 2 and 16
    public constructor(levels: number = 8) {
      this.levels = levels;
      this.table = control.createBuffer(this.levels * 16);
      this.resetToDefault();
    }

    public setRamp(color: number, ramp: number[]) {
      const last = ramp.length - 1;
      for (let l = 0; l < this.levels; l++) {
        const r = Math.round((l * last) / (this.levels - 1));
        this.table[(l << 4) | color] = ramp[r];
      }
    }

    public resetToDefault() {
      // shade table copied from https://github.com/WoofWoofCodes/lanterns
      this.setRamp(0, [0]); // transparent, never shaded
      this.setRamp(1, [15, 12, 11, 13, 1]);
      this.setRamp(2, [15, 10, 2]);
      this.setRamp(3, [15, 12, 11, 3]);
      this.setRamp(4, [15, 12, 14, 4]);
      this.setRamp(5, [15, 12, 14, 4, 5]);
      this.setRamp(6, [15, 12, 8, 6]);
      this.setRamp(7, [15, 12, 8, 6, 7]);
      this.setRamp(8, [15, 12, 8]);
      this.setRamp(9, [15, 12, 8, 6, 9]);
      this.setRamp(10, [15, 12, 11, 10]);
      this.setRamp(11, [15, 12, 11]);
      this.setRamp(12, [15, 12]);
      this.setRamp(13, [15, 12, 11, 13]);
      this.setRamp(14, [15, 12, 14]);
      this.setRamp(15, [15]);
    }

    // // To see
    // const test = sprites.create(img`0`, SpriteKind.Player);
    // const g = C3D.ShadeTable.global;
    // const i = g._renderToImage();
    // test.sayText(`${i.width}x${i.height}`);
    // test.setImage(i);
    public _renderToImage(): Image {
      const preview = image.create(this.levels, 16);
      preview.setRows(0, this.table);
      return preview;
    }

    static _global: ShadeTable;

    static get global(): ShadeTable {
      if (!ShadeTable._global) {
        ShadeTable._global = new C3D.ShadeTable();
      }
      return ShadeTable._global;
    }
  }

  export enum ShadingMode {
    Unlit,
    Flat,
    Gouraud,
    // Phong is not planned
  }

  export enum LightType {
    Directional,
    Spot,
    Point,
  }

  export class Light extends Object3D {
    public type: LightType;
    public intensity: number = 1;
    public castShadow: boolean = false;
    // cannot redeclare fields in STS
    // public readonly shadow: LightShadow; // always present; the map is allocated on the first frame it's needed
    // so this is the same object as the subclass's shadow, for code that takes any light
    public _shadow: LightShadow = null;

    public constructor() {
      super();
    }
  }

  export class DirectionalLight extends Light {
    public readonly shadow: DirectionalLightShadow;

    public constructor() {
      super();
      this.type = LightType.Directional;
      this.shadow = new DirectionalLightShadow();
      this._shadow = this.shadow;
    }
  }

  // shines along its local -Z, aim it with lookAt. each face gets one brightness,
  // worked out at its middle, so split large faces near one into smaller ones
  export class SpotLight extends Light {
    public readonly shadow: SpotLightShadow;
    // fades linearly, down to nothing at this distance
    public range: number = 10;
    // from the middle of the cone to its edge, in radians
    public angle: number = 0.6;
    // 0 to 1, how much of the cone fades out towards its edge. 0 is a hard edge
    public penumbra: number = 0.2;

    public constructor() {
      super();
      this.type = LightType.Spot;
      this.shadow = new SpotLightShadow();
      this._shadow = this.shadow;
    }
  }

  // shines the same in every direction, so only its position matters. like a spot
  // light, each face gets one brightness. a model around the light, like a bulb, needs
  // castShadow = false or it blocks all of it
  export class PointLight extends Light {
    public readonly shadow: PointLightShadow;
    // fades linearly, down to nothing at this distance
    public range: number = 10;

    public constructor() {
      super();
      this.type = LightType.Point;
      this.shadow = new PointLightShadow();
      this._shadow = this.shadow;
    }
  }

  export enum ShadowUpdate {
    EveryFrame,
    OnChange,
    Manual,
  }

  export enum ShadowFit {
    View, // follow the view camera
    Fixed, // stay on the sphere given to setBounds
  }

  // the sides of a point light's shadow map, by the direction they face
  export enum CubeSide {
    PositiveX,
    NegativeX,
    PositiveY,
    NegativeY,
    PositiveZ,
    NegativeZ,
  }

  // the scene's depth as one camera sees it, and what it was drawn with for OnChange.
  // internal, LightShadow has the settings
  export class ShadowMap {
    public readonly camera: Camera;
    // NDC depth, 1e10 where there's nothing. the texel at (x, y) is at x * size + y
    public readonly depths: number[] = [];
    private _drawnStamps: number[] = [];
    private _drawnMeshes: Mesh[] = [];
    private _drawnCulls: CullMode[] = [];
    private _drawnViewProjection: number[] = [];
    private _drawnBias: number;
    private _drawnSlopeBias: number;

    public constructor(camera: Camera) {
      this.camera = camera;
    }

    // whether anything that affects the map is different from the last call
    public checkAndSnapshotDrawn(
      casters: Model[],
      bias: number,
      slopeBias: number,
    ): boolean {
      let changed = false;
      const drawnStamps = this._drawnStamps;
      const drawnMeshes = this._drawnMeshes;
      const drawnCulls = this._drawnCulls;
      const drawnViewProjection = this._drawnViewProjection;

      for (let i = 0; i < casters.length; i++) {
        const caster = casters[i];
        if (
          drawnStamps[i] !== caster._worldStamp ||
          drawnMeshes[i] !== caster.mesh ||
          drawnCulls[i] !== caster.material.cull
        ) {
          drawnStamps[i] = caster._worldStamp;
          drawnMeshes[i] = caster.mesh;
          drawnCulls[i] = caster.material.cull;
          changed = true;
        }
      }
      while (drawnStamps.length > casters.length) {
        drawnStamps.pop();
        drawnMeshes.pop();
        drawnCulls.pop();
        changed = true;
      }

      const e = this.camera.viewProjectionMatrix.e;
      for (let i = 0; i < 16; i++) {
        if (drawnViewProjection[i] !== e[i]) {
          drawnViewProjection[i] = e[i];
          changed = true;
        }
      }

      if (this._drawnBias != bias) {
        this._drawnBias = bias;
        changed = true;
      }
      if (this._drawnSlopeBias != slopeBias) {
        this._drawnSlopeBias = slopeBias;
        changed = true;
      }

      return changed;
    }
  }

  export class LightShadow {
    public mapSize: number = 128;
    // in halves of the distance between the light camera's near and far
    public bias: number = 0.002;
    public slopeBias: number = 1;
    public strength: number = 1;

    public update: ShadowUpdate = ShadowUpdate.OnChange;
    // re-render once on the next frame, in any mode. OnChange needs this after
    // editing a mesh's arrays in place, which it can't detect
    public needsUpdate: boolean = false;

    // one, or six for a point light, in CubeSide's order
    public readonly _maps: ShadowMap[] = [];
    // mapSize the last time all of them were up to date, undefined before that
    public _drawnMapSize: number;

    public constructor() {}

    // moves the cameras to where the maps should be drawn from. view is the camera
    // being rendered, with up to date matrices
    public _updateCameras(light: Light, view: Camera): void {}
  }

  export class DirectionalLightShadow extends LightShadow {
    public readonly camera: OrthographicCamera;
    // View moves the map with the view camera, so under OnChange it's redrawn
    // whenever that turns or moves by more than about a texel. Fixed isn't
    public fit: ShadowFit = ShadowFit.View;
    // View fit: how far from the view camera shadows reach. the map is stretched
    // over all of it, so shorter means sharper
    public distance: number = 30;
    public _center: Vec3;
    public _radius: number = 10;

    public constructor() {
      super();
      this.camera = new OrthographicCamera(20, -30, 10);
      this._maps.push(new ShadowMap(this.camera));
      this._center = new Vec3();
    }

    // the sphere of the world that gets shadows. sets fit to Fixed
    public setBounds(center: Vec3, radius: number): void {
      this._center.copy(center);
      this._radius = radius;
      this.fit = ShadowFit.Fixed;
    }

    public _updateCameras(light: Light, view: Camera): void {
      this.camera.worldMatrix.copy(light.worldMatrix);
      if (this.fit == ShadowFit.View) {
        this._fitToView(view);
      } else {
        const center = this._center;
        this._placeCamera(center.x, center.y, center.z, this._radius);
      }
    }

    private _placeCamera(x: number, y: number, z: number, radius: number) {
      const camera = this.camera;
      const e = camera.worldMatrix.e;
      e[12] = x;
      e[13] = y;
      e[14] = z;
      camera.height = 2 * radius;
      // extra room towards the light, for casters outside the sphere
      camera.near = -3 * radius;
      camera.far = radius;
      camera.updateMatrices(this.mapSize, this.mapSize);
    }

    // cover the view frustum from near to distance with a sphere. unlike a tight
    // box, its size doesn't change as the camera turns, so texels don't either
    private _fitToView(view: Camera) {
      const near = view.near;
      let end = this.distance < view.far ? this.distance : view.far;
      if (end < near) end = near;

      // depth of the smallest sphere's centre, and its radius
      const p = view.projectionMatrix.e;
      const halfW = 1 / p[0];
      const halfH = 1 / p[5];
      const corner2 = halfW * halfW + halfH * halfH;
      let depth = (near + end) / 2;
      let radius = 0;
      if (p[11] != 0) {
        // perspective: halfW and halfH are per unit of depth. equally far from the
        // near and far corners, unless that's past the far plane
        depth *= 1 + corner2;
        if (depth > end) depth = end;
        radius = Math.sqrt((end - depth) * (end - depth) + corner2 * end * end);
      } else {
        radius = Math.sqrt((end - depth) * (end - depth) + corner2);
      }
      // snapping moves the box by up to half a texel
      const size = this.mapSize;
      radius *= 1 + 2 / size;

      const w = view.worldMatrix.e;
      const v = view.viewMatrix.e;
      const x = w[12] - v[2] * depth;
      const y = w[13] - v[6] * depth;
      const z = w[14] - v[10] * depth;

      // only move in whole texels along the light's axes, or shadow edges would
      // shimmer as the camera moves. depth is snapped too, so that small moves
      // leave the matrix, and with it the map, exactly as it was
      this._placeCamera(x, y, z, radius); // for the light's axes
      const l = this.camera.viewMatrix.e;
      const texel = (2 * radius) / size;
      const right =
        Math.round((l[0] * x + l[4] * y + l[8] * z) / texel) * texel;
      const up = Math.round((l[1] * x + l[5] * y + l[9] * z) / texel) * texel;
      const back =
        Math.round((l[2] * x + l[6] * y + l[10] * z) / texel) * texel;
      this._placeCamera(
        l[0] * right + l[1] * up + l[2] * back,
        l[4] * right + l[5] * up + l[6] * back,
        l[8] * right + l[9] * up + l[10] * back,
        radius,
      );
    }
  }

  // the map covers the light's cone, out to its range. anything outside it doesn't
  // get shadows
  export class SpotLightShadow extends LightShadow {
    public readonly camera: PerspectiveCamera;

    public constructor() {
      super();
      this.camera = new PerspectiveCamera(70, 0.1, 10);
      this._maps.push(new ShadowMap(this.camera));
    }

    public _updateCameras(light: Light, view: Camera): void {
      const spot = light as SpotLight;
      const camera = this.camera;
      camera.worldMatrix.copy(spot.worldMatrix);
      camera.near = Math.min(0.1, spot.range / 100);
      camera.far = spot.range;
      // a flat map can't cover half the world, and stretches a lot before that
      camera.fovY = 2 * Math.max(0.01, Math.min(1.4, spot.angle));
      camera.updateMatrices(this.mapSize, this.mapSize);
    }
  }

  // a cube map: one square map per side, each covering 90 degrees, so shadows work in
  // every direction. the sides line up with the world's axes, so turning the light
  // doesn't redraw them, and OnChange only redraws the ones that see a change
  export class PointLightShadow extends LightShadow {
    // in CubeSide's order
    public readonly cameras: PerspectiveCamera[] = [];

    public constructor() {
      super();
      this.mapSize = 64; // six of these are 1.5 times the texels of a 128 map
      // the way each camera's right and up point. upright, except for the two that
      // look straight up and down. ShadowPass._applyPoint has to match
      this._addSide(0, 0, 1, 0, 1, 0);
      this._addSide(0, 0, -1, 0, 1, 0);
      this._addSide(1, 0, 0, 0, 0, 1);
      this._addSide(1, 0, 0, 0, 0, -1);
      this._addSide(-1, 0, 0, 0, 1, 0);
      this._addSide(1, 0, 0, 0, 1, 0);
    }

    private _addSide(
      rx: number,
      ry: number,
      rz: number,
      ux: number,
      uy: number,
      uz: number,
    ) {
      const camera = new PerspectiveCamera(90, 0.1, 10);
      const e = camera.worldMatrix.e;
      e[0] = rx;
      e[1] = ry;
      e[2] = rz;
      e[4] = ux;
      e[5] = uy;
      e[6] = uz;
      // backwards is right x up
      e[8] = ry * uz - rz * uy;
      e[9] = rz * ux - rx * uz;
      e[10] = rx * uy - ry * ux;
      this.cameras.push(camera);
      this._maps.push(new ShadowMap(camera));
    }

    public _updateCameras(light: Light, view: Camera): void {
      const range = (light as PointLight).range;
      const from = light.worldMatrix.e;
      for (const camera of this.cameras) {
        const e = camera.worldMatrix.e;
        e[12] = from[12];
        e[13] = from[13];
        e[14] = from[14];
        camera.near = Math.min(0.1, range / 100);
        camera.far = range;
        camera.updateMatrices(this.mapSize, this.mapSize);
      }
    }
  }
}
