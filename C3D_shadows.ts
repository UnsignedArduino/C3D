namespace C3D {
  // Picks the lights that get shadows, and draws the scene's depth as each one sees
  // it. Lighting reads those maps to find out which pixels a light can't reach.
  // The settings live on the light (LightShadow).
  export class ShadowPass {
    private _lights: Light[] = [];
    private _distances: number[] = []; // same order, 0 for directional lights
    private _casters: Model[] = [];

    public constructor() {}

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
        // leaves the cameras alone too, Lighting needs the ones the maps were drawn with
        if (shadow.update == ShadowUpdate.Manual && !forced) continue;

        shadow._updateCameras(light, view);
        // the same offset is worth more depth the farther away it is on a
        // perspective map, so Lighting takes care of bias for those instead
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
        this._clearMap(depths, size * size);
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

    // fills a map with 1e10, "nothing here", growing it if it has to. written out
    // because number[].fill is a TypeScript loop, which pays for the loop on every
    // texel
    private _clearMap(depths: number[], count: number) {
      const unrolled = count - (count & 7);
      for (let i = 0; i < unrolled; i += 8) {
        depths[i] = 1e10;
        depths[i + 1] = 1e10;
        depths[i + 2] = 1e10;
        depths[i + 3] = 1e10;
        depths[i + 4] = 1e10;
        depths[i + 5] = 1e10;
        depths[i + 6] = 1e10;
        depths[i + 7] = 1e10;
      }
      for (let i = unrolled; i < count; i++) depths[i] = 1e10;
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
        // covers no columns, so there may be nothing in triBuf for it
        if (start >= end) continue;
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
