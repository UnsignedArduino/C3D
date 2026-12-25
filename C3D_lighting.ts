namespace C3D {
  // directional lights: x, y, z, i(ntensity), shadow strength
  const LIGHT_STRIDE = 5;

  // lights with a position and a range:
  //   x y z  direction towards the light, x y z  intensity  range
  //   cosine at the edge of the cone  1 / (cosine where the fade starts - that)
  //   shadow strength  direction again, x y z, which always stays in world space, or
  //   0 0 0 for a point light, whose shadow map doesn't have an axis
  const LOCAL_LIGHT_STRIDE = 14;

  // Added in _shadeLocal's inputs, because lights and faces are often at whole
  // coordinates. V8 keeps throwing away optimized code when it meets a whole number
  // where there usually isn't one (simulator-performance.md §1). Too small to see.
  const NUDGE_LIGHT = 1.3e-7;
  const NUDGE_FACE = 1.1e-8;
  const NEARLY_1 = 1 - 1.1e-9;

  // A spot or point light's contrib also holds a code for how quickly the face's
  // depth changes across the shadow map, which ShadowPass needs to know how much to forgive:
  //   contrib | (code << CONTRIB_BITS)
  // The slope is SHADOW_SLOPE_MIN * 2 ** (code / 4), rounded up. Together they stay
  // under 30 bits, so V8 still stores them as small integers.
  export const CONTRIB_BITS = 20;
  export const SHADOW_SLOPE_CODES = 64;
  export const SHADOW_SLOPE_MIN = 1 / 16;
  const INV_LN2 = 1 / Math.log(2);

  // Works out how bright each face is, and turns brightness into colour at the end
  // of the frame. In between, anything that changes a pixel's brightness only has
  // to change the G-buffer's level.
  export class Lighting {
    private _lightCount: number = 0; // directional only
    private _lightBuf: number[] = []; // LIGHT_STRIDE numbers per light
    private _lightTransformedBuf: number[] = []; // same as above but per model rotated into
    private _normalMat: Mat3;

    private _localLightCount: number = 0;
    private _localLightBuf: number[] = []; // LOCAL_LIGHT_STRIDE numbers per light
    // same layout, but in the model's space and only the lights that reach it
    private _localLightTransformedBuf: number[] = [];
    // shadow slot per light, or -1, for both of the above
    private _localLightSlotBuf: number[] = [];
    private _localLightTransformedSlotBuf: number[] = [];
    private _localSlotCount: number = 0;
    // brightness from all of them together, per original face
    private _faceLocalBuf: number[] = [];

    // shadow slot per light, or -1. a light with a slot also gets its share of the
    // level stored on its own, so shadows can take it away again
    private _lightSlotBuf: number[] = [];
    private _slotCount: number = 0;

    // results of shadeFaces, per original face
    public _faceLevelBuf: number[] = []; // level x 16
    // each shadow light's share of it, x 16. slot s of face i is at
    // i * _contribStride + s. spot and point lights have more in the top bits, see
    // CONTRIB_BITS
    public _faceContribBuf: number[] = [];
    // the number of slots, but at least 1 because the rasterizer always writes one
    public _contribStride: number = 1;

    public constructor() {
      this._normalMat = new Mat3();
    }

    // once per frame. a light's place in shadowLights is its slot
    public begin(lights: Light[], shadowLights: Light[]) {
      const lightBuf = this._lightBuf;
      let count = 0;
      this._localLightCount = 0;
      this._localSlotCount = 0;
      this._slotCount = shadowLights.length;
      this._contribStride = shadowLights.length > 1 ? shadowLights.length : 1;
      for (let i = 0; i < lights.length; i++) {
        let slot = -1;
        let strength = 0;
        for (let s = 0; s < shadowLights.length; s++) {
          if (lights[i] == shadowLights[s]) {
            slot = s;
            strength = shadowLights[s]._shadow.strength;
          }
        }
        if (lights[i].type == LightType.Spot) {
          this._addSpotLight(lights[i] as SpotLight, slot, strength);
          continue;
        }
        if (lights[i].type == LightType.Point) {
          // the cosine is at least -1, so every direction is well inside this cone
          const range = (lights[i] as PointLight).range;
          this._addLocalLight(lights[i], range, 0, 0, 1, -3, 1, slot, strength);
          continue;
        }
        this._lightSlotBuf[count] = slot;
        const e = lights[i].worldMatrix.e;
        const x = e[8];
        const y = e[9];
        const z = e[10];
        const len = Math.sqrt(x * x + y * y + z * z);
        const inv = len > 0 ? 1 / len : 0;
        const o = count * LIGHT_STRIDE;
        lightBuf[o] = x * inv;
        lightBuf[o + 1] = y * inv;
        lightBuf[o + 2] = z * inv;
        lightBuf[o + 3] = lights[i].intensity;
        lightBuf[o + 4] = strength;
        count++;
      }
      this._lightCount = count;
    }

    private _addSpotLight(light: SpotLight, slot: number, strength: number) {
      const e = light.worldMatrix.e;
      const x = e[8];
      const y = e[9];
      const z = e[10];
      const len = Math.sqrt(x * x + y * y + z * z);
      const inv = len > 0 ? 1 / len : 0;
      const angle = Math.max(0, Math.min(Math.PI, light.angle));
      const penumbra = Math.max(0, Math.min(1, light.penumbra));
      const outer = Math.cos(angle);
      const inner = Math.cos(angle * (1 - penumbra));
      this._addLocalLight(
        light,
        light.range,
        x * inv,
        y * inv,
        z * inv,
        outer,
        inner > outer ? 1 / (inner - outer) : 1e10, // hard edge
        slot,
        strength,
      );
    }

    // x, y, z is the direction towards the light. see LOCAL_LIGHT_STRIDE for the rest
    private _addLocalLight(
      light: Light,
      range: number,
      x: number,
      y: number,
      z: number,
      outer: number,
      invFade: number,
      slot: number,
      strength: number,
    ) {
      if (range <= 0) return;
      const buf = this._localLightBuf;
      const e = light.worldMatrix.e;
      const o = this._localLightCount * LOCAL_LIGHT_STRIDE;
      buf[o] = e[12];
      buf[o + 1] = e[13];
      buf[o + 2] = e[14];
      buf[o + 3] = x;
      buf[o + 4] = y;
      buf[o + 5] = z;
      buf[o + 6] = light.intensity;
      buf[o + 7] = range;
      buf[o + 8] = outer;
      buf[o + 9] = invFade;
      buf[o + 10] = strength;
      const hasAxis = light.type == LightType.Point ? 0 : 1;
      buf[o + 11] = x * hasAxis;
      buf[o + 12] = y * hasAxis;
      buf[o + 13] = z * hasAxis;
      this._localLightSlotBuf[this._localLightCount] = slot;
      if (slot >= 0) this._localSlotCount++;
      this._localLightCount++;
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
      if (this._slotCount == 0 || this._localSlotCount > 0) {
        // the loops below only write slots that have a directional light, and
        // _shadeLocal only where its light reaches
        for (let i = 0; i < faceCount * stride; i++) faceContribBuf[i] = 0;
      }

      const hasLocal =
        this._localLightCount > 0 && this._shadeLocal(model, toFixed);
      const faceLocalBuf = this._faceLocalBuf;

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
          let b = hasLocal ? ambient + faceLocalBuf[i] : ambient;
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
          let b = hasLocal ? ambient + faceLocalBuf[i] : ambient;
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

    // adds up the lights with a position for every face, into _faceLocalBuf. false
    // if none of them reach the model, which leaves the buffer as it was. a pass of
    // its own so that scenes with only directional lights don't pay for it. also
    // writes the slots of the ones with shadows, which have to be 0 before
    private _shadeLocal(model: Model, toFixed: number): boolean {
      const count = this._cullLocalLights(model);
      if (count == 0) return false;

      const lights = this._localLightTransformedBuf;
      const slots = this._localLightTransformedSlotBuf;
      const faceContribBuf = this._faceContribBuf;
      const stride = this._contribStride;
      const faceLocalBuf = this._faceLocalBuf;
      const positions = model.mesh.positions;
      const indices = model.mesh.indices;
      const normals = model.mesh.faceNormals;
      const faceCount = (indices.length / 3) | 0;
      const n = this._normalMat.e; // from _cullLocalLights

      // everything stays in the model's space, where the world length of a vector v
      // is sqrt(v . Gv), with G = transpose(M) * M. that's exact for any scale
      const m = model.worldMatrix.e;
      const gxx = m[0] * m[0] + m[1] * m[1] + m[2] * m[2];
      const gyy = m[4] * m[4] + m[5] * m[5] + m[6] * m[6];
      const gzz = m[8] * m[8] + m[9] * m[9] + m[10] * m[10];
      const gxy = 2 * (m[0] * m[4] + m[1] * m[5] + m[2] * m[6]);
      const gxz = 2 * (m[0] * m[8] + m[1] * m[9] + m[2] * m[10]);
      const gyz = 2 * (m[4] * m[8] + m[5] * m[9] + m[6] * m[10]);

      for (let i = 0; i < faceCount; i++) {
        const f = i * 3;
        const nx = normals[f];
        const ny = normals[f + 1];
        const nz = normals[f + 2];
        const a = indices[f] * 3;
        const b = indices[f + 1] * 3;
        const c = indices[f + 2] * 3;
        const cx =
          (positions[a] + positions[b] + positions[c]) / 3 + NUDGE_FACE;
        const cy =
          (positions[a + 1] + positions[b + 1] + positions[c + 1]) / 3 +
          NUDGE_FACE;
        const cz =
          (positions[a + 2] + positions[b + 2] + positions[c + 2]) / 3 +
          NUDGE_FACE;
        let sum = 0;
        // the world space normal and 1 / its length, once there's a use for them
        let tx = 0;
        let ty = 0;
        let tz = 0;
        let invLen = -1;
        for (let j = 0; j < count; j++) {
          const o = j * LOCAL_LIGHT_STRIDE;
          const vx = lights[o] - cx;
          const vy = lights[o + 1] - cy;
          const vz = lights[o + 2] - cz;
          // same as the dot product of the world space vectors, as long as the
          // normal went through the normal matrix without being normalized
          const dot = nx * vx + ny * vy + nz * vz;
          if (dot <= 0) continue; // faces away
          const range = lights[o + 7];
          const distSq =
            vx * (gxx * vx + gxy * vy + gxz * vz) +
            vy * (gyy * vy + gyz * vz) +
            gzz * vz * vz;
          if (distSq >= range * range || distSq <= 0) continue;
          const dist = Math.sqrt(distSq);
          // distance along the light's axis
          const axial =
            lights[o + 3] * vx + lights[o + 4] * vy + lights[o + 5] * vz;
          let cone = (axial / dist - lights[o + 8]) * lights[o + 9];
          if (cone <= 0) continue;
          if (cone > 1) cone = NEARLY_1;
          if (invLen < 0) {
            tx = n[0] * nx + n[3] * ny + n[6] * nz;
            ty = n[1] * nx + n[4] * ny + n[7] * nz;
            tz = n[2] * nx + n[5] * ny + n[8] * nz;
            const len = Math.sqrt(tx * tx + ty * ty + tz * tz);
            invLen = len > 0 ? NEARLY_1 / len : 0;
          }
          // how far the light is from the face's plane
          const height = dot * invLen;
          const add =
            (height / dist) * cone * (1 - dist / range) * lights[o + 6];
          sum += add;

          const slot = slots[j];
          if (slot < 0) continue;
          let contrib = (add * lights[o + 10] * toFixed + 0.5) | 0;
          if (contrib <= 0) continue;
          if (contrib >= 1 << CONTRIB_BITS) contrib = (1 << CONTRIB_BITS) - 1;
          // on the map, 1 / depth is linear across a flat face, and changes by
          // sin / height per unit of tan, with sin from the angle between the
          // normal and the light's axis. x range, so that it has no unit. a point
          // light's maps face six ways and one face can be on several, so it has no
          // axis and sin comes out as 1, the most it can be
          const facing =
            (tx * lights[o + 11] +
              ty * lights[o + 12] +
              tz * lights[o + 13] +
              NUDGE_FACE) *
            invLen;
          const sinSq = 1 - facing * facing;
          let slope = sinSq > 0 ? (Math.sqrt(sinSq) * range) / height : 0;
          // steeper than 10 texels of depth per texel isn't worth forgiving. only a
          // point light has a cone wider than -1
          const steepest = (10 * range) / (lights[o + 8] < -1 ? dist : axial);
          if (slope > steepest) slope = steepest;
          let code = 0;
          if (slope > SHADOW_SLOPE_MIN) {
            code = Math.ceil(4 * Math.log(slope / SHADOW_SLOPE_MIN) * INV_LN2);
            if (code >= SHADOW_SLOPE_CODES) code = SHADOW_SLOPE_CODES - 1;
          }
          faceContribBuf[i * stride + slot] = contrib | (code << CONTRIB_BITS);
        }
        faceLocalBuf[i] = sum;
      }
      return true;
    }

    // moves the lights that reach the model's bounding sphere into its space.
    // returns how many, and leaves the model's normal matrix in _normalMat if any
    private _cullLocalLights(model: Model): number {
      const buf = this._localLightBuf;
      const out = this._localLightTransformedBuf;
      const lightCount = this._localLightCount;
      const world = model.worldMatrix;
      const m = world.e;
      const n = this._normalMat.e;
      const radius = model.mesh.boundingRadius * world.maxScaleOnAxis();
      let count = 0;
      for (let i = 0; i < lightCount; i++) {
        const o = i * LOCAL_LIGHT_STRIDE;
        const x = buf[o] - m[12];
        const y = buf[o + 1] - m[13];
        const z = buf[o + 2] - m[14];
        const reach = buf[o + 7] + radius;
        if (x * x + y * y + z * z >= reach * reach) continue;
        if (count == 0) {
          // extractNormalMat writes nothing if a scale axis is 0
          this._normalMat.identity();
          world.extractNormalMat(this._normalMat);
        }
        const t = count * LOCAL_LIGHT_STRIDE;
        // the inverse of the world matrix is the normal matrix transposed
        out[t] = n[0] * x + n[1] * y + n[2] * z + NUDGE_LIGHT;
        out[t + 1] = n[3] * x + n[4] * y + n[5] * z + NUDGE_LIGHT;
        out[t + 2] = n[6] * x + n[7] * y + n[8] * z + NUDGE_LIGHT;
        // and a direction dotted with world space vectors takes the world matrix
        // transposed, to be dotted with the model's instead
        const dx = buf[o + 3];
        const dy = buf[o + 4];
        const dz = buf[o + 5];
        out[t + 3] = m[0] * dx + m[1] * dy + m[2] * dz;
        out[t + 4] = m[4] * dx + m[5] * dy + m[6] * dz;
        out[t + 5] = m[8] * dx + m[9] * dy + m[10] * dz;
        out[t + 6] = buf[o + 6];
        out[t + 7] = buf[o + 7];
        out[t + 8] = buf[o + 8];
        out[t + 9] = buf[o + 9];
        out[t + 10] = model.receiveShadow ? buf[o + 10] : 0;
        out[t + 11] = dx;
        out[t + 12] = dy;
        out[t + 13] = dz;
        this._localLightTransformedSlotBuf[count] = this._localLightSlotBuf[i];
        count++;
      }
      return count;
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
