namespace C3D {
  // Everything shadows do in a frame: pick the lights, draw the scene's depth as
  // each one sees it, then take a light's share off every pixel it can't reach.
  // The settings live on the light (LightShadow).
  export class ShadowPass {
    private _lights: Light[] = []; // a light's index is its slot
    private _spotDistances: number[] = []; // same order, 0 for directional lights
    private _resolveMat: Mat4;
    private _scratchMat: Mat4;
    private _receiverBiasBuf: number[] = [];
    private _spotBiasBuf: number[] = [];
    private _casters: Model[] = [];

    public constructor() {
      this._resolveMat = new Mat4();
      this._scratchMat = new Mat4();
    }

    // the lights that get shadows, up to max. empty if there are none or shadows are
    // off. directional lights go first, in the order they were added, then the spot
    // lights closest to view. lights is in Renderer._collect's order, which visits
    // the last added child first, so going backwards favours lights added earlier.
    // the other methods use the last ones picked
    public pickLights(
      lights: Light[],
      enabled: boolean,
      max: number,
      view: Camera,
    ): Light[] {
      const picked = this._lights;
      const distances = this._spotDistances;
      // forget last frame's lights, they may have been removed or turned off
      while (picked.length > 0) {
        picked.pop();
        distances.pop();
      }
      if (!enabled) return picked;
      for (let i = lights.length - 1; i >= 0 && picked.length < max; i--) {
        const light = lights[i];
        if (light instanceof DirectionalLight && light.castShadow) {
          picked.push(light);
          distances.push(0);
        }
      }
      const eye = view.worldMatrix.e;
      for (let i = lights.length - 1; i >= 0; i--) {
        const light = lights[i];
        if (!(light instanceof SpotLight) || !light.castShadow) continue;
        if ((light as SpotLight).range <= 0) continue; // doesn't shine
        const e = light.worldMatrix.e;
        const x = e[12] - eye[12];
        const y = e[13] - eye[13];
        const z = e[14] - eye[14];
        const distance = x * x + y * y + z * z;
        // insert it before the ones that are farther away
        let at = picked.length;
        while (at > 0 && distances[at - 1] > distance) at--;
        if (at >= max) continue;
        if (picked.length < max) {
          picked.push(light);
          distances.push(distance);
        }
        for (let j = picked.length - 1; j > at; j--) {
          picked[j] = picked[j - 1];
          distances[j] = distances[j - 1];
        }
        picked[at] = light;
        distances[at] = distance;
      }
      return picked;
    }

    // brings every picked light's map up to date. a redraw leaves its last model in
    // geometry. view is the camera being rendered
    public renderMaps(models: Model[], geometry: GeometryStage, view: Camera) {
      for (const light of this._lights) {
        this._renderMap(light, models, geometry, view);
      }
    }

    // redraws the map if shadow.update calls for it, otherwise keeps the old one
    private _renderMap(
      light: Light,
      models: Model[],
      geometry: GeometryStage,
      view: Camera,
    ) {
      const shadow = light._shadow;
      const camera = shadow._camera;
      const size = shadow.mapSize;
      const map = shadow._map;
      const casters = this._casters;

      const forced = shadow.needsUpdate || size != shadow._drawnMapSize;
      if (shadow.update == ShadowUpdate.Manual && !forced) {
        return;
      }

      shadow._updateCamera(light, view);

      while (casters.length > 0) {
        // empty out in case of throw
        casters.pop();
      }

      for (const model of models) {
        if (!model.castShadow) {
          continue;
        }
        if (GeometryStage.definitelyOutsideFrustum(model, camera)) {
          continue;
        }
        casters.push(model);
      }

      const changed = shadow._checkAndSnapshotDrawn(casters, camera);

      if (changed || forced || shadow.update == ShadowUpdate.EveryFrame) {
        if (map.length < size * size) {
          map[size * size - 1] = 0;
        }
        map.fill(1e10); // "nothing here"
        // the same offset is worth more depth the farther away it is on a
        // perspective map, so _applySpot takes care of bias instead
        const bias = light.type == LightType.Spot ? 0 : shadow.bias;
        for (const model of casters) {
          geometry.begin(model, camera, size, size, false);
          geometry.transform();
          geometry.clip();
          geometry.project();
          geometry.setup();
          this._drawDepth(geometry, map, size, bias, shadow.slopeBias);
        }
        shadow.needsUpdate = false;
      }

      while (casters.length > 0) {
        casters.pop();
      }
    }

