namespace C3D {
  const LIGHT_STRIDE = 5; // x, y, z, i(ntensity), shadow strength

  // Works out how bright each face is, and turns brightness into colour at the end
  // of the frame. In between, anything that changes a pixel's brightness only has
  // to change the G-buffer's level.
  export class Lighting {
    private _lightCount: number = 0;
    private _lightBuf: number[] = []; // LIGHT_STRIDE numbers per light
    private _lightTransformedBuf: number[] = []; // same as above but per model rotated into
    private _normalMat: Mat3;

    // shadow slot per light, or -1. a light with a slot also gets its share of the
    // level stored on its own, so shadows can take it away again
    private _lightSlotBuf: number[] = [];
    private _slotCount: number = 0;

    // results of shadeFaces, per original face
    public _faceLevelBuf: number[] = []; // level x 16
    // each shadow light's share of it, x 16. slot s of face i is at
    // i * _contribStride + s
    public _faceContribBuf: number[] = [];
    // the number of slots, but at least 1 because the rasterizer always writes one
    public _contribStride: number = 1;

    public constructor() {
      this._normalMat = new Mat3();
    }

    // once per frame. a light's place in shadowLights is its slot
    public begin(lights: Light[], shadowLights: DirectionalLight[]) {
      const lightBuf = this._lightBuf;
      this._lightCount = lights.length;
      this._slotCount = shadowLights.length;
      this._contribStride = shadowLights.length > 1 ? shadowLights.length : 1;
      for (let i = 0; i < lights.length; i++) {
        let slot = -1;
        let strength = 0;
        for (let s = 0; s < shadowLights.length; s++) {
          if (lights[i] == shadowLights[s]) {
            slot = s;
            strength = shadowLights[s].shadow.strength;
          }
        }
        this._lightSlotBuf[i] = slot;
        const e = lights[i].worldMatrix.e;
        const x = e[8];
        const y = e[9];
        const z = e[10];
        const len = Math.sqrt(x * x + y * y + z * z);
        const inv = len > 0 ? 1 / len : 0;
        const o = i * LIGHT_STRIDE;
        lightBuf[o] = x * inv;
        lightBuf[o + 1] = y * inv;
        lightBuf[o + 2] = z * inv;
        lightBuf[o + 3] = lights[i].intensity;
        lightBuf[o + 4] = strength;
      }
    }

