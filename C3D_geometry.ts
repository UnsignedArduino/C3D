namespace C3D {
  export const VERTEX_STRIDE = 6; // x, y, z, w, u, v

  // Layout of _triBuf, per triangle. v0, v1 and v2 are its corners sorted by x, a is
  // the edge from v0 to v1, b the edge from v0 to v2:
  //   v0x v0y v0z  v1x v1y  dzdx dzdy
  //   dy/dx of the long edge (v0 to v2) and both short ones (v0 to v1, v1 to v2)
  //   ax ay bx by  twice the signed area (for the gradients of other attributes)
  // A triangle with no pixel columns (start >= end) has nothing written here
  export const TRI_STRIDE = 15;
  // Layout of _triIntBuf, per triangle. Kept apart from the decimals because V8
  // stores whole numbers differently (simulator-performance.md §1):
  //   original face,  start, middle and end column,  where v0 v1 v2 are in _vertexBuf
  export const TRI_INT_STRIDE = 7;

  // Turns one model's mesh into triangles in pixel coordinates, for any camera.
  // The main pass and the shadow pass share one of these, and whoever calls
  // begin() next overwrites the results.
  //
  // Internal, like the other render stages (Rasterizer, Lighting, ShadowPass).
  // Fields starting with _ are what the next stage reads: hot loops copy them into
  // locals first (simulator-performance.md §1).
  export class GeometryStage {
    // the model being processed
    private _positions: number[];
    private _indices: number[];
    private _uvs: number[]; // null if they aren't needed
    private _mvp: Mat4;
    private _viewWidth: number = 0;
    private _viewHeight: number = 0;

    // results
    public _vertexBuf: number[] = []; // x, y, z, w, u, v
    public _vertexCount: number = 0;
    // set by clip, to its own arrays or, if nothing needed clipping, to the mesh's
    // indices and _allFaces. only read them
    public _indicesBuf: number[]; // holds triangles, three indices into vertexBuf
    public _faceBuf: number[]; // holds the original face index of each triangle
    public _triangleCount: number = 0;
    // results of setup, one entry per triangle that survived culling
    public _triBuf: number[] = []; // see TRI_STRIDE
    public _triIntBuf: number[] = []; // see TRI_INT_STRIDE
    public _cullType: number = 0; // 1 culls back faces, -1 front faces, 0 none

    private _clipCodeBuf: number[] = []; // holds clip codes for each vertex
    private _anyOutside: boolean; // is any vertex outside any plane
    private _clippedIndices: number[] = [];
    private _clippedFaces: number[] = [];
    private _allFaces: number[] = []; // 0, 1, 2, ... as long as any mesh needed
    // clipper scratch polygons, same vertex layout as vertexBuf. they never shrink,
    // the clipper keeps its own counts
    private _clipPolyA: number[] = [];
    private _clipPolyB: number[] = [];

    // totals since resetCounts(), see RendererStats
    public _trianglesInput: number = 0;
    public _trianglesTrivialReject: number = 0;
    public _trianglesTrivialAccept: number = 0;
    public _trianglesClipped: number = 0;
    public _trianglesClippedAway: number = 0;
    public _trianglesClipOutput: number = 0;
    public _trianglesCulled: number = 0;

    public constructor() {
      this._mvp = new Mat4();
    }

    public resetCounts() {
      this._trianglesInput = 0;
      this._trianglesTrivialReject = 0;
      this._trianglesTrivialAccept = 0;
      this._trianglesClipped = 0;
      this._trianglesClippedAway = 0;
      this._trianglesClipOutput = 0;
      this._trianglesCulled = 0;
    }

    public static definitelyOutsideFrustum(
      model: Model,
      camera: Camera,
    ): boolean {
      const we = model.worldMatrix.e;
      const r = model.mesh.boundingRadius * model.worldMatrix.maxScaleOnAxis();
      return !camera.frustum.sphereInFrustum(we[12], we[13], we[14], r);
    }

    // call this, then transform, clip, project and setup, in that order. camera must have
    // had updateMatrices called with the same width and height
    public begin(
      model: Model,
      camera: Camera,
      width: number,
      height: number,
      needUVs: boolean,
    ) {
      const mesh = model.mesh;
      this._positions = mesh.positions;
      this._indices = mesh.indices;
      this._uvs = needUVs ? mesh.uvs : null;
      this._viewWidth = width;
      this._viewHeight = height;
      this._vertexCount = (mesh.positions.length / 3) | 0;
      this._triangleCount = (mesh.indices.length / 3) | 0;
      this._mvp.multiplyAWithB(camera.viewProjectionMatrix, model.worldMatrix);
      this._fetchCull(model);
    }

    private _fetchCull(model: Model) {
      switch (model.material.cull) {
        case CullMode.None: {
          this._cullType = 0;
          break;
        }
        case CullMode.Back: {
          this._cullType = 1;
          break;
        }
        case CullMode.Front: {
          this._cullType = -1;
          break;
        }
        default: {
          throw "Unknown cull mode";
        }
      }
      if (model.worldMatrix.determinant3() < 0) {
        this._cullType *= -1;
      }
    }

    public transform() {
      const positions = this._positions;
      const vertexBuf = this._vertexBuf;
      const clipCodeBuf = this._clipCodeBuf;
      const e = this._mvp.e;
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
      const vertexCount = this._vertexCount;
      let allCodes = 0;
      for (let i = 0; i < vertexCount; i++) {
        const x = positions[i * 3];
        const y = positions[i * 3 + 1];
        const z = positions[i * 3 + 2];
        // clip
        const cx = m00 * x + m01 * y + m02 * z + m03;
        const cy = m10 * x + m11 * y + m12 * z + m13;
        const cz = m20 * x + m21 * y + m22 * z + m23;
        const cw = m30 * x + m31 * y + m32 * z + m33;
        const s = i * VERTEX_STRIDE;
        vertexBuf[s] = cx;
        vertexBuf[s + 1] = cy;
        vertexBuf[s + 2] = cz;
        vertexBuf[s + 3] = cw;
        // set clip bits
        let clipCode = 0;
        // clipCode |= ClipPlane.Left * +(cx < -cw); is just as "slow"
        if (cx < -cw) {
          clipCode |= ClipPlane.Left;
        }
        if (cx > cw) {
          clipCode |= ClipPlane.Right;
        }
        if (cy < -cw) {
          clipCode |= ClipPlane.Bottom;
        }
        if (cy > cw) {
          clipCode |= ClipPlane.Top;
        }
        if (cz < -cw) {
          clipCode |= ClipPlane.Near;
        }
        if (cz > cw) {
          clipCode |= ClipPlane.Far;
        }
        clipCodeBuf[i] = clipCode;
        allCodes |= clipCode;
      }
      // if the model is textured, copy over the UVs
      if (this._uvs != null) {
        const uvsBuf = this._uvs;
        for (let i = 0; i < vertexCount; i++) {
          const s = i * VERTEX_STRIDE;
          vertexBuf[s + 4] = uvsBuf[i * 2];
          vertexBuf[s + 5] = uvsBuf[i * 2 + 1];
        }
      } else {
        // assign 0 so it's not undef
        for (let i = 0; i < vertexCount; i++) {
          const s = i * VERTEX_STRIDE;
          vertexBuf[s + 4] = 0;
          vertexBuf[s + 5] = 0;
        }
      }
      this._anyOutside = allCodes != 0;
    }

    public clip() {
      const triangleCount = this._triangleCount;
      this._trianglesInput += triangleCount;
      // every triangle is a trivial accept, so the mesh's own indices will do
      if (!this._anyOutside) {
        const allFaces = this._allFaces;
        for (let i = allFaces.length; i < triangleCount; i++) {
          allFaces.push(i);
        }
        this._indicesBuf = this._indices;
        this._faceBuf = allFaces;
        this._trianglesTrivialAccept += triangleCount;
        return;
      }

      let trianglesTrivialReject = 0;
      let trianglesTrivialAccept = 0;
      let trianglesClipped = 0;
      let trianglesClippedAway = 0;
      let trianglesClipOutput = 0;

      const indices = this._indices;
      const vertexBuf = this._vertexBuf;
      const clipCodeBuf = this._clipCodeBuf;
      const indicesBuf = this._clippedIndices;
      const faceBuf = this._clippedFaces;
      this._indicesBuf = indicesBuf;
      this._faceBuf = faceBuf;
      // these two swap after every plane, which one is which doesn't matter
      let polyA = this._clipPolyA;
      let polyB = this._clipPolyB;
      let indicesBufCount = 0;
      let faceBufCount = 0;
      let vertexBufCount = this._vertexCount * VERTEX_STRIDE;
      for (let i = 0; i < triangleCount; i++) {
        const v0 = indices[i * 3];
        const v1 = indices[i * 3 + 1];
        const v2 = indices[i * 3 + 2];
        const c0 = clipCodeBuf[v0];
        const c1 = clipCodeBuf[v1];
        const c2 = clipCodeBuf[v2];
        // trivial reject
        if ((c0 & c1 & c2) != 0) {
          // in the original code we don't emit the triangle
          trianglesTrivialReject++;
        }
        // trivial accept
        else if ((c0 | c1 | c2) == 0) {
          // in the original code we emit the full triangle
          indicesBuf[indicesBufCount++] = v0;
          indicesBuf[indicesBufCount++] = v1;
          indicesBuf[indicesBufCount++] = v2;
          faceBuf[faceBufCount++] = i;
          trianglesTrivialAccept++;
        }
        // partial clip
        else {
          trianglesClipped++;
          const v0Off = v0 * VERTEX_STRIDE;
          const v1Off = v1 * VERTEX_STRIDE;
          const v2Off = v2 * VERTEX_STRIDE;
          for (let j = 0; j < VERTEX_STRIDE; j++) {
            polyA[j] = vertexBuf[v0Off + j];
            polyA[VERTEX_STRIDE + j] = vertexBuf[v1Off + j];
            polyA[2 * VERTEX_STRIDE + j] = vertexBuf[v2Off + j];
          }
          let polyACount = 3;
          let polyBCount = 0;
          const planesToClip = c0 | c1 | c2;
          let prevOff: number;
          let prevD;
          let isDead = false;
          for (let p = 0; p < 6; p++) {
            const plane = 1 << p;
            if ((planesToClip & plane) == 0) {
              continue;
            }
            const planeOffset = p * 4;
            const a = PLANES[planeOffset];
            const b = PLANES[planeOffset + 1];
            const c = PLANES[planeOffset + 2];
            const d = PLANES[planeOffset + 3];
            prevOff = (polyACount - 1) * VERTEX_STRIDE;
            prevD =
              a * polyA[prevOff] +
              b * polyA[prevOff + 1] +
              c * polyA[prevOff + 2] +
              d * polyA[prevOff + 3];
            polyBCount = 0;
            for (let j = 0; j < polyACount; j++) {
              const currOff = j * VERTEX_STRIDE;
              const currD =
                a * polyA[currOff] +
                b * polyA[currOff + 1] +
                c * polyA[currOff + 2] +
                d * polyA[currOff + 3];
              if (currD >= 0) {
                // if inside
                if (prevD < 0) {
                  // if prev outside
                  // emit intersection of curr and prev into polyB
                  const t = currD / (currD - prevD);
                  for (let k = 0; k < VERTEX_STRIDE; k++) {
                    // equal values skip the maths, t * 0 makes V8 throw away
                    // its optimized code (simulator-performance.md §1)
                    const from = polyA[currOff + k];
                    const to = polyA[prevOff + k];
                    polyB[polyBCount * VERTEX_STRIDE + k] =
                      from == to ? from : from + t * (to - from);
                  }
                  polyBCount++;
                }
                // emit cur into polyB
                for (let k = 0; k < VERTEX_STRIDE; k++) {
                  polyB[polyBCount * VERTEX_STRIDE + k] = polyA[currOff + k];
                }
                polyBCount++;
              } else if (prevD >= 0) {
                // if prev inside
                // emit intersection of prev and curr into polyB
                const t = prevD / (prevD - currD);
                for (let k = 0; k < VERTEX_STRIDE; k++) {
                  const from = polyA[prevOff + k];
                  const to = polyA[currOff + k];
                  polyB[polyBCount * VERTEX_STRIDE + k] =
                    from == to ? from : from + t * (to - from);
                }
                polyBCount++;
              }
              prevOff = currOff;
              prevD = currD;
            }
            // swap polyA and polyB and their counts
            const tmp = polyA;
            polyA = polyB;
            polyB = tmp;
            const tmpCount = polyACount;
            polyACount = polyBCount;
            polyBCount = tmpCount;
            // if count < 3, triangle is fully clipped, don't emit
            if (polyACount < 3) {
              isDead = true;
              break;
            }
          }
          if (isDead) {
            trianglesClippedAway++;
            continue;
          }
          // append polyA verts to vertexBuf starting at vertexBufCount, base index
          const base = vertexBufCount / VERTEX_STRIDE;
          for (let j = 0; j < polyACount * VERTEX_STRIDE; j++) {
            vertexBuf[vertexBufCount++] = polyA[j];
          }
          // fan out
          for (let j = 1; j < polyACount - 1; j++) {
            indicesBuf[indicesBufCount++] = base;
            indicesBuf[indicesBufCount++] = base + j;
            indicesBuf[indicesBufCount++] = base + j + 1;
            faceBuf[faceBufCount++] = i;
          }
          trianglesClipOutput += polyACount - 2;
        }
      }
      this._triangleCount = (indicesBufCount / 3) | 0;
      this._vertexCount = (vertexBufCount / VERTEX_STRIDE) | 0;

      this._trianglesTrivialReject += trianglesTrivialReject;
      this._trianglesTrivialAccept += trianglesTrivialAccept;
      this._trianglesClipped += trianglesClipped;
      this._trianglesClippedAway += trianglesClippedAway;
      this._trianglesClipOutput += trianglesClipOutput;
    }

    public project() {
      const vertexCount = this._vertexCount;
      const vertexBuf = this._vertexBuf;
      const textured = this._uvs != null;
      const halfWidth = 0.5 * this._viewWidth;
      const halfWidthSub = halfWidth - 0.5 + NUDGE_XY;
      const halfHeight = 0.5 * this._viewHeight;
      const halfHeightSub = halfHeight - 0.5 + NUDGE_XY;
      for (let i = 0; i < vertexCount; i++) {
        const ii = i * VERTEX_STRIDE;
        const w = vertexBuf[ii + 3];
        if (w <= 0) {
          continue; // it'll never be referenced
        }
        const invW = 1 / w;
        // x * invW * halfW + (halfW - 0.5)
        vertexBuf[ii] =
          vertexBuf[ii] * invW * halfWidth + halfWidthSub + i * NUDGE_X_STEP;
        // -y * invW * halfH + (halfH - 0.5) (y flip)
        vertexBuf[ii + 1] =
          -vertexBuf[ii + 1] * invW * halfHeight +
          halfHeightSub +
          i * NUDGE_Y_STEP;
        // z * invW (NDC Z)
        // i + 1 because 0 * NUDGE_Z_STEP is exactly 0, which made V8 throw this
        // function's optimized code away about once a frame. check a deopt log
        // after changing anything in this loop (simulator-performance.md §1)
        vertexBuf[ii + 2] =
          vertexBuf[ii + 2] * invW + NUDGE_ZUV + (i + 1) * NUDGE_Z_STEP;
        // invW (for perspective correct UVs)
        vertexBuf[ii + 3] = invW + NUDGE_INVW;
        // u and v are multiplied by invW. otherwise nothing reads them
        if (textured) {
          vertexBuf[ii + 4] = vertexBuf[ii + 4] * invW + NUDGE_ZUV;
          vertexBuf[ii + 5] = vertexBuf[ii + 5] * invW + NUDGE_ZUV;
        }
      }
    }

    // Culls faces, and works out everything the rasterizers need to know about a
    // triangle before they walk its columns. This is a pass of its own because a
    // call per triangle inside a rasterizer makes it several times slower, and
    // because these locals would push the textured one towards the 128 frame
    // properties cliff (simulator-performance.md §1).
    public setup() {
      const indicesBuf = this._indicesBuf;
      const vertexBuf = this._vertexBuf;
      const faceBuf = this._faceBuf;
      const triBuf = this._triBuf;
      const triIntBuf = this._triIntBuf;
      const triangleCount = this._triangleCount;
      const cullType = this._cullType;
      const width = this._viewWidth;
      // skipped triangles would leave holes, which make the array slow to read
      while (triBuf.length < triangleCount * TRI_STRIDE) {
        triBuf.push(NUDGE_ZUV);
      }
      let count = 0;
      for (let i = 0; i < triangleCount; i++) {
        let o0 = indicesBuf[i * 3] * VERTEX_STRIDE;
        let o1 = indicesBuf[i * 3 + 1] * VERTEX_STRIDE;
        let o2 = indicesBuf[i * 3 + 2] * VERTEX_STRIDE;
        let v0x = vertexBuf[o0];
        let v0y = vertexBuf[o0 + 1];
        let v1x = vertexBuf[o1];
        let v1y = vertexBuf[o1 + 1];
        let v2x = vertexBuf[o2];
        let v2y = vertexBuf[o2 + 1];
        // the z component of the cross product of two edges (twice the area of the
        // triangle)
        // negative when triangle facing camera AND triangle is wound
        // counter-clockwise in screen space
        // equal to 0 when triangle is degenerate
        let area2 = (v1x - v0x) * (v2y - v0y) - (v2x - v0x) * (v1y - v0y);
        // cullType is 1 for backface cull (keep front)
        // cullType is -1 for frontface cull (keep back)
        if (area2 == 0 || (cullType != 0 && area2 * cullType > 0)) {
          continue;
        }
        // sort corners by x, so o0 is left, o1 is middle, o2 is right
        if (vertexBuf[o0] > vertexBuf[o1]) {
          const tmp = o0;
          o0 = o1;
          o1 = tmp;
        }
        if (vertexBuf[o1] > vertexBuf[o2]) {
          const tmp = o1;
          o1 = o2;
          o2 = tmp;
        }
        if (vertexBuf[o0] > vertexBuf[o1]) {
          const tmp = o0;
          o0 = o1;
          o1 = tmp;
        }
        v0x = vertexBuf[o0];
        v1x = vertexBuf[o1];
        v2x = vertexBuf[o2];

        // | 0 turns a -0 into 0, which isn't a whole number to V8
        const startX = Math.ceil(v0x) | 0;
        const middleX = Math.ceil(v1x) | 0;
        const endX = Math.ceil(v2x) | 0;
        const n = count * TRI_INT_STRIDE;
        triIntBuf[n] = faceBuf[i];
        triIntBuf[n + 1] = startX < 0 ? 0 : startX;
        triIntBuf[n + 2] = middleX < 0 ? 0 : middleX > width ? width : middleX;
        triIntBuf[n + 3] = endX > width ? width : endX;
        triIntBuf[n + 4] = o0;
        triIntBuf[n + 5] = o1;
        triIntBuf[n + 6] = o2;

        // a triangle that falls between two columns covers no pixels. the
        // rasterizers still get it, for the stats, but never use the rest
        if (startX < endX) {
          v0y = vertexBuf[o0 + 1];
          const v0z = vertexBuf[o0 + 2];
          v1y = vertexBuf[o1 + 1];
          v2y = vertexBuf[o2 + 1];
          const ax = v1x - v0x;
          const ay = v1y - v0y;
          const az = vertexBuf[o1 + 2] - v0z;
          const bx = v2x - v0x;
          const by = v2y - v0y;
          const bz = vertexBuf[o2 + 2] - v0z;
          area2 = ax * by - bx * ay;

          const f = count * TRI_STRIDE;
          triBuf[f] = v0x;
          triBuf[f + 1] = v0y;
          triBuf[f + 2] = v0z;
          triBuf[f + 3] = v1x;
          triBuf[f + 4] = v1y;
          triBuf[f + 5] = (az * by - ay * bz) / area2;
          triBuf[f + 6] = (ax * bz - az * bx) / area2;
          triBuf[f + 7] = (v2y - v0y) / (v2x - v0x);
          triBuf[f + 8] = (v1y - v0y) / (v1x - v0x);
          triBuf[f + 9] = (v2y - v1y) / (v2x - v1x);
          triBuf[f + 10] = ax;
          triBuf[f + 11] = ay;
          triBuf[f + 12] = bx;
          triBuf[f + 13] = by;
          triBuf[f + 14] = area2;
        }
        count++;
      }
      this._trianglesCulled += triangleCount - count;
      this._triangleCount = count;
    }
  }

  // ClipPlane and PLANES must be kept in the same order
  enum ClipPlane {
    Near = 0b1,
    Far = 0b10,
    Left = 0b100,
    Right = 0b1000,
    Bottom = 0b10000,
    Top = 0b100000,
  }

  const PLANES = [
    0,
    0,
    1,
    1, // near first
    0,
    0,
    -1,
    1, // far
    1,
    0,
    0,
    1, // left
    -1,
    0,
    0,
    1, // right
    0,
    1,
    0,
    1, // bottom
    0,
    -1,
    0,
    1, // top
  ];

  // Added to projected values so they, and the differences between two vertices,
  // almost never land on an exact whole number. V8 stores those differently from
  // decimals, and each one that reaches the rasterizers can make it throw away
  // their optimized code, which shows up as stutter (simulator-performance.md
  // §1). The steps are multiplied by the vertex index, so two vertices with the
  // same x, y or z (common after clipping) don't subtract to exactly 0. Far
  // smaller than a pixel or texel.
  const NUDGE_XY = 1.1e-7;
  const NUDGE_ZUV = 1.7e-9;
  const NUDGE_INVW = 1.9e-12;
  const NUDGE_X_STEP = 1e-9;
  const NUDGE_Y_STEP = 1.3e-9;
  const NUDGE_Z_STEP = 1e-12;
}