    private _drawDepth(
      geometry: GeometryStage,
      map: number[],
      size: number,
      bias: number,
      slopeBias: number,
    ) {
      const triBuf = geometry._triBuf;
      const triIntBuf = geometry._triIntBuf;
      const triangleCount = geometry._triangleCount;
      const height = size;
      for (let i = 0; i < triangleCount; i++) {
        const n = i * TRI_INT_STRIDE;
        const start = triIntBuf[n + 1];
        const middle = triIntBuf[n + 2];
        const end = triIntBuf[n + 3];
        const f = i * TRI_STRIDE;
        const v0x = triBuf[f];
        const v0y = triBuf[f + 1];
        const v0z = triBuf[f + 2];
        const v1x = triBuf[f + 3];
        const v1y = triBuf[f + 4];
        const dzdx = triBuf[f + 5];
        const dzdy = triBuf[f + 6];
        const longEdgeDydx = triBuf[f + 7];
        let shortEdgeDydx = triBuf[f + 8];
        const shortEdgeSecondDydx = triBuf[f + 9];
        let shortEdgeAnchorX = v0x;
        let shortEdgeAnchorY = v0y;

        const sx = dzdx < 0 ? -dzdx : dzdx;
        const sy = dzdy < 0 ? -dzdy : dzdy;
        const offset = bias + slopeBias * (sx > sy ? sx : sy);

        for (let x = start; x < end; x++) {
          const longEdgeY = v0y + (x - v0x) * longEdgeDydx;
          if (x == middle) {
            // >= works but == means happens once
            shortEdgeDydx = shortEdgeSecondDydx;
            shortEdgeAnchorX = v1x;
            shortEdgeAnchorY = v1y;
          }
          const shortEdgeY =
            shortEdgeAnchorY + (x - shortEdgeAnchorX) * shortEdgeDydx;
          const topY = longEdgeY < shortEdgeY ? longEdgeY : shortEdgeY;
          const bottomY = longEdgeY > shortEdgeY ? longEdgeY : shortEdgeY;
          const yStartValue = Math.ceil(topY);
          const yStart = yStartValue < 0 ? 0 : yStartValue;
          const yEndValue = Math.ceil(bottomY);
          const yEnd = yEndValue > height ? height : yEndValue;
          let z = v0z + dzdx * (x - v0x) + dzdy * (yStart - v0y) + offset;
          let j = x * height + yStart;
          for (let y = yStart; y < yEnd; y++) {
            if (z < map[j]) {
              map[j] = z;
            }
            j++;
            z += dzdy;
          }
        }
      }
    }

    // lowers the G-buffer's level wherever a picked light is blocked
    public apply(camera: Camera, gbuffer: GBuffer) {
      for (let slot = 0; slot < this._lights.length; slot++) {
        const light = this._lights[slot];
        this._updateResolveMat(light._shadow, camera, gbuffer);
        if (light.type == LightType.Spot) {
          this._applySpot(light as SpotLight, slot, gbuffer);
        } else {
          this._applyDirectional(light as DirectionalLight, slot, gbuffer);
        }
      }
    }