    // once per model
    public shadeFaces(model: Model, ambient: number) {
      const faceCount = (model.mesh.indices.length / 3) | 0;
      const lightBuf = this._lightBuf;
      const lightTransformedBuf = this._lightTransformedBuf;
      const lightCount = this._lightCount;
      const levels = ShadeTable.global.levels;
      const faceLevelBuf = this._faceLevelBuf;
      const faceContribBuf = this._faceContribBuf;
      const toFixed = (levels - 1) * 16; // brightness 1.0 becomes this (112 for 8 levels)
      const lightSlotBuf = this._lightSlotBuf;
      const stride = this._contribStride;
      const receives = model.receiveShadow;

      if (model.material.shading == ShadingMode.Unlit) {
        for (let i = 0; i < faceCount; i++) {
          faceLevelBuf[i] = toFixed; // full brightness
        }
        // the lights add nothing, so there's nothing to remove
        for (let i = 0; i < faceCount * stride; i++) faceContribBuf[i] = 0;
        return;
      }
      if (this._slotCount == 0) {
        // the loops below only write slots that have a light
        for (let i = 0; i < faceCount; i++) faceContribBuf[i] = 0;
      }

      const m = model.worldMatrix.e;
      const sx2 = m[0] * m[0] + m[1] * m[1] + m[2] * m[2];
      const sy2 = m[4] * m[4] + m[5] * m[5] + m[6] * m[6];
      const sz2 = m[8] * m[8] + m[9] * m[9] + m[10] * m[10];
      const scale = Math.sqrt(sx2);
      const uniform =
        Math.abs(sx2 - sy2) < 1e-6 * sx2 && Math.abs(sx2 - sz2) < 1e-6 * sx2;
      if (uniform) {
        // rotate every light into the model's space
        for (let i = 0; i < lightCount; i++) {
          const o = i * LIGHT_STRIDE;
          const Lx = lightBuf[o];
          const Ly = lightBuf[o + 1];
          const Lz = lightBuf[o + 2];
          lightTransformedBuf[o] = (m[0] * Lx + m[1] * Ly + m[2] * Lz) / scale;
          lightTransformedBuf[o + 1] =
            (m[4] * Lx + m[5] * Ly + m[6] * Lz) / scale;
          lightTransformedBuf[o + 2] =
            (m[8] * Lx + m[9] * Ly + m[10] * Lz) / scale;
          lightTransformedBuf[o + 3] = lightBuf[o + 3];
          lightTransformedBuf[o + 4] = receives ? lightBuf[o + 4] : 0;
        }
      } else {
        // extractNormalMat writes nothing if a scale axis is 0, so don't leave the
        // last model's matrix in there
        this._normalMat.identity();
        model.worldMatrix.extractNormalMat(this._normalMat);
        const n = this._normalMat.e;
        // rotate every light into the model's space
        for (let i = 0; i < lightCount; i++) {
          const o = i * LIGHT_STRIDE;
          const Lx = lightBuf[o];
          const Ly = lightBuf[o + 1];
          const Lz = lightBuf[o + 2];
          lightTransformedBuf[o] = n[0] * Lx + n[1] * Ly + n[2] * Lz;
          lightTransformedBuf[o + 1] = n[3] * Lx + n[4] * Ly + n[5] * Lz;
          lightTransformedBuf[o + 2] = n[6] * Lx + n[7] * Ly + n[8] * Lz;
          lightTransformedBuf[o + 3] = lightBuf[o + 3];
          lightTransformedBuf[o + 4] = receives ? lightBuf[o + 4] : 0;
        }
      }

      const normals = model.mesh.faceNormals;

      if (uniform) {
        // for every face, sum up all the contributions
        for (let i = 0; i < faceCount; i++) {
          const nx = normals[i * 3];
          const ny = normals[i * 3 + 1];
          const nz = normals[i * 3 + 2];
          let b = ambient;
          for (let j = 0; j < lightCount; j++) {
            // faceNormal dotted with the light > 0, then add intensity
            const o = j * LIGHT_STRIDE;
            const dot =
              nx * lightTransformedBuf[o] +
              ny * lightTransformedBuf[o + 1] +
              nz * lightTransformedBuf[o + 2];

            let c = 0;
            if (dot > 0) {
              const add = dot * lightTransformedBuf[o + 3];
              b += add;
              c = add * lightTransformedBuf[o + 4];
            }
            const slot = lightSlotBuf[j];
            if (slot >= 0) {
              const cc = (c * toFixed + 0.5) | 0;
              faceContribBuf[i * stride + slot] = cc < 0 ? 0 : cc;
            }
          }
          // to fixed point. can be past full brightness, the resolve clamps that once
          // shadows have taken their share
          // not rounded here: the resolve rounds, and doing it twice shifts some
          // faces up a level
          const u = (b * toFixed) | 0;
          faceLevelBuf[i] = u < 0 ? 0 : u;
        }
      } else {
        const n = this._normalMat.e;
        // for every face, sum up all the contributions
        for (let i = 0; i < faceCount; i++) {
          const nx = normals[i * 3];
          const ny = normals[i * 3 + 1];
          const nz = normals[i * 3 + 2];
          const tx = n[0] * nx + n[3] * ny + n[6] * nz;
          const ty = n[1] * nx + n[4] * ny + n[7] * nz;
          const tz = n[2] * nx + n[5] * ny + n[8] * nz;
          const len = Math.sqrt(tx * tx + ty * ty + tz * tz);
          const invLen = len > 0 ? 1 / len : 0;
          let b = ambient;
          for (let j = 0; j < lightCount; j++) {
            // faceNormal dotted with the light > 0, then add intensity
            const o = j * LIGHT_STRIDE;
            const dot =
              nx * lightTransformedBuf[o] +
              ny * lightTransformedBuf[o + 1] +
              nz * lightTransformedBuf[o + 2];

            let c = 0;
            if (dot > 0) {
              const add = dot * invLen * lightTransformedBuf[o + 3];
              b += add;
              c = add * lightTransformedBuf[o + 4];
            }
            const slot = lightSlotBuf[j];
            if (slot >= 0) {
              const cc = (c * toFixed + 0.5) | 0;
              faceContribBuf[i * stride + slot] = cc < 0 ? 0 : cc;
            }
          }
          // to fixed point. can be past full brightness, the resolve clamps that once
          // shadows have taken their share
          // not rounded here: the resolve rounds, and doing it twice shifts some
          // faces up a level
          const u = (b * toFixed) | 0;
          faceLevelBuf[i] = u < 0 ? 0 : u;
        }
      }
    }

    // once per frame, after everything that changes level
    public resolve(gbuffer: GBuffer, frameBuf: Buffer) {
      const shadeTable = ShadeTable.global.table;
      const maxLevel = (shadeTable.length >> 4) - 1;
      const zBuf = gbuffer.depth;
      const baseBuf = gbuffer.color;
      const levelBuf = gbuffer.level;
      const count = gbuffer.width * gbuffer.height;
      for (let j = 0; j < count; j++) {
        // 2 = background, already in frameBuf
        if (zBuf[j] < 2) {
          let level = (levelBuf[j] + 8) >> 4; // undo the x16, rounded
          if (level > maxLevel) level = maxLevel;
          frameBuf[j] = shadeTable[(level << 4) | baseBuf[j]];
        }
      }
    }
  }
}
