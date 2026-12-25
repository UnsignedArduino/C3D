namespace C3D {
  // Everything shadows do in a frame: pick the lights, draw the scene's depth as
  // each one sees it, then take a light's share off every pixel it can't reach.
  // The settings live on the light (LightShadow).
  export class ShadowPass {
    private _lights: Light[] = []; // a light's index is its slot
    private _distances: number[] = []; // same order, 0 for directional lights
    private _resolveMat: Mat4;
    private _scratchMat: Mat4;
    private _receiverBiasBuf: number[] = [];
    private _slopeBiasBuf: number[] = [];
    private _casters: Model[] = [];

    public constructor() {
      this._resolveMat = new Mat4();
      this._scratchMat = new Mat4();
    }

    // the lights that get shadows, up to max. empty if there are none or shadows are
    // off. directional lights go first, in the order they were added, then the spot
    // and point lights closest to view. lights is in Renderer._collect's order, which visits
    // the last added child first, so going backwards favours lights added earlier.
    // the other methods use the last ones picked
    public pickLights(
      lights: Light[],
      enabled: boolean,
      max: number,
      view: Camera,
    ): Light[] {
      const picked = this._lights;
      const distances = this._distances;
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
        if (!light.castShadow) continue;
        let range = 0;
        if (light instanceof SpotLight) range = (light as SpotLight).range;
        if (light instanceof PointLight) range = (light as PointLight).range;
        if (range <= 0) continue; // directional, or doesn't shine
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

    // brings every picked light's maps up to date. a redraw leaves its last model in
    // geometry. view is the camera being rendered
    public renderMaps(models: Model[], geometry: GeometryStage, view: Camera) {
      for (const light of this._lights) {
        const shadow = light._shadow;
        const forced =
          shadow.needsUpdate || shadow.mapSize != shadow._drawnMapSize;
        // leaves the cameras alone too, apply needs the ones the maps were drawn with
        if (shadow.update == ShadowUpdate.Manual && !forced) continue;

        shadow._updateCameras(light, view);
        // the same offset is worth more depth the farther away it is on a
        // perspective map, so _applySpot and _applyPoint take care of bias instead
        const bias = light.type == LightType.Directional ? shadow.bias : 0;
        const always = forced || shadow.update == ShadowUpdate.EveryFrame;
        for (const map of shadow._maps) {
          this._renderMap(shadow, map, bias, always, models, geometry);
        }
        shadow._drawnMapSize = shadow.mapSize;
        shadow.needsUpdate = false;
      }
    }

    // redraws one map if something in it changed, or always if told to
    private _renderMap(
      shadow: LightShadow,
      map: ShadowMap,
      bias: number,
      always: boolean,
      models: Model[],
      geometry: GeometryStage,
    ) {
      const camera = map.camera;
      const depths = map.depths;
      const size = shadow.mapSize;
      const casters = this._casters;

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

      // not skipped when always is set, it also saves what the map is drawn with
      const changed = map.checkAndSnapshotDrawn(
        casters,
        shadow.bias,
        shadow.slopeBias,
      );

      if (changed || always) {
        if (depths.length < size * size) {
          depths[size * size - 1] = 0;
        }
        depths.fill(1e10); // "nothing here"
        for (const model of casters) {
          geometry.begin(model, camera, size, size, false);
          geometry.transform();
          geometry.clip();
          geometry.project();
          geometry.setup();
          this._drawDepth(geometry, depths, size, bias, shadow.slopeBias);
        }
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
        this._updateResolveMat(light, camera, gbuffer);
        if (light.type == LightType.Point) {
          this._applyPoint(light as PointLight, slot, gbuffer);
        } else if (light.type == LightType.Spot) {
          this._applySpot(light as SpotLight, slot, gbuffer);
        } else {
          this._applyDirectional(light as DirectionalLight, slot, gbuffer);
        }
      }
    }

    // takes a pixel and its depth to a texel and depth on the light's map, before the
    // divide by w. for a point light, to the vector from the light to the pixel
    private _updateResolveMat(light: Light, camera: Camera, gbuffer: GBuffer) {
      const size = light._shadow.mapSize;
      const shadowCamera = light._shadow._maps[0].camera;
      const width = gbuffer.width;
      const height = gbuffer.height;
      const m = this._resolveMat;
      const s = this._scratchMat;

      // 1. Pixel → NDC, the −1 to 1 coordinates used after projection
      // 2. NDC → world, using the inverse of the camera's view-projection
      // 3. World → the light's NDC, using the light's view-projection
      // 4. The light's NDC → texel
      // For a point light, 3 and 4 only subtract the light's position

      if (light.type == LightType.Point) {
        // where the maps were drawn from, not where the light is now
        const from = shadowCamera.worldMatrix.e;
        m.identity();
        m.e[12] = -from[12];
        m.e[13] = -from[13];
        m.e[14] = -from[14];
      } else {
        // 4. light NDC -> texel
        s.identity();
        s.e[0] = size / 2;
        s.e[12] = size / 2;
        s.e[5] = -size / 2;
        s.e[13] = size / 2; // minus: screen y points down
        m.multiplyAWithB(s, shadowCamera.viewProjectionMatrix); // 3
      }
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
      const map = shadow._maps[0].depths;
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

    // fills _slopeBiasBuf with the extra depth to forgive for each slope code. it
    // doesn't need the distance, because a flat face's NDC depth is linear across a
    // perspective map. cam is what the map was drawn with
    private _updateSlopeBias(cam: Camera, size: number, range: number) {
      const slopeBiasBuf = this._slopeBiasBuf;
      const p = cam.projectionMatrix.e;
      const k = -p[14];
      const texelTan = 2 / (p[5] * size);
      for (let c = 0; c < SHADOW_SLOPE_CODES; c++) {
        const slope = SHADOW_SLOPE_MIN * Math.pow(2, c / 4);
        slopeBiasBuf[c] = (k * texelTan * slope) / range;
      }
    }

    private _applySpot(light: SpotLight, slot: number, gbuffer: GBuffer) {
      const shadow = light.shadow;
      const map = shadow._maps[0].depths;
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
      this._updateSlopeBias(cam, size, light.range);
      const slopeBiasBuf = this._slopeBiasBuf;
      const contribMask = (1 << CONTRIB_BITS) - 1;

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
                    biasScale * t * t + slopeBiasBuf[packed >> CONTRIB_BITS];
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

    private _applyPoint(light: PointLight, slot: number, gbuffer: GBuffer) {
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

      // the same as in _applySpot. every side has the same near and far, so one
      // formula works for all of them
      const cam = shadow.cameras[0];
      const p = cam.projectionMatrix.e;
      const zInf = -p[10];
      const k = -p[14];
      const biasScale = (shadow.bias * (cam.far - cam.near)) / 2 / k;
      this._updateSlopeBias(cam, size, light.range);
      const slopeBiasBuf = this._slopeBiasBuf;
      const contribMask = (1 << CONTRIB_BITS) - 1;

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
              // from the light to the pixel, times w. w is positive for anything on
              // screen, and cancels out in everything below
              const vx = cx + m02 * z;
              const vy = cy + m12 * z;
              const vz = cz + m22 * z;
              const ax = vx < 0 ? -vx : vx;
              const ay = vy < 0 ? -vy : vy;
              const az = vz < 0 ? -vz : vz;
              // the longest one picks the side, and is the depth on it. right and
              // down are along the side's map, see PointLightShadow
              let map = mapNZ;
              let along = az;
              let right = vx;
              let down = -vy;
              if (ax >= ay && ax >= az) {
                along = ax;
                if (vx > 0) {
                  map = mapPX;
                  right = vz;
                } else {
                  map = mapNX;
                  right = -vz;
                }
              } else if (ay >= az) {
                along = ay;
                if (vy > 0) {
                  map = mapPY;
                  down = -vz;
                } else {
                  map = mapNY;
                  down = vz;
                }
              } else if (vz > 0) {
                map = mapPZ;
                right = -vx;
              }
              const inv = 1 / along;
              // exactly on the edge between two sides is one past the last texel
              let tx = (half + half * right * inv) | 0;
              if (tx > last) tx = last;
              let ty = (half + half * down * inv) | 0;
              if (ty > last) ty = last;
              const t = k * (cw + m32 * z) * inv;
              const forgiven =
                biasScale * t * t + slopeBiasBuf[packed >> CONTRIB_BITS];
              if (zInf - t - forgiven > map[tx * size + ty]) {
                const level = levelBuf[j] - (packed & contribMask);
                levelBuf[j] = level < 0 ? 0 : level;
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

    // one of the light's maps as it was last drawn, nearest to the light in white and
    // farthest in black, on the same scale for every side of a point light. for
    // debugging only, so not optimized at all
    public static drawMap(
      shadow: LightShadow,
      side: number,
      target: Image,
      left: number,
      top: number,
    ) {
      // not mapSize, that can have changed since
      const size = shadow._drawnMapSize;
      if (!size) return; // never drawn
      let smallestDepth = 1e10;
      let largestDepth = -1e10;
      for (const map of shadow._maps) {
        for (let i = 0; i < size * size; i++) {
          const v = map.depths[i];
          if (v >= 1e10) continue; // nothing here
          if (v < smallestDepth) smallestDepth = v;
          if (v > largestDepth) largestDepth = v;
        }
      }
      const depths = shadow._maps[side].depths;
      const range = largestDepth - smallestDepth;
      const colors = [1, 13, 11, 12, 15];
      for (let x = 0; x < size; x++) {
        for (let y = 0; y < size; y++) {
          const v = depths[x * size + y];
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

    // the first picked light's map as a new image, or null. a point light's sides
    // are in two rows of three, in CubeSide's order
    public debugImage(): Image {
      if (this._lights.length == 0) return null;
      const shadow = this._lights[0]._shadow;
      const size = shadow.mapSize;
      const count = shadow._maps.length;
      const perRow = count > 1 ? 3 : 1;
      const result = image.create(perRow * size, (count / perRow) * size);
      for (let i = 0; i < count; i++) {
        const row = Math.idiv(i, perRow);
        ShadowPass.drawMap(
          shadow,
          i,
          result,
          (i - row * perRow) * size,
          row * size,
        );
      }
      return result;
    }
  }
}