    // takes a pixel and its depth to a texel and depth on the shadow's map, before
    // the divide by w
    private _updateResolveMat(
      shadow: LightShadow,
      camera: Camera,
      gbuffer: GBuffer,
    ) {
      const size = shadow.mapSize;
      const width = gbuffer.width;
      const height = gbuffer.height;
      const m = this._resolveMat;
      const s = this._scratchMat;

      // 1. Pixel → NDC, the −1 to 1 coordinates used after projection
      // 2. NDC → world, using the inverse of the camera's view-projection
      // 3. World → the light's NDC, using the light's view-projection
      // 4. The light's NDC → texel

      // 4. light NDC -> texel
      s.identity();
      s.e[0] = size / 2;
      s.e[12] = size / 2;
      s.e[5] = -size / 2;
      s.e[13] = size / 2; // minus: screen y points down
      m.multiplyAWithB(s, shadow._camera.viewProjectionMatrix); // 3
      s.copy(camera.viewProjectionMatrix).invert();
      m.multiplyThisWithB(s); // 2
      // 1. pixel -> NDC
      s.identity();
      s.e[0] = 2 / width;
      s.e[12] = 1 / width - 1;
      s.e[5] = -2 / height;
      s.e[13] = 1 - 1 / height;
      m.multiplyThisWithB(s);
    }

    private _applyDirectional(
      light: DirectionalLight,
      slot: number,
      gbuffer: GBuffer,
    ) {
      const shadow = light.shadow;
      const map = shadow._map;
      const size = shadow.mapSize;
      const maxLevel = ShadeTable.global.levels - 1;
      const zBuf = gbuffer.depth;
      const levelBuf = gbuffer.level;
      const contribBuf = gbuffer.contrib;
      const width = gbuffer.width;
      const height = gbuffer.height;
      const plane = slot * width * height; // where this light's contribs start

      const e = this._resolveMat.e;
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

      // extra depth to forgive for each possible contrib value
      const receiverBiasBuf = this._receiverBiasBuf;
      const cam = shadow.camera;
      const texelDepth = ((cam.height / size) * 2) / (cam.far - cam.near);
      const fullContrib = maxLevel * 16 * light.intensity * shadow.strength;
      // the brightest contrib is fullContrib rounded, plus one to spare
      const biasCount = (fullContrib | 0) + 3;
      for (let c = 0; c < biasCount; c++) {
        let cos = fullContrib > 0 ? c / fullContrib : 1;
        if (cos > 1) cos = 1;
        let tan = cos > 0 ? Math.sqrt(1 - cos * cos) / cos : 10;
        if (tan > 10) tan = 10;
        receiverBiasBuf[c] = texelDepth * tan;
      }

      let j = 0;
      for (let x = 0; x < width; x++) {
        let cx = m00 * x + m03,
          cy = m10 * x + m13;
        let cz = m20 * x + m23,
          cw = m30 * x + m33;
        for (let y = 0; y < height; y++) {
          const z = zBuf[j];
          if (z < 2) {
            // 2 = background
            const contrib = contribBuf[plane + j];
            if (contrib > 0) {
              const invW = 1 / (cw + m32 * z);
              const tx = (cx + m02 * z) * invW;
              const ty = (cy + m12 * z) * invW;
              if (tx >= 0 && tx < size && ty >= 0 && ty < size) {
                const depth = (cz + m22 * z) * invW - receiverBiasBuf[contrib];
                if (depth > map[(tx | 0) * size + (ty | 0)]) {
                  const level = levelBuf[j] - contrib;
                  levelBuf[j] = level < 0 ? 0 : level;
                }
              }
            }
          }
          j++;
          cx += m01;
          cy += m11;
          cz += m21;
          cw += m31;
        }
      }
    }

