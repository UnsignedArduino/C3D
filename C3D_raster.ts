namespace C3D {
  // What the main pass knows about each pixel, all column-major (x * height + y).
  // The rasterizer writes all four, the shadow pass lowers level, and lighting
  // turns level and color into the final colour.
  export class GBuffer {
    public readonly width: number;
    public readonly height: number;
    public readonly depth: number[] = []; // NDC depth, 2 means background
    public readonly color: Buffer; // palette colour before shading
    // light level x 16. not a Buffer, because bright lights add up to more than 255
    public readonly level: number[] = [];
    // each shadow light's share of level, x 16. one plane per shadow slot, so slot
    // s of pixel j is at s * width * height + j. always at least one plane
    public readonly contrib: number[] = [];

    public constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
      const size = width * height;
      this.depth[size - 1] = 2;
      this.color = control.createBuffer(size);
      // pushed one by one, so V8 keeps them as plain arrays of small integers
      for (let i = 0; i < size; i++) this.level.push(0);
      this.reserveSlots(1);
      this.clear();
    }

    // makes room for this many planes in contrib. never shrinks
    public reserveSlots(slots: number) {
      const size = this.width * this.height * slots;
      const contrib = this.contrib;
      while (contrib.length < size) contrib.push(0);
    }

    // the others are only read where depth says something was drawn
    public clear() {
      this.depth.fill(2); // infinitely far away
    }
  }

  // Draws a model's projected triangles into the G-buffer. It copies the levels
  // lighting worked out for each face and doesn't know what they mean.
  export class Rasterizer {
    private _gbuffer: GBuffer;

    // the current model's material
    private _matType: number;
    private _matSingleColor: number;
    private _matFaceColors: number[];
    private _matTexture: Image;
    private _matTextureBuffer: Buffer;

    // totals since resetCounts(), see RendererStats
    public _trianglesRasterized: number = 0;
    public _pixelsTested: number = 0;
    public _pixelsWritten: number = 0;

    public constructor(gbuffer: GBuffer) {
      this._gbuffer = gbuffer;
      // allocate the texture buffer for something small
      this._matTextureBuffer = control.createBuffer(256);
    }

    public resetCounts() {
      this._trianglesRasterized = 0;
      this._pixelsTested = 0;
      this._pixelsWritten = 0;
    }

    // also checks that the material fits the mesh
    public setMaterial(model: Model) {
      if (model.material instanceof SingleColorMaterial) {
        this._matType = 0;
        this._matSingleColor = (model.material as SingleColorMaterial).color;
      } else if (model.material instanceof FaceColorMaterial) {
        this._matType = 1;
        this._matFaceColors = (model.material as FaceColorMaterial).colors;
        if (this._matFaceColors.length != model.mesh.indices.length / 3) {
          throw (
            "FaceColorMaterial colors length does not match mesh " +
            "indices length"
          );
        }
      } else if (model.material instanceof TextureMaterial) {
        this._matType = 2;
        this._matTexture = (model.material as TextureMaterial).texture;
        const uvs = model.mesh.uvs;
        if (uvs == null || uvs.length / 2 != model.mesh.positions.length / 3) {
          throw "Model UVs length does not match mesh positions length";
        }
        // ensure buffer is big enough
        const neededBufSize = this._matTexture.width * this._matTexture.height;
        if (this._matTextureBuffer.length < neededBufSize) {
          this._matTextureBuffer = control.createBuffer(neededBufSize);
        }
        this._matTexture.getRows(0, this._matTextureBuffer);
      } else {
        throw "Unknown material type";
      }
    }

    public needsUVs(): boolean {
      return this._matType == 2;
    }

    public draw(geometry: GeometryStage, lighting: Lighting) {
      if (this._matType == 2) {
        this._drawTextured(geometry, lighting);
      } else {
        this._drawFlat(geometry, lighting);
      }
    }

    private _drawFlat(geometry: GeometryStage, lighting: Lighting) {
      let pixelsTested = 0;
      let pixelsWritten = 0;

      const triBuf = geometry._triBuf;
      const triIntBuf = geometry._triIntBuf;
      const zBuf = this._gbuffer.depth;
      const triangleCount = geometry._triangleCount;
      const height = this._gbuffer.height;
      const faceLevelBuf = lighting._faceLevelBuf;
      const faceContribBuf = lighting._faceContribBuf;
      const baseBuf = this._gbuffer.color;
      const levelBuf = this._gbuffer.level;
      const contribBuf = this._gbuffer.contrib;
      const slots = lighting._contribStride;
      const planeSize = this._gbuffer.width * height;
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
        const face = triIntBuf[n];
        let singleOrFaceColor = 0; // empty for texture
        if (this._matType == 0) {
          singleOrFaceColor = this._matSingleColor;
        } else if (this._matType == 1) {
          singleOrFaceColor = this._matFaceColors[face];
        } else {
          throw "Wrong rasterize call for material";
        }
        const level = faceLevelBuf[face];
        const firstContrib = face * slots;
        const contrib = faceContribBuf[firstContrib];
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
          let z = v0z + dzdx * (x - v0x) + dzdy * (yStart - v0y);
          let j = x * height + yStart;
          pixelsTested += yEnd - yStart;
          for (let y = yStart; y < yEnd; y++) {
            if (z < zBuf[j]) {
              zBuf[j] = z;
              baseBuf[j] = singleOrFaceColor;
              levelBuf[j] = level;
              contribBuf[j] = contrib;
              if (slots > 1) {
                // zeros too, or a hidden surface's share would stay behind
                let p = j;
                for (let s = 1; s < slots; s++) {
                  p += planeSize;
                  contribBuf[p] = faceContribBuf[firstContrib + s];
                }
              }
              pixelsWritten++;
            }
            j++;
            z += dzdy;
          }
        }
      }

      this._trianglesRasterized += triangleCount;
      this._pixelsTested += pixelsTested;
      this._pixelsWritten += pixelsWritten;
    }

    private _drawTextured(geometry: GeometryStage, lighting: Lighting) {
      let pixelsTested = 0;
      let pixelsWritten = 0;

      const triBuf = geometry._triBuf;
      const triIntBuf = geometry._triIntBuf;
      const vertexBuf = geometry._vertexBuf;
      const zBuf = this._gbuffer.depth;
      const triangleCount = geometry._triangleCount;
      const height = this._gbuffer.height;
      const texBuf = this._matTextureBuffer;
      const texWidth = this._matTexture.width;
      const texHeight = this._matTexture.height;
      const faceLevelBuf = lighting._faceLevelBuf;
      const faceContribBuf = lighting._faceContribBuf;
      const baseBuf = this._gbuffer.color;
      const levelBuf = this._gbuffer.level;
      const contribBuf = this._gbuffer.contrib;
      const slots = lighting._contribStride;
      const planeSize = this._gbuffer.width * height;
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
        const ax = triBuf[f + 10];
        const ay = triBuf[f + 11];
        const bx = triBuf[f + 12];
        const by = triBuf[f + 13];
        const area2 = triBuf[f + 14];
        const o0 = triIntBuf[n + 4];
        const o1 = triIntBuf[n + 5];
        const o2 = triIntBuf[n + 6];
        const v0invW = vertexBuf[o0 + 3];
        let v0uw = vertexBuf[o0 + 4];
        let v0vw = vertexBuf[o0 + 5];
        const v1invW = vertexBuf[o1 + 3];
        let v1uw = vertexBuf[o1 + 4];
        let v1vw = vertexBuf[o1 + 5];
        const v2invW = vertexBuf[o2 + 3];
        let v2uw = vertexBuf[o2 + 4];
        let v2vw = vertexBuf[o2 + 5];
        let shortEdgeAnchorX = v0x;
        let shortEdgeAnchorY = v0y;

        // shift UVs so they aren't negative
        // doing manual Math.min to be faster
        let n0 = v0uw / v0invW;
        let n1 = v1uw / v1invW;
        let n2 = v2uw / v2invW;
        let minN = n0 < n1 ? n0 : n1;
        if (n2 < minN) {
          minN = n2;
        }
        const ku = Math.floor(minN);
        v0uw -= ku * v0invW;
        v1uw -= ku * v1invW;
        v2uw -= ku * v2invW;

        // reusing vars and manual Math.min
        n0 = v0vw / v0invW;
        n1 = v1vw / v1invW;
        n2 = v2vw / v2invW;
        minN = n0 < n1 ? n0 : n1;
        if (n2 < minN) {
          minN = n2;
        }
        const kv = Math.floor(minN);
        v0vw -= kv * v0invW;
        v1vw -= kv * v1invW;
        v2vw -= kv * v2invW;

        const dInvWdx =
          ((v1invW - v0invW) * by - ay * (v2invW - v0invW)) / area2;
        const dInvWdy =
          (ax * (v2invW - v0invW) - (v1invW - v0invW) * bx) / area2;
        const duwdx = ((v1uw - v0uw) * by - ay * (v2uw - v0uw)) / area2;
        const duwdy = (ax * (v2uw - v0uw) - (v1uw - v0uw) * bx) / area2;
        const dvwdx = ((v1vw - v0vw) * by - ay * (v2vw - v0vw)) / area2;
        const dvwdy = (ax * (v2vw - v0vw) - (v1vw - v0vw) * bx) / area2;

        const face = triIntBuf[n];
        const level = faceLevelBuf[face];
        const firstContrib = face * slots;
        const contrib = faceContribBuf[firstContrib];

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
          const offX = x - v0x;
          const offY = yStart - v0y;
          let z = v0z + dzdx * offX + dzdy * offY;
          let invW = v0invW + dInvWdx * offX + dInvWdy * offY;
          let uw = v0uw + duwdx * offX + duwdy * offY;
          let vw = v0vw + dvwdx * offX + dvwdy * offY;
          let j = x * height + yStart;
          pixelsTested += yEnd - yStart;
          for (let y = yStart; y < yEnd; y++) {
            if (z < zBuf[j]) {
              const w = 1 / invW;
              const tx = ((uw * w * texWidth) | 0) % texWidth;
              const ty = ((vw * w * texHeight) | 0) % texHeight;
              const c = texBuf[tx * texHeight + ty];
              if (c != 0) {
                zBuf[j] = z;
                baseBuf[j] = c;
                levelBuf[j] = level;
                contribBuf[j] = contrib;
                if (slots > 1) {
                  // zeros too, or a hidden surface's share would stay behind
                  let p = j;
                  for (let s = 1; s < slots; s++) {
                    p += planeSize;
                    contribBuf[p] = faceContribBuf[firstContrib + s];
                  }
                }
                pixelsWritten++;
              }
            }
            j++;
            z += dzdy;
            invW += dInvWdy;
            uw += duwdy;
            vw += dvwdy;
          }
        }
      }

      this._trianglesRasterized += triangleCount;
      this._pixelsTested += pixelsTested;
      this._pixelsWritten += pixelsWritten;
    }

    // straight onto target, without the G-buffer. does its own culling, so it doesn't
    // need GeometryStage.setup
    public drawWireframe(geometry: GeometryStage, target: Image) {
      let trianglesCulled = 0;
      let trianglesRasterized = 0;

      const indicesBuf = geometry._indicesBuf;
      const vertexBuf = geometry._vertexBuf;
      const faceBuf = geometry._faceBuf;
      const triangleCount = geometry._triangleCount;
      const cullType = geometry._cullType;
      const matType = this._matType;
      let color = matType == 0 ? this._matSingleColor : 1;
      for (let i = 0; i < triangleCount; i++) {
        const o0 = indicesBuf[i * 3] * VERTEX_STRIDE;
        const o1 = indicesBuf[i * 3 + 1] * VERTEX_STRIDE;
        const o2 = indicesBuf[i * 3 + 2] * VERTEX_STRIDE;
        const v0x = vertexBuf[o0];
        const v0y = vertexBuf[o0 + 1];
        const v1x = vertexBuf[o1];
        const v1y = vertexBuf[o1 + 1];
        const v2x = vertexBuf[o2];
        const v2y = vertexBuf[o2 + 1];
        // same cull test as _drawFlat
        const area2 = (v1x - v0x) * (v2y - v0y) - (v2x - v0x) * (v1y - v0y);
        if (area2 == 0 || (cullType != 0 && area2 * cullType > 0)) {
          trianglesCulled++;
          continue;
        }
        trianglesRasterized++;
        if (matType == 1) {
          color = this._matFaceColors[faceBuf[i]];
        }
        // whole numbers are pixel centres, and drawLine truncates
        const x0 = Math.round(v0x);
        const y0 = Math.round(v0y);
        const x1 = Math.round(v1x);
        const y1 = Math.round(v1y);
        const x2 = Math.round(v2x);
        const y2 = Math.round(v2y);
        target.drawLine(x0, y0, x1, y1, color);
        target.drawLine(x1, y1, x2, y2, color);
        target.drawLine(x2, y2, x0, y0, color);
      }

      geometry._trianglesCulled += trianglesCulled;
      this._trianglesRasterized += trianglesRasterized;
    }
  }
}
