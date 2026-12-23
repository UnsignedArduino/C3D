namespace C3D {
  export class Scene extends Object3D {
    public background: number = 0;
    // drawn over background from the top left, unscaled. colour 0 and anything
    // the image doesn't cover show background
    public backgroundImage: Image = null;
    public ambient: number = 0.2;
    // add fog later

    // pxt needs an explicit constructor for field initializers
    public constructor() {
      super();
    }
  }

  // only updated while Renderer.collectStats is on, otherwise it keeps the values
  // from the last frame that collected
  export class RendererStats {
    // all times are in micros
    public timeElapsed = 0;
    public timeModelCollect = 0;
    // these two are 0 on frames without a shadow light
    public timeShadowMap = 0; // drawing the scene's depth from the light
    public timeResolve = 0; // testing every pixel against the shadow map
    public timeModelSetupAndMats = 0;
    public timeModelMVPs = 0;
    public timeModelShadeFaces = 0;
    public timeModelVertexTrans = 0;
    public timeModelTriangleClip = 0;
    public timeModelProjection = 0;
    public timeModelRasterize = 0;

    public modelsVisible = 0;
    public modelsRendered = 0;
    public modelsCulled = 0;

    // per frame, these two always hold:
    //   trianglesInput = trianglesTrivialReject + trianglesTrivialAccept + trianglesClipped
    //   trianglesTrivialAccept + trianglesClipOutput = trianglesCulled + trianglesRasterized
    // trianglesInput only counts models that passed frustum culling
    public trianglesInput = 0;
    public trianglesTrivialReject = 0;
    public trianglesTrivialAccept = 0;
    public trianglesClipped = 0; // sent to the clipper
    public trianglesClippedAway = 0; // sent to the clipper, nothing left
    public trianglesClipOutput = 0; // fan triangles the clipper emitted

    public trianglesCulled = 0;
    public trianglesRasterized = 0;
    public pixelsTested = 0;
    public pixelsWritten = 0;

    public constructor() {}
  }

  export class Renderer {
    private _target: Image;

    private _zBuf: number[] = [];
    private _frameBuf: Buffer;

    // scratch vars for every model render
    private _mvpMat4: Mat4;
    private _cullType: number;
    // bufs
    private _modelPositions: number[];
    private _vertexBuf: number[] = []; // x, y, z, w, uv
    private _vertexBufCount: number = 0;

    private _viewWidth: number = 0;
    private _viewHeight: number = 0;

    private _vertexCount: number = 0;
    private _triangleCount: number = 0;

    private _modelIndices: number[] = [];
    private _indicesBuf: number[] = []; // holds triangles, three indices into vertexBuf
    private _indicesBufCount: number = 0;

    private _faceBuf: number[] = []; // holds original triangle indices for materials data
    private _faceBufCount: number = 0;

    private _faceShadeBuf: number[] = []; // holds level << 4 for each original face

    private _clipCodeBuf: number[] = []; // holds clip codes for each vertex
    private _clipCodeBufCount: number = 0;

    // clipper scratch polygons, same vertex layout as vertexBuf. they never shrink,
    // the clipper keeps its own counts
    private _clipPolyA: number[] = [];
    private _clipPolyB: number[] = [];

    private _inShadowPass: boolean = false; // for stat collection in triangle clip and fan

    // scene traversal scratch, both are empty between frames
    private _traverseStack: Object3D[] = [];
    private _models: Model[] = [];

    private _modelUVs: number[] = [];
    // material data
    private _matType: number;
    private _matSingleColor: number;
    private _matFaceColors: number[];
    private _matTexture: Image;
    private _matTextureBuffer: Buffer;

    // light data
    private _lights: Light[] = [];
    private _lightCount: number = 0;
    private _lightBuf: number[] = []; // x, y, z, i(ntensity)
    private _lightTransformedBuf: number[] = []; // same as above but per model rotated into
    private _normalMat: Mat3;

    // shadow data
    private _shadowLight: DirectionalLight = null;
    private _shadowLightIndex: number = -1;
    private _faceLevelBuf: number[] = []; // U x 16 for each original face
    private _faceContribBuf: number[] = []; // C x 16 for each original face
    private _baseBuf: Buffer = null; // these three are the g buffer
    private _levelBuf: Buffer = null;
    private _contribBuf: Buffer = null;
    private _resolveMat: Mat4;
    private _scratchMat: Mat4;
    private _receiverBiasBuf: number[] = [];

    // debug view: draws triangle edges instead of filling them. there is no depth
    // test, but face culling still applies. textured models are drawn in colour 1
    public wireframe: boolean = false;
    public collectStats: boolean = false;
    public readonly stats: RendererStats;

    public constructor(target: Image) {
      this._target = target;
      const w = this._target.width;
      const h = this._target.height;
      // set up z buffer, this works
      this._zBuf[w * h - 1] = 2;
      this._zBuf.fill(2);
      // set up framebuffer
      this._frameBuf = Buffer.create(w * h);
      // set up some more scratch vars
      this._mvpMat4 = new Mat4();
      this.stats = new RendererStats();
      // allocate the texture buffer for something small
      this._matTextureBuffer = control.createBuffer(256);
      this._normalMat = new Mat3();
      this._resolveMat = new Mat4();
      this._scratchMat = new Mat4();
    }

    // for now, breaking code up into functions, even if they are "expensive"
    // they are only at worst per model, if actually bad will inline later
    // get is a static helper for something simple
    // fetch will assign results to class fields, for more complex things
    private _fetchModelsAndLights(scene: Scene) {
      // traverse the scene tree for models
      // order doesn't matter because of z buffer
      const stack = this._traverseStack;
      const models = this._models;
      const lights = this._lights;
      // a throw in the middle of the last frame can leave models behind
      // (models.length = 0 compiles, but crashes the simulator)
      while (models.length > 0) {
        models.pop();
      }
      while (lights.length > 0) {
        lights.pop();
      }
      stack.push(scene);
      while (stack.length > 0) {
        const obj = stack.pop();
        if (!obj.visible) {
          continue;
        }
        if (obj instanceof Model) {
          models.push(obj);
        } else if (obj instanceof Light) {
          lights.push(obj);
        }
        for (const child of obj.children) {
          stack.push(child);
        }
      }
    }

    private _flattenLights() {
      const lightBuf = this._lightBuf;
      const lights = this._lights;
      this._lightCount = this._lights.length;
      for (let i = 0; i < lights.length; i++) {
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
      }
    }

    private _fetchMaterials(model: Model) {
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
        if (
          this._modelUVs == null ||
          this._modelUVs.length / 2 != model.mesh.positions.length / 3
        ) {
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

    private static _modelDefinitelyOutsideFrustum(
      model: Model,
      camera: Camera,
    ): boolean {
      const we = model.worldMatrix.e;
      const r = model.mesh.boundingRadius * model.worldMatrix.maxScaleOnAxis();
      return !camera.frustum.sphereInFrustum(we[12], we[13], we[14], r);
    }

    private _fetchMaterialCull(model: Model) {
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

    private _shadeFaces(model: Model, ambient: number) {
      const faceShadeBuf = this._faceShadeBuf;
      const faceCount = (model.mesh.indices.length / 3) | 0;
      const lightBuf = this._lightBuf;
      const lightTransformedBuf = this._lightTransformedBuf;
      const lightCount = this._lightCount;
      const levels = ShadeTable.global.levels;
      const faceLevelBuf = this._faceLevelBuf;
      const faceContribBuf = this._faceContribBuf;
      const toFixed = (levels - 1) * 16; // brightness 1.0 becomes this (112 for 8 levels)
      const shadowIndex = model.receiveShadow ? this._shadowLightIndex : -1;
      const shadowStrength = this._shadowLight
        ? this._shadowLight.shadow.strength
        : 1;

      if (model.material.shading == ShadingMode.Unlit) {
        const rows = (levels - 1) << 4;
        for (let i = 0; i < faceCount; i++) {
          faceShadeBuf[i] = rows;
          faceLevelBuf[i] = toFixed; // full brightness
          faceContribBuf[i] = 0; // the sun adds nothing, so there's nothing to remove
        }
        return;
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
          let c = 0;
          for (let j = 0; j < lightCount; j++) {
            // faceNormal dotted with the light > 0, then add intensity
            const o = j * LIGHT_STRIDE;
            const dot =
              nx * lightTransformedBuf[o] +
              ny * lightTransformedBuf[o + 1] +
              nz * lightTransformedBuf[o + 2];

            if (dot > 0) {
              const add = dot * lightTransformedBuf[o + 3];
              b += add;
              if (j == shadowIndex) {
                c = add * shadowStrength;
              }
            }
          }
          // round and clamp
          let level = (b * (levels - 1) + 0.5) | 0;
          level = level < 0 ? 0 : level > levels - 1 ? levels - 1 : level;
          faceShadeBuf[i] = level << 4;
          const u = (b * toFixed + 0.5) | 0;
          faceLevelBuf[i] = u < 0 ? 0 : u > 255 ? 255 : u;
          const cc = (c * toFixed + 0.5) | 0;
          faceContribBuf[i] = cc < 0 ? 0 : cc > 255 ? 255 : cc;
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
          let c = 0;
          for (let j = 0; j < lightCount; j++) {
            // faceNormal dotted with the light > 0, then add intensity
            const o = j * LIGHT_STRIDE;
            const dot =
              nx * lightTransformedBuf[o] +
              ny * lightTransformedBuf[o + 1] +
              nz * lightTransformedBuf[o + 2];

            if (dot > 0) {
              const add = dot * invLen * lightTransformedBuf[o + 3];
              b += add;
              if (j == shadowIndex) {
                c = add * shadowStrength;
              }
            }
          }
          // round and clamp
          let level = (b * (levels - 1) + 0.5) | 0;
          level = level < 0 ? 0 : level > levels - 1 ? levels - 1 : level;
          faceShadeBuf[i] = level << 4;
          const u = (b * toFixed + 0.5) | 0;
          faceLevelBuf[i] = u < 0 ? 0 : u > 255 ? 255 : u;
          const cc = (c * toFixed + 0.5) | 0;
          faceContribBuf[i] = cc < 0 ? 0 : cc > 255 ? 255 : cc;
        }
      }
    }

    private _vertexTransformAndClip() {
      const positions = this._modelPositions;
      const vertexBuf = this._vertexBuf;
      const clipCodeBuf = this._clipCodeBuf;
      const e = this._mvpMat4.e;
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
      }
      // if the model is textured, copy over the UVs
      if (this._matType == 2) {
        const uvsBuf = this._modelUVs;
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
      this._vertexBufCount = vertexCount * VERTEX_STRIDE;
      this._clipCodeBufCount = vertexCount;
    }

    private _triangleClipAndFan() {
      let trianglesInput = 0;
      let trianglesTrivialReject = 0;
      let trianglesTrivialAccept = 0;
      let trianglesClipped = 0;
      let trianglesClippedAway = 0;
      let trianglesClipOutput = 0;

      const indices = this._modelIndices;
      const vertexBuf = this._vertexBuf;
      const clipCodeBuf = this._clipCodeBuf;
      const indicesBuf = this._indicesBuf;
      const faceBuf = this._faceBuf;
      // these two swap after every plane, which one is which doesn't matter
      let polyA = this._clipPolyA;
      let polyB = this._clipPolyB;
      let indicesBufCount = 0;
      let faceBufCount = 0;
      let vertexBufCount = this._vertexBufCount;
      const triangleCount = this._triangleCount;
      trianglesInput += triangleCount;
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
      this._indicesBufCount = indicesBufCount;
      this._faceBufCount = faceBufCount;
      this._vertexBufCount = vertexBufCount;

      if (this.collectStats && !this._inShadowPass) {
        this.stats.trianglesInput += trianglesInput;
        this.stats.trianglesTrivialReject += trianglesTrivialReject;
        this.stats.trianglesTrivialAccept += trianglesTrivialAccept;
        this.stats.trianglesClipped += trianglesClipped;
        this.stats.trianglesClippedAway += trianglesClippedAway;
        this.stats.trianglesClipOutput += trianglesClipOutput;
      }
    }

    private _projection() {
      const vertexCount = this._vertexCount;
      const vertexBuf = this._vertexBuf;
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
        vertexBuf[ii + 2] =
          vertexBuf[ii + 2] * invW + NUDGE_ZUV + i * NUDGE_Z_STEP;
        // invW (for perspective correct UVs)
        vertexBuf[ii + 3] = invW + NUDGE_INVW;
        // u and v are multiplied by invW
        vertexBuf[ii + 4] = vertexBuf[ii + 4] * invW + NUDGE_ZUV;
        vertexBuf[ii + 5] = vertexBuf[ii + 5] * invW + NUDGE_ZUV;
      }
    }

    private _rasterize() {
      let trianglesCulled = 0;
      let trianglesRasterized = 0;
      let pixelsTested = 0;
      let pixelsWritten = 0;

      const indicesBuf = this._indicesBuf;
      const vertexBuf = this._vertexBuf;
      const faceBuf = this._faceBuf;
      const zBuf = this._zBuf;
      const frameBuf = this._frameBuf;
      const triangleCount = this._triangleCount;
      const cullType = this._cullType;
      const width = this._target.width;
      const height = this._target.height;
      const shadeTable = ShadeTable.global.table;
      const faceShadeBuf = this._faceShadeBuf;
      for (let i = 0; i < triangleCount; i++) {
        let i0 = indicesBuf[i * 3];
        let i1 = indicesBuf[i * 3 + 1];
        let i2 = indicesBuf[i * 3 + 2];
        let v0x = vertexBuf[i0 * VERTEX_STRIDE];
        let v0y = vertexBuf[i0 * VERTEX_STRIDE + 1];
        let v0z = vertexBuf[i0 * VERTEX_STRIDE + 2];
        let v1x = vertexBuf[i1 * VERTEX_STRIDE];
        let v1y = vertexBuf[i1 * VERTEX_STRIDE + 1];
        let v1z = vertexBuf[i1 * VERTEX_STRIDE + 2];
        let v2x = vertexBuf[i2 * VERTEX_STRIDE];
        let v2y = vertexBuf[i2 * VERTEX_STRIDE + 1];
        let v2z = vertexBuf[i2 * VERTEX_STRIDE + 2];
        // cross product of edges
        // a is the vector from v0 to v1
        let ax = v1x - v0x;
        let ay = v1y - v0y;
        let az = v1z - v0z;
        // b is the vector from v0 to v2
        let bx = v2x - v0x;
        let by = v2y - v0y;
        let bz = v2z - v0z;
        // get the z component of the cross product (twice the area of the
        // triangle)
        // negative when triangle facing camera AND triangle is wound
        // counter-clockwise in screen space
        // equal to 0 when triangle is degenerate
        let area2 = ax * by - bx * ay;
        // cullType is 1 for backface cull (keep front)
        // cullType is -1 for frontface cull (keep back)
        if (area2 == 0 || (cullType != 0 && area2 * cullType > 0)) {
          // cull this triangle
          trianglesCulled++;
          continue;
        }
        trianglesRasterized++;
        // // test fillTriangle
        // this._target.fillTriangle(
        //   v0x, v0y, v1x, v1y, v2x, v2y,
        //   this._matType == 0 ? this._matSingleColor :
        //   this._matType == 1 ? this._matFaceColors[faceBuf[i]] :
        //   1 // default color for unimplemented TextureMaterial
        // );
        // sort indices by x, so i0 is left, i1 is middle, i2 is right
        if (vertexBuf[i0 * VERTEX_STRIDE] > vertexBuf[i1 * VERTEX_STRIDE]) {
          const tmp = i0;
          i0 = i1;
          i1 = tmp;
        }
        if (vertexBuf[i1 * VERTEX_STRIDE] > vertexBuf[i2 * VERTEX_STRIDE]) {
          const tmp = i1;
          i1 = i2;
          i2 = tmp;
        }
        if (vertexBuf[i0 * VERTEX_STRIDE] > vertexBuf[i1 * VERTEX_STRIDE]) {
          const tmp = i0;
          i0 = i1;
          i1 = tmp;
        }
        v0x = vertexBuf[i0 * VERTEX_STRIDE];
        v0y = vertexBuf[i0 * VERTEX_STRIDE + 1];
        v0z = vertexBuf[i0 * VERTEX_STRIDE + 2];
        v1x = vertexBuf[i1 * VERTEX_STRIDE];
        v1y = vertexBuf[i1 * VERTEX_STRIDE + 1];
        v1z = vertexBuf[i1 * VERTEX_STRIDE + 2];
        v2x = vertexBuf[i2 * VERTEX_STRIDE];
        v2y = vertexBuf[i2 * VERTEX_STRIDE + 1];
        v2z = vertexBuf[i2 * VERTEX_STRIDE + 2];
        // a is the vector from v0 to v1
        ax = v1x - v0x;
        ay = v1y - v0y;
        az = v1z - v0z;
        // b is the vector from v0 to v2
        bx = v2x - v0x;
        by = v2y - v0y;
        bz = v2z - v0z;
        area2 = ax * by - bx * ay;
        const dzdx = (az * by - ay * bz) / area2;
        const dzdy = (ax * bz - az * bx) / area2;

        const startX = Math.ceil(v0x);
        const middleX = Math.ceil(v1x);
        const endX = Math.ceil(v2x);

        const start = startX < 0 ? 0 : startX;
        const middle = middleX < 0 ? 0 : middleX > width ? width : middleX;
        const end = endX > width ? width : endX;

        const longEdgeDydx = (v2y - v0y) / (v2x - v0x);
        const shortEdgeFirstDydx = (v1y - v0y) / (v1x - v0x);
        const shortEdgeSecondDydx = (v2y - v1y) / (v2x - v1x);
        let shortEdgeDydx = shortEdgeFirstDydx;
        let shortEdgeAnchorX = v0x;
        let shortEdgeAnchorY = v0y;
        let singleOrFaceColor = 0; // empty for texture
        if (this._matType == 0) {
          singleOrFaceColor = this._matSingleColor;
        } else if (this._matType == 1) {
          singleOrFaceColor = this._matFaceColors[faceBuf[i]];
        } else {
          throw "Wrong rasterize call for material";
        }
        singleOrFaceColor =
          shadeTable[faceShadeBuf[faceBuf[i]] | singleOrFaceColor];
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
              frameBuf[j] = singleOrFaceColor;
              pixelsWritten++;
            }
            j++;
            z += dzdy;
          }
        }
      }

      if (this.collectStats) {
        this.stats.trianglesCulled += trianglesCulled;
        this.stats.trianglesRasterized += trianglesRasterized;
        this.stats.pixelsTested += pixelsTested;
        this.stats.pixelsWritten += pixelsWritten;
      }
    }

    private _rasterizeTextured() {
      // btw this function is close to the 128 frame properties cliff

      let trianglesCulled = 0;
      let trianglesRasterized = 0;
      let pixelsTested = 0;
      let pixelsWritten = 0;

      const indicesBuf = this._indicesBuf;
      const vertexBuf = this._vertexBuf;
      const faceBuf = this._faceBuf;
      const zBuf = this._zBuf;
      const frameBuf = this._frameBuf;
      const triangleCount = this._triangleCount;
      const cullType = this._cullType;
      const width = this._target.width;
      const height = this._target.height;
      const faceShadeBuf = this._faceShadeBuf;
      const texBuf = this._matTextureBuffer;
      const texWidth = this._matTexture.width;
      const texHeight = this._matTexture.height;
      const shadeTable = ShadeTable.global.table;
      for (let i = 0; i < triangleCount; i++) {
        let i0 = indicesBuf[i * 3];
        let i1 = indicesBuf[i * 3 + 1];
        let i2 = indicesBuf[i * 3 + 2];
        let v0x = vertexBuf[i0 * VERTEX_STRIDE];
        let v0y = vertexBuf[i0 * VERTEX_STRIDE + 1];
        let v0z = vertexBuf[i0 * VERTEX_STRIDE + 2];
        let v0invW; // invW, uw, and vw are read after x swap
        let v0uw;
        let v0vw;
        let v1x = vertexBuf[i1 * VERTEX_STRIDE];
        let v1y = vertexBuf[i1 * VERTEX_STRIDE + 1];
        let v1z = vertexBuf[i1 * VERTEX_STRIDE + 2];
        let v1invW;
        let v1uw;
        let v1vw;
        let v2x = vertexBuf[i2 * VERTEX_STRIDE];
        let v2y = vertexBuf[i2 * VERTEX_STRIDE + 1];
        let v2z = vertexBuf[i2 * VERTEX_STRIDE + 2];
        let v2invW;
        let v2uw;
        let v2vw;
        // cross product of edges
        // a is the vector from v0 to v1
        let ax = v1x - v0x;
        let ay = v1y - v0y;
        let az = v1z - v0z;
        // b is the vector from v0 to v2
        let bx = v2x - v0x;
        let by = v2y - v0y;
        let bz = v2z - v0z;
        // get the z component of the cross product (twice the area of the
        // triangle)
        // negative when triangle facing camera AND triangle is wound
        // counter-clockwise in screen space
        // equal to 0 when triangle is degenerate
        let area2 = ax * by - bx * ay;
        // cullType is 1 for backface cull (keep front)
        // cullType is -1 for frontface cull (keep back)
        if (area2 == 0 || (cullType != 0 && area2 * cullType > 0)) {
          // cull this triangle
          trianglesCulled++;
          continue;
        }
        trianglesRasterized++;
        // // test fillTriangle
        // this._target.fillTriangle(
        //   v0x, v0y, v1x, v1y, v2x, v2y,
        //   this._matType == 0 ? this._matSingleColor :
        //   this._matType == 1 ? this._matFaceColors[faceBuf[i]] :
        //   1 // default color for unimplemented TextureMaterial
        // );
        // sort indices by x, so i0 is left, i1 is middle, i2 is right
        if (vertexBuf[i0 * VERTEX_STRIDE] > vertexBuf[i1 * VERTEX_STRIDE]) {
          const tmp = i0;
          i0 = i1;
          i1 = tmp;
        }
        if (vertexBuf[i1 * VERTEX_STRIDE] > vertexBuf[i2 * VERTEX_STRIDE]) {
          const tmp = i1;
          i1 = i2;
          i2 = tmp;
        }
        if (vertexBuf[i0 * VERTEX_STRIDE] > vertexBuf[i1 * VERTEX_STRIDE]) {
          const tmp = i0;
          i0 = i1;
          i1 = tmp;
        }
        v0x = vertexBuf[i0 * VERTEX_STRIDE];
        v0y = vertexBuf[i0 * VERTEX_STRIDE + 1];
        v0z = vertexBuf[i0 * VERTEX_STRIDE + 2];
        v0invW = vertexBuf[i0 * VERTEX_STRIDE + 3];
        v0uw = vertexBuf[i0 * VERTEX_STRIDE + 4];
        v0vw = vertexBuf[i0 * VERTEX_STRIDE + 5];

        v1x = vertexBuf[i1 * VERTEX_STRIDE];
        v1y = vertexBuf[i1 * VERTEX_STRIDE + 1];
        v1z = vertexBuf[i1 * VERTEX_STRIDE + 2];
        v1invW = vertexBuf[i1 * VERTEX_STRIDE + 3];
        v1uw = vertexBuf[i1 * VERTEX_STRIDE + 4];
        v1vw = vertexBuf[i1 * VERTEX_STRIDE + 5];

        v2x = vertexBuf[i2 * VERTEX_STRIDE];
        v2y = vertexBuf[i2 * VERTEX_STRIDE + 1];
        v2z = vertexBuf[i2 * VERTEX_STRIDE + 2];
        v2invW = vertexBuf[i2 * VERTEX_STRIDE + 3];
        v2uw = vertexBuf[i2 * VERTEX_STRIDE + 4];
        v2vw = vertexBuf[i2 * VERTEX_STRIDE + 5];
        // a is the vector from v0 to v1
        ax = v1x - v0x;
        ay = v1y - v0y;
        az = v1z - v0z;
        // b is the vector from v0 to v2
        bx = v2x - v0x;
        by = v2y - v0y;
        bz = v2z - v0z;
        area2 = ax * by - bx * ay;
        const dzdx = (az * by - ay * bz) / area2;
        const dzdy = (ax * bz - az * bx) / area2;

        const startX = Math.ceil(v0x);
        const middleX = Math.ceil(v1x);
        const endX = Math.ceil(v2x);

        const start = startX < 0 ? 0 : startX;
        const middle = middleX < 0 ? 0 : middleX > width ? width : middleX;
        const end = endX > width ? width : endX;

        const longEdgeDydx = (v2y - v0y) / (v2x - v0x);
        const shortEdgeFirstDydx = (v1y - v0y) / (v1x - v0x);
        const shortEdgeSecondDydx = (v2y - v1y) / (v2x - v1x);
        let shortEdgeDydx = shortEdgeFirstDydx;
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

        const shadeRow = faceShadeBuf[faceBuf[i]];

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
                frameBuf[j] = shadeTable[shadeRow | c];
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

      if (this.collectStats) {
        this.stats.trianglesCulled += trianglesCulled;
        this.stats.trianglesRasterized += trianglesRasterized;
        this.stats.pixelsTested += pixelsTested;
        this.stats.pixelsWritten += pixelsWritten;
      }
    }

    private _rasterizeShadowed() {
      let trianglesCulled = 0;
      let trianglesRasterized = 0;
      let pixelsTested = 0;
      let pixelsWritten = 0;

      const indicesBuf = this._indicesBuf;
      const vertexBuf = this._vertexBuf;
      const faceBuf = this._faceBuf;
      const zBuf = this._zBuf;
      const triangleCount = this._triangleCount;
      const cullType = this._cullType;
      const width = this._target.width;
      const height = this._target.height;
      const faceLevelBuf = this._faceLevelBuf;
      const faceContribBuf = this._faceContribBuf;
      const baseBuf = this._baseBuf;
      const levelBuf = this._levelBuf;
      const contribBuf = this._contribBuf;
      for (let i = 0; i < triangleCount; i++) {
        let i0 = indicesBuf[i * 3];
        let i1 = indicesBuf[i * 3 + 1];
        let i2 = indicesBuf[i * 3 + 2];
        let v0x = vertexBuf[i0 * VERTEX_STRIDE];
        let v0y = vertexBuf[i0 * VERTEX_STRIDE + 1];
        let v0z = vertexBuf[i0 * VERTEX_STRIDE + 2];
        let v1x = vertexBuf[i1 * VERTEX_STRIDE];
        let v1y = vertexBuf[i1 * VERTEX_STRIDE + 1];
        let v1z = vertexBuf[i1 * VERTEX_STRIDE + 2];
        let v2x = vertexBuf[i2 * VERTEX_STRIDE];
        let v2y = vertexBuf[i2 * VERTEX_STRIDE + 1];
        let v2z = vertexBuf[i2 * VERTEX_STRIDE + 2];
        // cross product of edges
        // a is the vector from v0 to v1
        let ax = v1x - v0x;
        let ay = v1y - v0y;
        let az = v1z - v0z;
        // b is the vector from v0 to v2
        let bx = v2x - v0x;
        let by = v2y - v0y;
        let bz = v2z - v0z;
        // get the z component of the cross product (twice the area of the
        // triangle)
        // negative when triangle facing camera AND triangle is wound
        // counter-clockwise in screen space
        // equal to 0 when triangle is degenerate
        let area2 = ax * by - bx * ay;
        // cullType is 1 for backface cull (keep front)
        // cullType is -1 for frontface cull (keep back)
        if (area2 == 0 || (cullType != 0 && area2 * cullType > 0)) {
          // cull this triangle
          trianglesCulled++;
          continue;
        }
        trianglesRasterized++;
        // // test fillTriangle
        // this._target.fillTriangle(
        //   v0x, v0y, v1x, v1y, v2x, v2y,
        //   this._matType == 0 ? this._matSingleColor :
        //   this._matType == 1 ? this._matFaceColors[faceBuf[i]] :
        //   1 // default color for unimplemented TextureMaterial
        // );
        // sort indices by x, so i0 is left, i1 is middle, i2 is right
        if (vertexBuf[i0 * VERTEX_STRIDE] > vertexBuf[i1 * VERTEX_STRIDE]) {
          const tmp = i0;
          i0 = i1;
          i1 = tmp;
        }
        if (vertexBuf[i1 * VERTEX_STRIDE] > vertexBuf[i2 * VERTEX_STRIDE]) {
          const tmp = i1;
          i1 = i2;
          i2 = tmp;
        }
        if (vertexBuf[i0 * VERTEX_STRIDE] > vertexBuf[i1 * VERTEX_STRIDE]) {
          const tmp = i0;
          i0 = i1;
          i1 = tmp;
        }
        v0x = vertexBuf[i0 * VERTEX_STRIDE];
        v0y = vertexBuf[i0 * VERTEX_STRIDE + 1];
        v0z = vertexBuf[i0 * VERTEX_STRIDE + 2];
        v1x = vertexBuf[i1 * VERTEX_STRIDE];
        v1y = vertexBuf[i1 * VERTEX_STRIDE + 1];
        v1z = vertexBuf[i1 * VERTEX_STRIDE + 2];
        v2x = vertexBuf[i2 * VERTEX_STRIDE];
        v2y = vertexBuf[i2 * VERTEX_STRIDE + 1];
        v2z = vertexBuf[i2 * VERTEX_STRIDE + 2];
        // a is the vector from v0 to v1
        ax = v1x - v0x;
        ay = v1y - v0y;
        az = v1z - v0z;
        // b is the vector from v0 to v2
        bx = v2x - v0x;
        by = v2y - v0y;
        bz = v2z - v0z;
        area2 = ax * by - bx * ay;
        const dzdx = (az * by - ay * bz) / area2;
        const dzdy = (ax * bz - az * bx) / area2;

        const startX = Math.ceil(v0x);
        const middleX = Math.ceil(v1x);
        const endX = Math.ceil(v2x);

        const start = startX < 0 ? 0 : startX;
        const middle = middleX < 0 ? 0 : middleX > width ? width : middleX;
        const end = endX > width ? width : endX;

        const longEdgeDydx = (v2y - v0y) / (v2x - v0x);
        const shortEdgeFirstDydx = (v1y - v0y) / (v1x - v0x);
        const shortEdgeSecondDydx = (v2y - v1y) / (v2x - v1x);
        let shortEdgeDydx = shortEdgeFirstDydx;
        let shortEdgeAnchorX = v0x;
        let shortEdgeAnchorY = v0y;
        let singleOrFaceColor = 0; // empty for texture
        if (this._matType == 0) {
          singleOrFaceColor = this._matSingleColor;
        } else if (this._matType == 1) {
          singleOrFaceColor = this._matFaceColors[faceBuf[i]];
        } else {
          throw "Wrong rasterize call for material";
        }
        // singleOrFaceColor =
        //   shadeTable[faceShadeBuf[faceBuf[i]] | singleOrFaceColor];
        const face = faceBuf[i]; // this._faceBuf[i] in the textured one
        const level = faceLevelBuf[face];
        const contrib = faceContribBuf[face];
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
              pixelsWritten++;
            }
            j++;
            z += dzdy;
          }
        }
      }

      if (this.collectStats) {
        this.stats.trianglesCulled += trianglesCulled;
        this.stats.trianglesRasterized += trianglesRasterized;
        this.stats.pixelsTested += pixelsTested;
        this.stats.pixelsWritten += pixelsWritten;
      }
    }

    private _rasterizeTexturedShadowed() {
      // btw this function is close to the 128 frame properties cliff

      let trianglesCulled = 0;
      let trianglesRasterized = 0;
      let pixelsTested = 0;
      let pixelsWritten = 0;

      const indicesBuf = this._indicesBuf;
      const vertexBuf = this._vertexBuf;
      const faceBuf = this._faceBuf;
      const zBuf = this._zBuf;
      const triangleCount = this._triangleCount;
      const cullType = this._cullType;
      const width = this._target.width;
      const height = this._target.height;
      const texBuf = this._matTextureBuffer;
      const texWidth = this._matTexture.width;
      const texHeight = this._matTexture.height;
      const faceLevelBuf = this._faceLevelBuf;
      const faceContribBuf = this._faceContribBuf;
      const baseBuf = this._baseBuf;
      const levelBuf = this._levelBuf;
      const contribBuf = this._contribBuf;
      for (let i = 0; i < triangleCount; i++) {
        let i0 = indicesBuf[i * 3];
        let i1 = indicesBuf[i * 3 + 1];
        let i2 = indicesBuf[i * 3 + 2];
        let v0x = vertexBuf[i0 * VERTEX_STRIDE];
        let v0y = vertexBuf[i0 * VERTEX_STRIDE + 1];
        let v0z = vertexBuf[i0 * VERTEX_STRIDE + 2];
        let v0invW; // invW, uw, and vw are read after x swap
        let v0uw;
        let v0vw;
        let v1x = vertexBuf[i1 * VERTEX_STRIDE];
        let v1y = vertexBuf[i1 * VERTEX_STRIDE + 1];
        let v1z = vertexBuf[i1 * VERTEX_STRIDE + 2];
        let v1invW;
        let v1uw;
        let v1vw;
        let v2x = vertexBuf[i2 * VERTEX_STRIDE];
        let v2y = vertexBuf[i2 * VERTEX_STRIDE + 1];
        let v2z = vertexBuf[i2 * VERTEX_STRIDE + 2];
        let v2invW;
        let v2uw;
        let v2vw;
        // cross product of edges
        // a is the vector from v0 to v1
        let ax = v1x - v0x;
        let ay = v1y - v0y;
        let az = v1z - v0z;
        // b is the vector from v0 to v2
        let bx = v2x - v0x;
        let by = v2y - v0y;
        let bz = v2z - v0z;
        // get the z component of the cross product (twice the area of the
        // triangle)
        // negative when triangle facing camera AND triangle is wound
        // counter-clockwise in screen space
        // equal to 0 when triangle is degenerate
        let area2 = ax * by - bx * ay;
        // cullType is 1 for backface cull (keep front)
        // cullType is -1 for frontface cull (keep back)
        if (area2 == 0 || (cullType != 0 && area2 * cullType > 0)) {
          // cull this triangle
          trianglesCulled++;
          continue;
        }
        trianglesRasterized++;
        // // test fillTriangle
        // this._target.fillTriangle(
        //   v0x, v0y, v1x, v1y, v2x, v2y,
        //   this._matType == 0 ? this._matSingleColor :
        //   this._matType == 1 ? this._matFaceColors[faceBuf[i]] :
        //   1 // default color for unimplemented TextureMaterial
        // );
        // sort indices by x, so i0 is left, i1 is middle, i2 is right
        if (vertexBuf[i0 * VERTEX_STRIDE] > vertexBuf[i1 * VERTEX_STRIDE]) {
          const tmp = i0;
          i0 = i1;
          i1 = tmp;
        }
        if (vertexBuf[i1 * VERTEX_STRIDE] > vertexBuf[i2 * VERTEX_STRIDE]) {
          const tmp = i1;
          i1 = i2;
          i2 = tmp;
        }
        if (vertexBuf[i0 * VERTEX_STRIDE] > vertexBuf[i1 * VERTEX_STRIDE]) {
          const tmp = i0;
          i0 = i1;
          i1 = tmp;
        }
        v0x = vertexBuf[i0 * VERTEX_STRIDE];
        v0y = vertexBuf[i0 * VERTEX_STRIDE + 1];
        v0z = vertexBuf[i0 * VERTEX_STRIDE + 2];
        v0invW = vertexBuf[i0 * VERTEX_STRIDE + 3];
        v0uw = vertexBuf[i0 * VERTEX_STRIDE + 4];
        v0vw = vertexBuf[i0 * VERTEX_STRIDE + 5];

        v1x = vertexBuf[i1 * VERTEX_STRIDE];
        v1y = vertexBuf[i1 * VERTEX_STRIDE + 1];
        v1z = vertexBuf[i1 * VERTEX_STRIDE + 2];
        v1invW = vertexBuf[i1 * VERTEX_STRIDE + 3];
        v1uw = vertexBuf[i1 * VERTEX_STRIDE + 4];
        v1vw = vertexBuf[i1 * VERTEX_STRIDE + 5];

        v2x = vertexBuf[i2 * VERTEX_STRIDE];
        v2y = vertexBuf[i2 * VERTEX_STRIDE + 1];
        v2z = vertexBuf[i2 * VERTEX_STRIDE + 2];
        v2invW = vertexBuf[i2 * VERTEX_STRIDE + 3];
        v2uw = vertexBuf[i2 * VERTEX_STRIDE + 4];
        v2vw = vertexBuf[i2 * VERTEX_STRIDE + 5];
        // a is the vector from v0 to v1
        ax = v1x - v0x;
        ay = v1y - v0y;
        az = v1z - v0z;
        // b is the vector from v0 to v2
        bx = v2x - v0x;
        by = v2y - v0y;
        bz = v2z - v0z;
        area2 = ax * by - bx * ay;
        const dzdx = (az * by - ay * bz) / area2;
        const dzdy = (ax * bz - az * bx) / area2;

        const startX = Math.ceil(v0x);
        const middleX = Math.ceil(v1x);
        const endX = Math.ceil(v2x);

        const start = startX < 0 ? 0 : startX;
        const middle = middleX < 0 ? 0 : middleX > width ? width : middleX;
        const end = endX > width ? width : endX;

        const longEdgeDydx = (v2y - v0y) / (v2x - v0x);
        const shortEdgeFirstDydx = (v1y - v0y) / (v1x - v0x);
        const shortEdgeSecondDydx = (v2y - v1y) / (v2x - v1x);
        let shortEdgeDydx = shortEdgeFirstDydx;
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

        const face = faceBuf[i]; // this._faceBuf[i] in the textured one
        const level = faceLevelBuf[face];
        const contrib = faceContribBuf[face];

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

      if (this.collectStats) {
        this.stats.trianglesCulled += trianglesCulled;
        this.stats.trianglesRasterized += trianglesRasterized;
        this.stats.pixelsTested += pixelsTested;
        this.stats.pixelsWritten += pixelsWritten;
      }
    }

    private _drawWireframe() {
      let trianglesCulled = 0;
      let trianglesRasterized = 0;

      const indicesBuf = this._indicesBuf;
      const vertexBuf = this._vertexBuf;
      const faceBuf = this._faceBuf;
      const triangleCount = this._triangleCount;
      const cullType = this._cullType;
      const target = this._target;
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
        // same cull test as _rasterize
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

      if (this.collectStats) {
        this.stats.trianglesCulled += trianglesCulled;
        this.stats.trianglesRasterized += trianglesRasterized;
      }
    }

    private _rasterizeDepth(
      map: number[],
      size: number,
      bias: number,
      slopeBias: number,
    ) {
      const indicesBuf = this._indicesBuf;
      const vertexBuf = this._vertexBuf;
      const triangleCount = this._triangleCount;
      const cullType = this._cullType;
      const width = size;
      const height = size;
      for (let i = 0; i < triangleCount; i++) {
        let i0 = indicesBuf[i * 3];
        let i1 = indicesBuf[i * 3 + 1];
        let i2 = indicesBuf[i * 3 + 2];
        let v0x = vertexBuf[i0 * VERTEX_STRIDE];
        let v0y = vertexBuf[i0 * VERTEX_STRIDE + 1];
        let v0z = vertexBuf[i0 * VERTEX_STRIDE + 2];
        let v1x = vertexBuf[i1 * VERTEX_STRIDE];
        let v1y = vertexBuf[i1 * VERTEX_STRIDE + 1];
        let v1z = vertexBuf[i1 * VERTEX_STRIDE + 2];
        let v2x = vertexBuf[i2 * VERTEX_STRIDE];
        let v2y = vertexBuf[i2 * VERTEX_STRIDE + 1];
        let v2z = vertexBuf[i2 * VERTEX_STRIDE + 2];
        // cross product of edges
        // a is the vector from v0 to v1
        let ax = v1x - v0x;
        let ay = v1y - v0y;
        let az = v1z - v0z;
        // b is the vector from v0 to v2
        let bx = v2x - v0x;
        let by = v2y - v0y;
        let bz = v2z - v0z;
        // get the z component of the cross product (twice the area of the
        // triangle)
        // negative when triangle facing camera AND triangle is wound
        // counter-clockwise in screen space
        // equal to 0 when triangle is degenerate
        let area2 = ax * by - bx * ay;
        // cullType is 1 for backface cull (keep front)
        // cullType is -1 for frontface cull (keep back)
        if (area2 == 0 || (cullType != 0 && area2 * cullType > 0)) {
          // cull this triangle
          continue;
        }
        // sort indices by x, so i0 is left, i1 is middle, i2 is right
        if (vertexBuf[i0 * VERTEX_STRIDE] > vertexBuf[i1 * VERTEX_STRIDE]) {
          const tmp = i0;
          i0 = i1;
          i1 = tmp;
        }
        if (vertexBuf[i1 * VERTEX_STRIDE] > vertexBuf[i2 * VERTEX_STRIDE]) {
          const tmp = i1;
          i1 = i2;
          i2 = tmp;
        }
        if (vertexBuf[i0 * VERTEX_STRIDE] > vertexBuf[i1 * VERTEX_STRIDE]) {
          const tmp = i0;
          i0 = i1;
          i1 = tmp;
        }
        v0x = vertexBuf[i0 * VERTEX_STRIDE];
        v0y = vertexBuf[i0 * VERTEX_STRIDE + 1];
        v0z = vertexBuf[i0 * VERTEX_STRIDE + 2];
        v1x = vertexBuf[i1 * VERTEX_STRIDE];
        v1y = vertexBuf[i1 * VERTEX_STRIDE + 1];
        v1z = vertexBuf[i1 * VERTEX_STRIDE + 2];
        v2x = vertexBuf[i2 * VERTEX_STRIDE];
        v2y = vertexBuf[i2 * VERTEX_STRIDE + 1];
        v2z = vertexBuf[i2 * VERTEX_STRIDE + 2];
        // a is the vector from v0 to v1
        ax = v1x - v0x;
        ay = v1y - v0y;
        az = v1z - v0z;
        // b is the vector from v0 to v2
        bx = v2x - v0x;
        by = v2y - v0y;
        bz = v2z - v0z;
        area2 = ax * by - bx * ay;
        const dzdx = (az * by - ay * bz) / area2;
        const dzdy = (ax * bz - az * bx) / area2;

        const startX = Math.ceil(v0x);
        const middleX = Math.ceil(v1x);
        const endX = Math.ceil(v2x);

        const start = startX < 0 ? 0 : startX;
        const middle = middleX < 0 ? 0 : middleX > width ? width : middleX;
        const end = endX > width ? width : endX;

        const longEdgeDydx = (v2y - v0y) / (v2x - v0x);
        const shortEdgeFirstDydx = (v1y - v0y) / (v1x - v0x);
        const shortEdgeSecondDydx = (v2y - v1y) / (v2x - v1x);
        let shortEdgeDydx = shortEdgeFirstDydx;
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

    private _renderShadowMap() {
      const shadow = this._shadowLight.shadow;
      const size = shadow.mapSize;
      const map = shadow._map;
      shadow._updateCamera(this._shadowLight);
      if (map.length < size * size) map[size * size - 1] = 0;
      map.fill(1e10); // "nothing here"

      this._viewWidth = size;
      this._viewHeight = size;
      this._inShadowPass = true;
      for (const model of this._models) {
        if (!model.castShadow) continue;
        if (Renderer._modelDefinitelyOutsideFrustum(model, shadow.camera))
          continue;
        this._modelPositions = model.mesh.positions;
        this._modelIndices = model.mesh.indices;
        this._matType = 0; // don't copy UVs
        this._mvpMat4.multiplyAWithB(
          shadow.camera.viewProjectionMatrix,
          model.worldMatrix,
        );
        this._fetchMaterialCull(model);
        this._vertexCount = (model.mesh.positions.length / 3) | 0;
        this._triangleCount = (model.mesh.indices.length / 3) | 0;
        this._vertexTransformAndClip();
        this._triangleClipAndFan();
        this._vertexCount = (this._vertexBufCount / VERTEX_STRIDE) | 0;
        this._projection();
        this._triangleCount = (this._indicesBufCount / 3) | 0;
        this._rasterizeDepth(map, size, shadow.bias, shadow.slopeBias);
      }
      this._inShadowPass = false;
    }

    // for debugging only, so not optimized at all
    public _drawShadowMap() {
      if (!this._shadowLight) return null;
      const shadow = this._shadowLight.shadow;
      const size = shadow.mapSize;
      const map = shadow._map;
      const result = image.create(size, size);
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
          if (v >= 1e10) continue; // stays transparent
          const m = range > 0 ? (v - smallestDepth) / range : 0;
          result.setPixel(x, y, colors[Math.round(m * (colors.length - 1))]);
        }
      }
      return result;
    }

    private _findShadowLight() {
      // forget last frame's light, it may have been removed or turned off
      this._shadowLight = null;
      this._shadowLightIndex = -1;
      const lights = this._lights;
      for (let i = 0; i < lights.length; i++) {
        const light = lights[i];
        if (light instanceof DirectionalLight) {
          const sun = light as DirectionalLight;
          if (sun.castShadow) {
            this._shadowLight = sun;
            this._shadowLightIndex = i;
            break;
          }
        }
      }
      const wh = this._target.width * this._target.height;
      if (
        this._shadowLight &&
        (!this._baseBuf || !this._levelBuf || !this._contribBuf)
      ) {
        this._baseBuf = control.createBuffer(wh);
        this._levelBuf = control.createBuffer(wh);
        this._contribBuf = control.createBuffer(wh);
      }
    }

    private _resolveShadows(camera: Camera) {
      const shadow = this._shadowLight.shadow;
      const map = shadow._map;
      const size = shadow.mapSize;
      const shadeTable = ShadeTable.global.table;
      const maxLevel = (shadeTable.length >> 4) - 1;
      const m = this._resolveMat;
      const s = this._scratchMat;
      const zBuf = this._zBuf;
      const baseBuf = this._baseBuf;
      const levelBuf = this._levelBuf;
      const contribBuf = this._contribBuf;
      const frameBuf = this._frameBuf;
      const width = this._target.width;
      const height = this._target.height;

      // 1. Pixel → NDC, the −1 to 1 coordinates used after projection
      // 2. NDC → world, using the inverse of the camera's view-projection
      // 3. World → the sun's NDC, using the sun's view-projection
      // 4. The sun's NDC → texel

      // 4. sun NDC -> texel
      s.identity();
      s.e[0] = size / 2;
      s.e[12] = size / 2;
      s.e[5] = -size / 2;
      s.e[13] = size / 2; // minus: screen y points down
      m.multiplyAWithB(s, shadow.camera.viewProjectionMatrix); // 3
      s.copy(camera.viewProjectionMatrix).invert();
      m.multiplyThisWithB(s); // 2
      // 1. pixel -> NDC
      s.identity();
      s.e[0] = 2 / width;
      s.e[12] = 1 / width - 1;
      s.e[5] = -2 / height;
      s.e[13] = 1 - 1 / height;
      m.multiplyThisWithB(s);

      const e = m.e;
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
      const fullContrib =
        maxLevel * 16 * this._shadowLight.intensity * shadow.strength;
      for (let c = 0; c < 256; c++) {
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
            // 2 = background, already in frameBuf
            let level = levelBuf[j];
            const contrib = contribBuf[j];
            if (contrib > 0) {
              const invW = 1 / (cw + m32 * z);
              const tx = (cx + m02 * z) * invW;
              const ty = (cy + m12 * z) * invW;
              if (tx >= 0 && tx < size && ty >= 0 && ty < size) {
                const depth = (cz + m22 * z) * invW - receiverBiasBuf[contrib];
                if (depth > map[(tx | 0) * size + (ty | 0)]) level -= contrib;
              }
            }
            level = (level + 8) >> 4; // undo the x16, rounded
            if (level < 0) level = 0;
            else if (level > maxLevel) level = maxLevel;
            frameBuf[j] = shadeTable[(level << 4) | baseBuf[j]];
          }
          j++;
          cx += m01;
          cy += m11;
          cz += m21;
          cw += m31;
        }
      }
    }

    private _clear(scene: Scene) {
      if (scene.backgroundImage) {
        // compose on the target, which gets overwritten at the end of the frame
        // anyway, so every step is native and any image size works
        this._target.fill(scene.background);
        this._target.drawTransparentImage(scene.backgroundImage, 0, 0);
        this._target.getRows(0, this._frameBuf);
      } else {
        this._frameBuf.fill(scene.background);
      }
      this._zBuf.fill(2); // infinitely far away
    }

    public render(scene: Scene, camera: Camera) {
      let timeModelCollect = 0;
      let timeShadowMap = 0;
      let timeResolve = 0;
      let timeModelSetupAndMats = 0;
      let timeModelMVPs = 0;
      let timeModelShadeFaces = 0;
      let timeModelVertexTrans = 0;
      let timeModelTriangleClip = 0;
      let timeModelProjection = 0;
      let timeModelRasterize = 0;

      let modelsVisible = 0;
      let modelsRendered = 0;
      let modelsCulled = 0;

      // read once, so a frame is never half one mode and half the other
      const collectStats = this.collectStats;
      const wireframe = this.wireframe;

      if (collectStats) {
        this.stats.trianglesInput = 0;
        this.stats.trianglesTrivialReject = 0;
        this.stats.trianglesTrivialAccept = 0;
        this.stats.trianglesClipped = 0;
        this.stats.trianglesClippedAway = 0;
        this.stats.trianglesClipOutput = 0;

        this.stats.trianglesCulled = 0;
        this.stats.trianglesRasterized = 0;
        this.stats.pixelsTested = 0;
        this.stats.pixelsWritten = 0;
      }

      const timeRenderStart = collectStats ? control.micros() : 0;
      //// frame setup
      // update matrices
      const width = this._target.width;
      const height = this._target.height;
      scene.updateWorldMatrix();
      camera.updateMatrices(width, height);
      // clear
      this._clear(scene);
      if (wireframe) {
        // lines go straight onto the target, so the background has to be there
        // before the first model
        this._target.setRows(0, this._frameBuf);
      }
      //// collect models and lights
      const timeModelCollectStart = collectStats ? control.micros() : 0;

      this._fetchModelsAndLights(scene);
      const models = this._models;
      const lights = this._lights;

      // flatten lights
      this._flattenLights();

      this._findShadowLight();
      const shadowsOn = this._shadowLight != null && !wireframe;

      if (collectStats) {
        timeModelCollect = control.micros() - timeModelCollectStart;
      }
      //// shadow map
      if (shadowsOn) {
        const timeShadowMapStart = collectStats ? control.micros() : 0;

        this._renderShadowMap();

        if (collectStats) {
          timeShadowMap = control.micros() - timeShadowMapStart;
        }
      }
      // the shadow pass set these to the map size, so set them for the screen
      this._viewWidth = width;
      this._viewHeight = height;

      modelsVisible = models.length;
      for (const model of models) {
        //// setup
        const timeModelSetupAndMatsStart = collectStats ? control.micros() : 0;

        this._modelPositions = model.mesh.positions;
        this._modelIndices = model.mesh.indices;
        this._modelUVs = model.mesh.uvs;

        // gather and validate material type
        this._fetchMaterials(model); // result stored on class fields
        // frustum cull
        if (Renderer._modelDefinitelyOutsideFrustum(model, camera)) {
          if (collectStats) {
            timeModelSetupAndMats +=
              control.micros() - timeModelSetupAndMatsStart;
          }
          modelsCulled++;
          continue;
        }

        if (collectStats) {
          timeModelSetupAndMats +=
            control.micros() - timeModelSetupAndMatsStart;
        }
        modelsRendered++;
        // build mvp
        const timeModelMVPsStart = collectStats ? control.micros() : 0;

        this._mvpMat4.multiplyAWithB(
          camera.viewProjectionMatrix,
          model.worldMatrix,
        );
        // determine cull and mirror
        this._fetchMaterialCull(model);

        // per-model output buffers
        this._vertexBufCount = 0;
        this._indicesBufCount = 0;
        this._clipCodeBufCount = 0;
        this._faceBufCount = 0;
        this._vertexCount = (model.mesh.positions.length / 3) | 0;
        this._triangleCount = (this._modelIndices.length / 3) | 0;

        if (collectStats) {
          timeModelMVPs += control.micros() - timeModelMVPsStart;
        }
        //// face shading
        const timeModelShadeFacesStart = collectStats ? control.micros() : 0;

        // wireframe draws unshaded colours
        if (!wireframe) {
          this._shadeFaces(model, scene.ambient);
        }

        if (collectStats) {
          timeModelShadeFaces += control.micros() - timeModelShadeFacesStart;
        }
        //// vertex transform
        const timeModelVertexTransStart = collectStats ? control.micros() : 0;

        this._vertexTransformAndClip();

        if (collectStats) {
          timeModelVertexTrans += control.micros() - timeModelVertexTransStart;
        }
        //// triangle clipping
        const timeModelTriangleClipStart = collectStats ? control.micros() : 0;

        this._triangleClipAndFan();

        if (collectStats) {
          timeModelTriangleClip +=
            control.micros() - timeModelTriangleClipStart;
        }
        //// projection
        const timeModelProjectionStart = collectStats ? control.micros() : 0;

        this._vertexCount = (this._vertexBufCount / VERTEX_STRIDE) | 0;
        this._projection();
        this._triangleCount = (this._indicesBufCount / 3) | 0;

        if (collectStats) {
          timeModelProjection += control.micros() - timeModelProjectionStart;
        }
        //// rasterize
        const timeModelRasterizeStart = collectStats ? control.micros() : 0;

        if (wireframe) {
          this._drawWireframe();
        } else if (shadowsOn) {
          if (this._matType == 2) {
            this._rasterizeTexturedShadowed();
          } else {
            this._rasterizeShadowed();
          }
        } else if (this._matType == 2) {
          this._rasterizeTextured();
        } else {
          this._rasterize();
        }

        if (collectStats) {
          timeModelRasterize += control.micros() - timeModelRasterizeStart;
        }
      }
      // don't keep removed models alive until the next frame
      while (models.length > 0) {
        models.pop();
      }
      while (lights.length > 0) {
        lights.pop();
      }
      //// shadow resolve
      if (shadowsOn) {
        const timeResolveStart = collectStats ? control.micros() : 0;

        this._resolveShadows(camera);

        if (collectStats) {
          timeResolve = control.micros() - timeResolveStart;
        }
      }
      // copy framebuffer to target image
      if (!wireframe) {
        this._target.setRows(0, this._frameBuf);
      }
      // collect stats
      if (collectStats) {
        const timeRenderEnd = control.micros();
        this.stats.timeElapsed = timeRenderEnd - timeRenderStart;
        this.stats.timeModelCollect = timeModelCollect;
        this.stats.timeShadowMap = timeShadowMap;
        this.stats.timeResolve = timeResolve;
        this.stats.timeModelSetupAndMats = timeModelSetupAndMats;
        this.stats.timeModelMVPs = timeModelMVPs;
        this.stats.timeModelShadeFaces = timeModelShadeFaces;
        this.stats.timeModelVertexTrans = timeModelVertexTrans;
        this.stats.timeModelTriangleClip = timeModelTriangleClip;
        this.stats.timeModelProjection = timeModelProjection;
        this.stats.timeModelRasterize = timeModelRasterize;

        this.stats.modelsVisible = modelsVisible;
        this.stats.modelsRendered = modelsRendered;
        this.stats.modelsCulled = modelsCulled;
      }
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

  const VERTEX_STRIDE = 6; // x, y, z, w, u, v
  const LIGHT_STRIDE = 4; // x, y, z, i(ntensity)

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