    private _applySpot(light: SpotLight, slot: number, gbuffer: GBuffer) {
      const shadow = light.shadow;
      const map = shadow._map;
      const size = shadow.mapSize;
      const zBuf = gbuffer.depth;
      const levelBuf = gbuffer.level;
      const contribBuf = gbuffer.contrib;
      const width = gbuffer.width;
      const height = gbuffer.height;
      const plane = slot * width * height; // where this light's contribs start

      const e = this._resolveMat.e;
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

      // NDC depth is zInf - k / distance, so moving something closer by d lowers it
      // by d * k / distance^2 = d / k * (zInf - depth)^2
      const cam = shadow.camera;
      const p = cam.projectionMatrix.e;
      const zInf = -p[10];
      const k = -p[14];
      const biasScale = (shadow.bias * (cam.far - cam.near)) / 2 / k;

      // extra depth to forgive for each slope code. it doesn't need the distance,
      // because a flat face's NDC depth is linear across the map
      const receiverBiasBuf = this._spotBiasBuf;
      const texelTan = 2 / (p[5] * size);
      const contribMask = (1 << CONTRIB_BITS) - 1;
      for (let c = 0; c < SHADOW_SLOPE_CODES; c++) {
        const slope = SHADOW_SLOPE_MIN * Math.pow(2, c / 4);
        receiverBiasBuf[c] = (k * texelTan * slope) / light.range;
      }

      let j = 0;
      for (let x = 0; x < width; x++) {
        let cx = m00 * x + m03,
          cy = m10 * x + m13;
        let cz = m20 * x + m23,
          cw = m30 * x + m33;
        for (let y = 0; y < height; y++) {
          const z = zBuf[j];
          if (z < 2) {
            // 2 = background
            const packed = contribBuf[plane + j];
            if (packed > 0) {
              const w = cw + m32 * z;
              // otherwise it's behind the light, but can still land on the map
              if (w > 0) {
                const invW = 1 / w;
                const tx = (cx + m02 * z) * invW;
                const ty = (cy + m12 * z) * invW;
                if (tx >= 0 && tx < size && ty >= 0 && ty < size) {
                  const depth = (cz + m22 * z) * invW;
                  const t = zInf - depth;
                  const forgiven =
                    biasScale * t * t + receiverBiasBuf[packed >> CONTRIB_BITS];
                  if (depth - forgiven > map[(tx | 0) * size + (ty | 0)]) {
                    const level = levelBuf[j] - (packed & contribMask);
                    levelBuf[j] = level < 0 ? 0 : level;
                  }
                }
              }
            }
          }
          j++;
          cx += m01;
          cy += m11;
          cz += m21;
          cw += m31;
        }
      }
    }

    // the light's map as it was last drawn, nearest to the light in white and
    // farthest in black. for debugging only, so not optimized at all
    public static drawMap(
      shadow: LightShadow,
      target: Image,
      left: number,
      top: number,
    ) {
      // not mapSize, that can have changed since
      const size = shadow._drawnMapSize;
      if (!size) return; // never drawn
      const map = shadow._map;
      let smallestDepth = 1e10;
      let largestDepth = -1e10;
      for (let i = 0; i < size * size; i++) {
        const v = map[i];
        if (v >= 1e10) continue; // nothing here
        if (v < smallestDepth) smallestDepth = v;
        if (v > largestDepth) largestDepth = v;
      }
      const range = largestDepth - smallestDepth;
      const colors = [1, 13, 11, 12, 15];
      for (let x = 0; x < size; x++) {
        for (let y = 0; y < size; y++) {
          const v = map[x * size + y];
          if (v >= 1e10) continue; // stays as it was
          const m = range > 0 ? (v - smallestDepth) / range : 0;
          target.setPixel(
            left + x,
            top + y,
            colors[Math.round(m * (colors.length - 1))],
          );
        }
      }
    }

    // the first picked light's map as a new image, or null
    public debugImage(): Image {
      if (this._lights.length == 0) return null;
      const shadow = this._lights[0]._shadow;
      const result = image.create(shadow.mapSize, shadow.mapSize);
      ShadowPass.drawMap(shadow, result, 0, 0);
      return result;
    }
  }
}
