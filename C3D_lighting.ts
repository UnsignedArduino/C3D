namespace C3D {
  const FACE_STRIDE = 4; // world normal x, y, z, then 1 if it receives shadows
  // whole numbers make V8 throw away optimized code (simulator-performance.md §1)
  const NUDGE = 1.1e-8;

  // Works out how bright every pixel is once everything is drawn, then turns
  // brightness into colour.
  //   per model  addFaces remembers which way every face points, in world space
  //   per frame  apply starts every pixel at ambient, then each light adds its share
  //              to the pixels it reaches. a blocked light just doesn't add.
  //              suns without a shadow are added up per face along with ambient,
  //              and if there's no other light, resolve reads that directly
  export class Lighting {
    public _faceBuf: number[] = []; // see FACE_STRIDE. face 0 means unlit
    public _faceCount: number = 1;
    public _firstFace: number = 0; // of the current model, or -1 if it's unlit
    // by face, the light it has before the per pixel passes
    private _faceLevels: number[] = [];
    // whether gbuffer.level was filled this frame, for lights that differ per pixel
    private _perPixel: boolean;
    private _normalMat: Mat3;
    private _pixelToWorld: Mat4;
    private _toMap: Mat4;
    private _scratch: Mat4;

    public constructor() {
      this._normalMat = new Mat3();
      this._pixelToWorld = new Mat4();
      this._toMap = new Mat4();
      this._scratch = new Mat4();
    }

    public begin() {
      this._faceCount = 1;
    }

    // once per model
    public addFaces(model: Model) {
      if (model.material.shading == ShadingMode.Unlit) {
        this._firstFace = -1;
        return;
      }
      this._firstFace = this._faceCount;
      this._normalMat.identity();
      model.worldMatrix.extractNormalMat(this._normalMat);
      const n = this._normalMat.e;
      const normals = model.mesh.faceNormals;
      const out = this._faceBuf;
      const receives = model.receiveShadow ? 1 : 0;
      const count = (model.mesh.indices.length / 3) | 0;
      let o = this._faceCount * FACE_STRIDE;
      while (out.length < o) out.push(0.5);
      for (let i = 0; i < count; i++) {
        const nx = normals[i * 3];
        const ny = normals[i * 3 + 1];
        const nz = normals[i * 3 + 2];
        const x = n[0] * nx + n[3] * ny + n[6] * nz;
        const y = n[1] * nx + n[4] * ny + n[7] * nz;
        const z = n[2] * nx + n[5] * ny + n[8] * nz;
        const len = Math.sqrt(x * x + y * y + z * z);
        const inv = len > 0 ? 1 / len : 0;
        out[o] = x * inv + NUDGE;
        out[o + 1] = y * inv + NUDGE;
        out[o + 2] = z * inv + NUDGE;
        out[o + 3] = receives;
        o += FACE_STRIDE;
      }
      this._faceCount += count;
    }

    // once per frame, after everything is drawn
    public apply(
      lights: Light[],
      shadowLights: Light[],
      ambient: number,
      camera: Camera,
      gbuffer: GBuffer,
    ) {
      this._addFaceLevels(lights, shadowLights, ambient);
      this._perPixel = false;
      for (const light of lights) {
        const shadowed = shadowLights.indexOf(light) >= 0;
        // already in the face levels
        if (light.type == LightType.Directional && !shadowed) continue;
        if (!this._perPixel) {
          this._perPixel = true;
          this._fillLevels(gbuffer);
          this._updatePixelToWorld(camera, gbuffer);
        }
        // a point light has six maps, so _addPoint finds its own way to them
        if (shadowed && light.type != LightType.Point) {
          this._updateToMap(light._shadow);
        }
        if (light.type == LightType.Point) {
          this._addPoint(light as PointLight, shadowed, gbuffer);
        } else if (light.type == LightType.Spot) {
          this._addSpot(light as SpotLight, shadowed, gbuffer);
        } else {
          this._addDirectionalWithShadow(light as DirectionalLight, gbuffer);
        }
      }
    }

    // ambient, and the suns without a shadow. they light all of a face the same, so
    // that's worked out once per face and every pixel copies it
    private _addFaceLevels(
      lights: Light[],
      shadowLights: Light[],
      ambient: number,
    ) {
      const full = (ShadeTable.global.levels - 1) * 16;
      const base = Math.max(0, (ambient * full) | 0);
      const faces = this._faceBuf;
      const faceCount = this._faceCount;
      const faceLevels = this._faceLevels;
      // never shrinks, because background pixels keep face ids from older frames
      while (faceLevels.length < faceCount) faceLevels.push(0);
      faceLevels[0] = full; // unlit
      for (let i = 1; i < faceCount; i++) faceLevels[i] = base;

      for (const light of lights) {
        if (light.type != LightType.Directional) continue;
        if (shadowLights.indexOf(light) >= 0) continue;
        const l = light.worldMatrix.e;
        const inv = 1 / Math.sqrt(l[8] * l[8] + l[9] * l[9] + l[10] * l[10]);
        const lx = l[8] * inv,
          ly = l[9] * inv,
          lz = l[10] * inv;
        const scale = light.intensity * full;
        for (let i = 1; i < faceCount; i++) {
          const f = i * FACE_STRIDE;
          const facing = faces[f] * lx + faces[f + 1] * ly + faces[f + 2] * lz;
          if (facing > 0) faceLevels[i] += (facing * scale + 0.5) | 0;
        }
      }
    }

    // every pixel starts at its face's level
    private _fillLevels(gbuffer: GBuffer) {
      const faceLevels = this._faceLevels;
      const level = gbuffer.level;
      const faceId = gbuffer.faceId;
      const count = gbuffer.width * gbuffer.height;
      for (let j = 0; j < count; j++) level[j] = faceLevels[faceId[j]];
    }

    // pixel and depth -> world, before the divide by w
    private _updatePixelToWorld(camera: Camera, gbuffer: GBuffer) {
      const s = this._scratch;
      s.identity();
      s.e[0] = 2 / gbuffer.width;
      s.e[12] = 1 / gbuffer.width - 1;
      s.e[5] = -2 / gbuffer.height;
      s.e[13] = 1 - 1 / gbuffer.height;
      const m = this._pixelToWorld;
      m.copy(camera.viewProjectionMatrix).invert();
      m.multiplyThisWithB(s);
    }

    // world -> texel and depth on the shadow map, before the divide by w
    private _updateToMap(shadow: LightShadow) {
      const s = this._scratch;
      const half = shadow.mapSize / 2;
      s.identity();
      s.e[0] = half;
      s.e[12] = half;
      s.e[5] = -half;
      s.e[13] = half; // minus above: a map's y points down
      // from where the map was drawn, which Manual can leave behind
      const camera = shadow._maps[0].camera;
      this._toMap.multiplyAWithB(s, camera.viewProjectionMatrix);
    }

    private _addDirectionalWithShadow(
      light: DirectionalLight,
      gbuffer: GBuffer,
    ) {
      const l = light.worldMatrix.e;
      const inv = 1 / Math.sqrt(l[8] * l[8] + l[9] * l[9] + l[10] * l[10]);
      const lx = l[8] * inv,
        ly = l[9] * inv,
        lz = l[10] * inv;
      const scale = light.intensity * (ShadeTable.global.levels - 1) * 16;
      const zBuf = gbuffer.depth;
      const levelBuf = gbuffer.level;
      const faceId = gbuffer.faceId;
      const faces = this._faceBuf;
      const width = gbuffer.width;
      const height = gbuffer.height;

      const shadow = light.shadow;
      const map = shadow._maps[0].depths;
      const size = shadow.mapSize;
      // what still gets through a shadow. never exactly 0, see NUDGE
      const passes = 1 - shadow.strength + NUDGE;
      const cam = shadow.camera;
      const texelDepth = ((cam.height / size) * 2) / (cam.far - cam.near);

      // pixel -> world -> map, as one matrix
      const e = this._scratch
        .copy(this._toMap)
        .multiplyThisWithB(this._pixelToWorld).e;
      const m00 = e[0],
        m10 = e[1],
        m20 = e[2],
        m30 = e[3];
      const m01 = e[4],
        m11 = e[5],
        m21 = e[6],
        m31 = e[7];
      const m02 = e[8],
        m12 = e[9],
        m22 = e[10],
        m32 = e[11];
      const m03 = e[12],
        m13 = e[13],
        m23 = e[14],
        m33 = e[15];

      let j = -1;
      for (let x = 0; x < width; x++) {
        const cx = m00 * x + m03,
          cy = m10 * x + m13,
          cz = m20 * x + m23,
          cw = m30 * x + m33;
        for (let y = 0; y < height; y++) {
          j++;
          const z = zBuf[j];
          if (z >= 2) continue; // background
          const f = faceId[j] * FACE_STRIDE;
          if (f == 0) continue; // unlit
          const facing = faces[f] * lx + faces[f + 1] * ly + faces[f + 2] * lz;
          if (facing <= 0) continue; // faces away
          let add = facing * scale;

          if (faces[f + 3] > 0) {
            const invW = 1 / (cw + m31 * y + m32 * z);
            const tx = (cx + m01 * y + m02 * z) * invW;
            const ty = (cy + m11 * y + m12 * z) * invW;
            if (tx >= 0 && tx < size && ty >= 0 && ty < size) {
              // steeper faces cover more depth per texel
              let tan = Math.sqrt(1.0000001 - facing * facing) / facing;
              if (tan > 10) tan = 10.0000001;
              const depth = (cz + m21 * y + m22 * z) * invW - texelDepth * tan;
              if (depth > map[(tx | 0) * size + (ty | 0)]) add *= passes;
            }
          }
          levelBuf[j] += (add + 0.5) | 0;
        }
      }
    }

    private _addSpot(light: SpotLight, shadowed: boolean, gbuffer: GBuffer) {
      const range = light.range;
      if (range <= 0) return;
      const l = light.worldMatrix.e;
      const inv = 1 / Math.sqrt(l[8] * l[8] + l[9] * l[9] + l[10] * l[10]);
      const ax = l[8] * inv + NUDGE,
        ay = l[9] * inv + NUDGE,
        az = l[10] * inv + NUDGE;
      const px = l[12] + NUDGE,
        py = l[13] + NUDGE,
        pz = l[14] + NUDGE;
      const angle = Math.max(0, Math.min(Math.PI, light.angle));
      const penumbra = Math.max(0, Math.min(1, light.penumbra));
      const outer = Math.cos(angle);
      const inner = Math.cos(angle * (1 - penumbra));
      const coneScale = inner > outer ? 1 / (inner - outer) : 1e10;
      const range2 = range * range;
      const scale = light.intensity * (ShadeTable.global.levels - 1) * 16;
      const zBuf = gbuffer.depth;
      const levelBuf = gbuffer.level;
      const faceId = gbuffer.faceId;
      const faces = this._faceBuf;
      const width = gbuffer.width;
      const height = gbuffer.height;

      const shadow = light.shadow;
      const map = shadow._maps[0].depths;
      const size = shadow.mapSize;
      const passes = 1 - shadow.strength + NUDGE;
      const cam = shadow.camera;
      const p = cam.projectionMatrix.e;
      // NDC depth is zInf - k / distance, so moving something closer by d lowers it
      // by d * k / distance^2 = d / k * (zInf - depth)^2
      const zInf = -p[10];
      const k = -p[14];
      const biasScale = (shadow.bias * (cam.far - cam.near)) / 2 / k;
      const texelBias = (k * 2) / (p[5] * size);

      const e = this._pixelToWorld.e;
      const m00 = e[0],
        m10 = e[1],
        m20 = e[2],
        m30 = e[3];
      const m01 = e[4],
        m11 = e[5],
        m21 = e[6],
        m31 = e[7];
      const m02 = e[8],
        m12 = e[9],
        m22 = e[10],
        m32 = e[11];
      const m03 = e[12],
        m13 = e[13],
        m23 = e[14],
        m33 = e[15];
      const t = this._toMap.e;

      let j = -1;
      for (let x = 0; x < width; x++) {
        const cx = m00 * x + m03,
          cy = m10 * x + m13,
          cz = m20 * x + m23,
          cw = m30 * x + m33;
        for (let y = 0; y < height; y++) {
          j++;
          const z = zBuf[j];
          if (z >= 2) continue; // background
          const f = faceId[j] * FACE_STRIDE;
          if (f == 0) continue; // unlit

          // where is this pixel, and how far from the light
          const invW = 1 / (cw + m31 * y + m32 * z);
          const wx = (cx + m01 * y + m02 * z) * invW;
          const wy = (cy + m11 * y + m12 * z) * invW;
          const wz = (cz + m21 * y + m22 * z) * invW;
          const vx = px - wx;
          const vy = py - wy;
          const vz = pz - wz;
          const dist2 = vx * vx + vy * vy + vz * vz;
          if (dist2 >= range2) continue; // out of reach
          const nx = faces[f];
          const ny = faces[f + 1];
          const nz = faces[f + 2];
          const facing = nx * vx + ny * vy + nz * vz; // x distance
          if (facing <= 0) continue; // faces away
          const dist = Math.sqrt(dist2);
          const axial = ax * vx + ay * vy + az * vz;
          let cone = (axial / dist - outer) * coneScale;
          if (cone <= 0) continue; // outside the cone
          if (cone > 1) cone = 0.99999999;
          let add = (facing / dist) * cone * (1 - dist / range) * scale;

          if (shadowed && faces[f + 3] > 0) {
            const w = t[3] * wx + t[7] * wy + t[11] * wz + t[15];
            if (w > 0) {
              const tx = (t[0] * wx + t[4] * wy + t[8] * wz + t[12]) / w;
              const ty = (t[1] * wx + t[5] * wy + t[9] * wz + t[13]) / w;
              if (tx >= 0 && tx < size && ty >= 0 && ty < size) {
                const depth = (t[2] * wx + t[6] * wy + t[10] * wz + t[14]) / w;
                // steeper faces cover more depth per texel. this is how much a
                // perspective map's depth changes, up to 10 texels' worth
                const c = nx * ax + ny * ay + nz * az;
                let slope = Math.sqrt(1.0000001 - c * c) / facing;
                if (slope > 10 / axial) slope = 10 / axial;
                const q = zInf - depth;
                const forgiven = biasScale * q * q + texelBias * slope;
                if (depth - forgiven > map[(tx | 0) * size + (ty | 0)]) {
                  add *= passes;
                }
              }
            }
          }
          levelBuf[j] += (add + 0.5) | 0;
        }
      }
    }

    private _addPoint(light: PointLight, shadowed: boolean, gbuffer: GBuffer) {
      const range = light.range;
      if (range <= 0) return;
      const l = light.worldMatrix.e;
      const px = l[12] + NUDGE,
        py = l[13] + NUDGE,
        pz = l[14] + NUDGE;
      const range2 = range * range;
      const scale = light.intensity * (ShadeTable.global.levels - 1) * 16;
      const zBuf = gbuffer.depth;
      const levelBuf = gbuffer.level;
      const faceId = gbuffer.faceId;
      const faces = this._faceBuf;
      const width = gbuffer.width;
      const height = gbuffer.height;

      const shadow = light.shadow;
      const maps = shadow._maps;
      const mapPX = maps[CubeSide.PositiveX].depths;
      const mapNX = maps[CubeSide.NegativeX].depths;
      const mapPY = maps[CubeSide.PositiveY].depths;
      const mapNY = maps[CubeSide.NegativeY].depths;
      const mapPZ = maps[CubeSide.PositiveZ].depths;
      const mapNZ = maps[CubeSide.NegativeZ].depths;
      const size = shadow.mapSize;
      const half = size / 2;
      const last = size - 1;
      const passes = 1 - shadow.strength + NUDGE;
      // the same as in _addSpot. every side has the same near and far, so one
      // formula works for all of them
      const cam = shadow.cameras[0];
      const p = cam.projectionMatrix.e;
      const zInf = -p[10];
      const k = -p[14];
      const biasScale = (shadow.bias * (cam.far - cam.near)) / 2 / k;
      const texelBias = (k * 2) / (p[5] * size);
      // where the maps were drawn from, which Manual can leave behind
      const from = cam.worldMatrix.e;
      const fx = from[12] + NUDGE,
        fy = from[13] + NUDGE,
        fz = from[14] + NUDGE;

      const e = this._pixelToWorld.e;
      const m00 = e[0],
        m10 = e[1],
        m20 = e[2],
        m30 = e[3];
      const m01 = e[4],
        m11 = e[5],
        m21 = e[6],
        m31 = e[7];
      const m02 = e[8],
        m12 = e[9],
        m22 = e[10],
        m32 = e[11];
      const m03 = e[12],
        m13 = e[13],
        m23 = e[14],
        m33 = e[15];

      let j = -1;
      for (let x = 0; x < width; x++) {
        const cx = m00 * x + m03,
          cy = m10 * x + m13,
          cz = m20 * x + m23,
          cw = m30 * x + m33;
        for (let y = 0; y < height; y++) {
          j++;
          const z = zBuf[j];
          if (z >= 2) continue; // background
          const f = faceId[j] * FACE_STRIDE;
          if (f == 0) continue; // unlit

          // where is this pixel, and how far from the light
          const invW = 1 / (cw + m31 * y + m32 * z);
          const wx = (cx + m01 * y + m02 * z) * invW;
          const wy = (cy + m11 * y + m12 * z) * invW;
          const wz = (cz + m21 * y + m22 * z) * invW;
          const vx = px - wx;
          const vy = py - wy;
          const vz = pz - wz;
          const dist2 = vx * vx + vy * vy + vz * vz;
          if (dist2 >= range2) continue; // out of reach
          const nx = faces[f];
          const ny = faces[f + 1];
          const nz = faces[f + 2];
          const facing = nx * vx + ny * vy + nz * vz; // x distance
          if (facing <= 0) continue; // faces away
          const dist = Math.sqrt(dist2);
          let add = (facing / dist) * (1 - dist / range) * scale;

          if (shadowed && faces[f + 3] > 0) {
            // from the light to the pixel. the longest axis picks the side, and is
            // the depth on it. right and down are along the side's map, see
            // PointLightShadow
            const sx = wx - fx;
            const sy = wy - fy;
            const sz = wz - fz;
            const lenX = sx < 0 ? -sx : sx;
            const lenY = sy < 0 ? -sy : sy;
            const lenZ = sz < 0 ? -sz : sz;
            let map = mapNZ;
            let along = lenZ;
            let right = sx;
            let down = -sy;
            if (lenX >= lenY && lenX >= lenZ) {
              along = lenX;
              if (sx > 0) {
                map = mapPX;
                right = sz;
              } else {
                map = mapNX;
                right = -sz;
              }
            } else if (lenY >= lenZ) {
              along = lenY;
              if (sy > 0) {
                map = mapPY;
                down = -sz;
              } else {
                map = mapNY;
                down = sz;
              }
            } else if (sz > 0) {
              map = mapPZ;
              right = -sx;
            }
            // exactly on the edge between two sides is one past the last texel
            let tx = (half + (half * right) / along) | 0;
            if (tx > last) tx = last;
            let ty = (half + (half * down) / along) | 0;
            if (ty > last) ty = last;
            // one face can be on several sides, so unlike a spot light this assumes
            // the steepest it can be
            let slope = 1 / facing;
            if (slope > 10 / dist) slope = 10 / dist;
            const q = k / along;
            const forgiven = biasScale * q * q + texelBias * slope;
            if (zInf - q - forgiven > map[tx * size + ty]) add *= passes;
          }
          levelBuf[j] += (add + 0.5) | 0;
        }
      }
    }

    // once per frame, after everything that changes level
    public resolve(gbuffer: GBuffer, frameBuf: Buffer) {
      if (!this._perPixel) {
        this._resolveFaces(gbuffer, frameBuf);
        return;
      }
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
          if (level < 0) level = 0; // lights can have a negative intensity
          frameBuf[j] = shadeTable[(level << 4) | baseBuf[j]];
        }
      }
    }

    // resolve for when a face is equally bright all over, without gbuffer.level.
    // anything else that changes level has to set _perPixel
    private _resolveFaces(gbuffer: GBuffer, frameBuf: Buffer) {
      const shadeTable = ShadeTable.global.table;
      const maxLevel = (shadeTable.length >> 4) - 1;
      // turn each face's level into where its row of the shade table starts
      const rows = this._faceLevels;
      const faceCount = this._faceCount;
      for (let i = 0; i < faceCount; i++) {
        let level = (rows[i] + 8) >> 4; // undo the x16, rounded
        if (level > maxLevel) level = maxLevel;
        if (level < 0) level = 0; // lights can have a negative intensity
        rows[i] = level << 4;
      }
      const zBuf = gbuffer.depth;
      const baseBuf = gbuffer.color;
      const faceId = gbuffer.faceId;
      const count = gbuffer.width * gbuffer.height;
      for (let j = 0; j < count; j++) {
        // 2 = background, already in frameBuf
        if (zBuf[j] < 2) frameBuf[j] = shadeTable[rows[faceId[j]] | baseBuf[j]];
      }
    }
  }
}
