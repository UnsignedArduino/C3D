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
      this.setRamp(0, [0]);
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
    type: LightType;
    intensity: number = 1;
    castShadow: boolean = false;
    // readonly shadow: LightShadow   // always present; the map is allocated on the first frame it's needed

    public constructor() {
      super();
    }
  }

  export class DirectionalLight extends Light {
    readonly shadow: DirectionalLightShadow;

    public constructor() {
      super();
      this.type = LightType.Directional;
      this.shadow = new DirectionalLightShadow();
    }
  }

  export class DirectionalLightShadow {
    public mapSize: number = 128;
    public bias: number = 0.002;
    public slopeBias: number = 1;
    public strength: number = 1;
    public readonly camera: OrthographicCamera;
    public _map: number[] = [];
    public _center: Vec3;

    public constructor() {
      this.camera = new OrthographicCamera(20, -30, 10);
      this._center = new Vec3();
      this.setBounds(this._center, 10);
    }

    // the sphere of the world that gets shadows
    public setBounds(center: Vec3, radius: number): void {
      this._center.copy(center);
      this.camera.height = 2 * radius;
      this.camera.near = -3 * radius;
      this.camera.far = radius;
    }

    public _updateCamera(light: Light): void {
      const e = this.camera.worldMatrix.copy(light.worldMatrix).e;
      e[12] = this._center.x;
      e[13] = this._center.y;
      e[14] = this._center.z;
      this.camera.updateMatrices(this.mapSize, this.mapSize);
    }
  }
}
