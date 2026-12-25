namespace C3D {
  export class Mesh {
    // 3 nums - vertex position from x y z (model space)
    public positions: number[];
    // 3 nums - triangle from three vertices
    public indices: number[];

    // 3 nums - surface direction at each vertex, for smooth shading (not built yet)
    public vertexNormals: number[];
    // 3 nums - face direction at each triangle
    public faceNormals: number[];

    // 2 nums - uv position per vertex from u v (texture 0-1 space, (0, 0) is the
    // top left of the image and v goes down, like Arcade images. Not like OBJ
    // files or three.js, which start at the bottom left), use for TextureMaterial
    public uvs: number[];

    // only read, do not overwrite, not a getter for perf
    public boundingRadius: number;

    public constructor(
      positions: number[],
      indices: number[],
      uvs: number[] = null,
    ) {
      this.positions = positions;
      this.indices = indices;
      this.uvs = uvs;
      this.computeFaceNormals();
      this.computeBoundingRadius();
    }

    // Triangles are counter-clockwise from outside, so the normal is
    // (b - a) x (c - a). Degenerate triangles get (0, 0, 0).
    public computeFaceNormals() {
      const p = this.positions;
      const idx = this.indices;
      const triCount = (idx.length / 3) | 0;
      const out: number[] = [];
      for (let t = 0; t < triCount; t++) {
        const ia = idx[t * 3] * 3;
        const ib = idx[t * 3 + 1] * 3;
        const ic = idx[t * 3 + 2] * 3;
        const abx = p[ib] - p[ia];
        const aby = p[ib + 1] - p[ia + 1];
        const abz = p[ib + 2] - p[ia + 2];
        const acx = p[ic] - p[ia];
        const acy = p[ic + 1] - p[ia + 1];
        const acz = p[ic + 2] - p[ia + 2];
        let nx = aby * acz - abz * acy;
        let ny = abz * acx - abx * acz;
        let nz = abx * acy - aby * acx;
        const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
        if (len > 0) {
          nx /= len;
          ny /= len;
          nz /= len;
        }
        out.push(nx);
        out.push(ny);
        out.push(nz);
      }
      this.faceNormals = out;
    }

    // Smooth normals. At each corner, a triangle's normal is averaged with
    // every other triangle touching that corner's position whose face normal
    // is within smoothAngle degrees of its own (weighted by face area).
    // smoothAngle = 0 keeps every edge hard (only coplanar faces blend).
    //
    // Neighbours are found by position, not vertex index, so vertices that are
    // already duplicated (UV seams, a builder's per-face box corners, splits
    // from an earlier call) still smooth across each other.
    //
    // vertexNormals is indexed by vertex, so the vertex list is rebuilt: one
    // vertex per distinct (position, normal, uv) at each position. A position
    // whose corners need different normals or uvs is split, identical
    // duplicates are merged, and unreferenced vertices are dropped. Vertex
    // order changes, but face order doesn't, so per-face data like
    // FaceColorMaterial colors stays valid. Calling it again gives the same
    // result for the same smoothAngle, whatever was called before.
    public computeVertexNormals(smoothAngle: number = 0) {
      this.computeFaceNormals();
      const fn = this.faceNormals;
      const p = this.positions;
      const idx = this.indices;
      const uv = this.uvs;
      const triCount = (idx.length / 3) | 0;
      const vertCount = (p.length / 3) | 0;
      const hasUvs = uv != null && uv.length >= vertCount * 2;
      // slack so exactly coplanar faces always count despite float error
      const cosLimit = Math.cos((smoothAngle * Math.PI) / 180) - 1e-6;

      // group vertices by position, rounded so float noise from builders
      // still lands in the same group
      const group: number[] = [];
      const groupOfKey: { [key: string]: number } = {};
      let groupCount = 0;
      for (let v = 0; v < vertCount; v++) {
        const key =
          Math.round(p[v * 3] * 1e4) +
          "," +
          Math.round(p[v * 3 + 1] * 1e4) +
          "," +
          Math.round(p[v * 3 + 2] * 1e4);
        let g = groupOfKey[key];
        if (g === undefined) {
          g = groupCount;
          groupCount++;
          groupOfKey[key] = g;
        }
        group.push(g);
      }

      // area of each triangle, and triangles touching each position group
      const area: number[] = [];
      const touching: number[][] = [];
      for (let g = 0; g < groupCount; g++) {
        touching.push([]);
      }
      for (let t = 0; t < triCount; t++) {
        const ia = idx[t * 3] * 3;
        const ib = idx[t * 3 + 1] * 3;
        const ic = idx[t * 3 + 2] * 3;
        const abx = p[ib] - p[ia];
        const aby = p[ib + 1] - p[ia + 1];
        const abz = p[ib + 2] - p[ia + 2];
        const acx = p[ic] - p[ia];
        const acy = p[ic + 1] - p[ia + 1];
        const acz = p[ic + 2] - p[ia + 2];
        const cx = aby * acz - abz * acy;
        const cy = abz * acx - abx * acz;
        const cz = abx * acy - aby * acx;
        area.push(Math.sqrt(cx * cx + cy * cy + cz * cz));
        touching[group[idx[t * 3]]].push(t);
        touching[group[idx[t * 3 + 1]]].push(t);
        touching[group[idx[t * 3 + 2]]].push(t);
      }

      const newP: number[] = [];
      const newUv: number[] = hasUvs ? [] : uv;
      const newIdx: number[] = [];
      const n: number[] = [];
      // variants[g] = flat [index, nx, ny, nz, u, v, ...] of output vertices
      // already made at position group g
      const variants: number[][] = [];
      for (let g = 0; g < groupCount; g++) {
        variants.push([]);
      }

      for (let t = 0; t < triCount; t++) {
        for (let c = 0; c < 3; c++) {
          const v = idx[t * 3 + c];
          const g = group[v];
          const list = touching[g];
          let sx = 0;
          let sy = 0;
          let sz = 0;
          for (let k = 0; k < list.length; k++) {
            const o = list[k];
            const dot =
              fn[t * 3] * fn[o * 3] +
              fn[t * 3 + 1] * fn[o * 3 + 1] +
              fn[t * 3 + 2] * fn[o * 3 + 2];
            if (o == t || dot >= cosLimit) {
              sx += fn[o * 3] * area[o];
              sy += fn[o * 3 + 1] * area[o];
              sz += fn[o * 3 + 2] * area[o];
            }
          }
          const len = Math.sqrt(sx * sx + sy * sy + sz * sz);
          if (len > 0) {
            sx /= len;
            sy /= len;
            sz /= len;
          }

          // reuse a vertex at this position with the same normal and uv
          const cu = hasUvs ? uv[v * 2] : 0;
          const cv = hasUvs ? uv[v * 2 + 1] : 0;
          const vs = variants[g];
          let found = -1;
          for (let k = 0; k < vs.length; k += 6) {
            if (
              Math.abs(vs[k + 1] - sx) < 1e-5 &&
              Math.abs(vs[k + 2] - sy) < 1e-5 &&
              Math.abs(vs[k + 3] - sz) < 1e-5 &&
              Math.abs(vs[k + 4] - cu) < 1e-6 &&
              Math.abs(vs[k + 5] - cv) < 1e-6
            ) {
              found = vs[k];
              break;
            }
          }
          if (found < 0) {
            // new output vertex. Any per-vertex attribute added to Mesh later
            // (vertex colors, skin weights...) must be copied here, and
            // compared in the reuse check above, or splits will drop it.
            found = (newP.length / 3) | 0;
            newP.push(p[v * 3]);
            newP.push(p[v * 3 + 1]);
            newP.push(p[v * 3 + 2]);
            if (hasUvs) {
              newUv.push(cu);
              newUv.push(cv);
            }
            n.push(sx);
            n.push(sy);
            n.push(sz);
            vs.push(found);
            vs.push(sx);
            vs.push(sy);
            vs.push(sz);
            vs.push(cu);
            vs.push(cv);
          }
          newIdx.push(found);
        }
      }
      this.positions = newP;
      this.uvs = newUv;
      this.indices = newIdx;
      this.vertexNormals = n;
    }

    // Distance from the local origin to the farthest vertex.
    public computeBoundingRadius() {
      const p = this.positions;
      let maxSq = 0;
      for (let i = 0; i < p.length; i += 3) {
        const sq = p[i] * p[i] + p[i + 1] * p[i + 1] + p[i + 2] * p[i + 2];
        if (sq > maxSq) {
          maxSq = sq;
        }
      }
      this.boundingRadius = Math.sqrt(maxSq);
    }

    // w x h x d box centred on the origin. Two triangles per face, in the order
    // +X, -X, +Y, -Y, +Z, -Z, so a FaceColorMaterial needs 12 colours.
    //
    // Each face has its own 4 vertices, because its corners need their own uvs,
    // and shows the whole texture upright seen from outside (the top of the
    // texture points to -Z on +Y, and to +Z on -Y).
    public static box(w: number = 1, h: number = 1, d: number = 1): Mesh {
      const x = w / 2;
      const y = h / 2;
      const z = d / 2;
      // per face, seen from outside: bottom left, bottom right, top right, top left
      // biome-ignore format: one vertex per line
      const positions = [
        // +X
        x, -y, z,
        x, -y, -z,
        x, y, -z,
        x, y, z,
        // -X
        -x, -y, -z,
        -x, -y, z,
        -x, y, z,
        -x, y, -z,
        // +Y
        -x, y, z,
        x, y, z,
        x, y, -z,
        -x, y, -z,
        // -Y
        -x, -y, -z,
        x, -y, -z,
        x, -y, z,
        -x, -y, z,
        // +Z
        -x, -y, z,
        x, -y, z,
        x, y, z,
        -x, y, z,
        // -Z
        x, -y, -z,
        -x, -y, -z,
        -x, y, -z,
        x, y, -z,
      ];
      const indices: number[] = [];
      const uvs: number[] = [];
      for (let v = 0; v < 24; v += 4) {
        indices.push(v);
        indices.push(v + 1);
        indices.push(v + 2);
        indices.push(v);
        indices.push(v + 2);
        indices.push(v + 3);
        uvs.push(0);
        uvs.push(1);
        uvs.push(1);
        uvs.push(1);
        uvs.push(1);
        uvs.push(0);
        uvs.push(0);
        uvs.push(0);
      }
      return new Mesh(positions, indices, uvs);
    }

    // Flat w x d rectangle centred on the origin, facing +Y. It is one-sided, so
    // use CullMode.None to see it from below too. Lights work per pixel, so it
    // doesn't need more segments to look right near one.
    //
    // Two triangles per cell, one row of cells after another from -Z to +Z, each
    // row from -X to +X. The whole texture is shown once, its top towards -Z.
    public static plane(
      w: number = 1,
      d: number = 1,
      segsX: number = 1,
      segsZ: number = 1,
    ): Mesh {
      segsX = Math.max(1, segsX | 0);
      segsZ = Math.max(1, segsZ | 0);
      const positions: number[] = [];
      const indices: number[] = [];
      const uvs: number[] = [];
      for (let row = 0; row <= segsZ; row++) {
        const v = row / segsZ;
        for (let col = 0; col <= segsX; col++) {
          const u = col / segsX;
          positions.push((u - 0.5) * w);
          positions.push(0);
          positions.push((v - 0.5) * d);
          uvs.push(u);
          uvs.push(v);
        }
      }
      for (let row = 0; row < segsZ; row++) {
        Mesh._pushQuadRow(indices, segsX, row * (segsX + 1));
      }
      return new Mesh(positions, indices, uvs);
    }

    // Sphere centred on the origin, with its poles on the Y axis. segs (at least
    // 3) go around it, rings (at least 2) are the bands from pole to pole.
    //
    // Triangles go band by band from +Y to -Y: segs triangles for the top band,
    // 2 * segs for each middle band and segs for the bottom one. Each band starts
    // at -Z and goes through -X, +Z and +X. The texture wraps around once like a
    // world map, with its middle at +Z and its left and right edges at -Z.
    public static sphere(
      r: number = 1,
      segs: number = 8,
      rings: number = 6,
    ): Mesh {
      segs = Math.max(3, segs | 0);
      rings = Math.max(2, rings | 0);
      const positions: number[] = [];
      const indices: number[] = [];
      const uvs: number[] = [];
      Mesh._pushTip(positions, uvs, segs, r, 0);
      for (let ring = 1; ring < rings; ring++) {
        const a = (ring / rings) * Math.PI;
        Mesh._pushRing(
          positions,
          uvs,
          segs,
          r * Math.sin(a),
          r * Math.cos(a),
          ring / rings,
        );
      }
      Mesh._pushTip(positions, uvs, segs, -r, 1);

      // the tip has segs vertices, every ring after it segs + 1
      let top = segs;
      for (let i = 0; i < segs; i++) {
        indices.push(top + i);
        indices.push(top + i + 1);
        indices.push(i);
      }
      for (let ring = 1; ring < rings - 1; ring++) {
        Mesh._pushQuadRow(indices, segs, top);
        top += segs + 1;
      }
      for (let i = 0; i < segs; i++) {
        indices.push(top + segs + 1 + i);
        indices.push(top + i + 1);
        indices.push(top + i);
      }
      return new Mesh(positions, indices, uvs);
    }

    // Closed cylinder along the Y axis, centred on the origin. segs (at least 3)
    // is the number of sides.
    //
    // Triangles: the side (2 * segs, starting at -Z and going through -X, +Z and
    // +X), then the +Y cap (segs - 2), then the -Y cap (segs - 2). The texture
    // wraps around the side once, with its middle at +Z. Each cap shows a circle
    // cut from the texture, the same way up as on a box.
    public static cylinder(
      r: number = 1,
      h: number = 1,
      segs: number = 8,
    ): Mesh {
      segs = Math.max(3, segs | 0);
      const positions: number[] = [];
      const indices: number[] = [];
      const uvs: number[] = [];
      Mesh._pushRing(positions, uvs, segs, r, h / 2, 0);
      Mesh._pushRing(positions, uvs, segs, r, -h / 2, 1);
      Mesh._pushQuadRow(indices, segs, 0);
      Mesh._pushCap(positions, uvs, indices, segs, r, h / 2, true);
      Mesh._pushCap(positions, uvs, indices, segs, r, -h / 2, false);
      return new Mesh(positions, indices, uvs);
    }

    // Closed cone along the Y axis with its tip at +Y, centred on the origin
    // halfway up. segs (at least 3) is the number of sides.
    //
    // Triangles: the side (segs, starting at -Z and going through -X, +Z and +X),
    // then the -Y cap (segs - 2). The texture goes around the side once, with its
    // top edge at the tip and its middle at +Z. The cap is like a cylinder's.
    public static cone(r: number = 1, h: number = 1, segs: number = 8): Mesh {
      segs = Math.max(3, segs | 0);
      const positions: number[] = [];
      const indices: number[] = [];
      const uvs: number[] = [];
      Mesh._pushTip(positions, uvs, segs, h / 2, 0);
      Mesh._pushRing(positions, uvs, segs, r, -h / 2, 1);
      for (let i = 0; i < segs; i++) {
        indices.push(segs + i);
        indices.push(segs + i + 1);
        indices.push(i);
      }
      Mesh._pushCap(positions, uvs, indices, segs, r, -h / 2, false);
      return new Mesh(positions, indices, uvs);
    }

    // segs + 1 vertices around the Y axis, from -Z through -X, +Z and +X back to
    // -Z. The last one repeats the first position, because the texture's left and
    // right edges meet there and need different uvs.
    private static _pushRing(
      positions: number[],
      uvs: number[],
      segs: number,
      r: number,
      y: number,
      v: number,
    ) {
      for (let i = 0; i <= segs; i++) {
        // % so both ends of the ring are exactly equal, with no crack between
        const a = ((i % segs) / segs - 0.5) * 2 * Math.PI;
        positions.push(r * Math.sin(a));
        positions.push(y);
        positions.push(r * Math.cos(a));
        uvs.push(i / segs);
        uvs.push(v);
      }
    }

    // A point on the Y axis where segs triangles meet. Each triangle gets its own
    // vertex, with u in the middle of its slice of the texture.
    private static _pushTip(
      positions: number[],
      uvs: number[],
      segs: number,
      y: number,
      v: number,
    ) {
      for (let i = 0; i < segs; i++) {
        positions.push(0);
        positions.push(y);
        positions.push(0);
        uvs.push((i + 0.5) / segs);
        uvs.push(v);
      }
    }

    // Two triangles for each of the cols cells between a row of cols + 1 vertices
    // starting at top, and the row stored right after it.
    private static _pushQuadRow(indices: number[], cols: number, top: number) {
      const bottom = top + cols + 1;
      for (let i = 0; i < cols; i++) {
        indices.push(bottom + i);
        indices.push(bottom + i + 1);
        indices.push(top + i + 1);
        indices.push(bottom + i);
        indices.push(top + i + 1);
        indices.push(top + i);
      }
    }

    // Flat disc facing +Y or -Y, as a fan from its first rim vertex. That takes
    // segs - 2 triangles, where a centre vertex would take segs.
    private static _pushCap(
      positions: number[],
      uvs: number[],
      indices: number[],
      segs: number,
      r: number,
      y: number,
      up: boolean,
    ) {
      const first = (positions.length / 3) | 0;
      for (let i = 0; i < segs; i++) {
        const a = (i / segs - 0.5) * 2 * Math.PI;
        const x = Math.sin(a);
        const z = Math.cos(a);
        positions.push(r * x);
        positions.push(y);
        positions.push(r * z);
        uvs.push(0.5 + x / 2);
        uvs.push(up ? 0.5 + z / 2 : 0.5 - z / 2);
      }
      for (let i = 1; i < segs - 1; i++) {
        indices.push(first);
        indices.push(up ? first + i : first + i + 1);
        indices.push(up ? first + i + 1 : first + i);
      }
    }
  }

  export abstract class Material {
    cull: CullMode = CullMode.Back;
    shading: ShadingMode = ShadingMode.Flat;

    // pxt needs an explicit constructor for field initializers and super()
    protected constructor() {}
  }

  export enum CullMode {
    Back, // removes triangles that face away from camera, used most
    Front, // ex. if you are inside a room which is a box with a texture, render inner faces
    None, // surfaces, not models like a plane, leaf, flag, etc.
  }

  export class SingleColorMaterial extends Material {
    public color: number;

    public constructor(color: number, cull: CullMode = CullMode.Back) {
      super();
      this.color = color;
      this.cull = cull;
    }
  }

  export class FaceColorMaterial extends Material {
    public colors: number[];

    public constructor(colors: number[], cull: CullMode = CullMode.Back) {
      super();
      this.colors = colors;
      this.cull = cull;
    }
  }

  export class TextureMaterial extends Material {
    public texture: Image;

    public constructor(texture: Image, cull: CullMode = CullMode.Back) {
      super();
      this.texture = texture;
      this.cull = cull;
    }
  }

  export class Model extends Object3D {
    public mesh: Mesh;
    public material: Material;
    public castShadow: boolean = true;
    public receiveShadow: boolean = true;

    constructor(mesh: Mesh, material: Material = null) {
      super();
      this.mesh = mesh;
      this.material = material;
      if (this.material == null) {
        this.material = new SingleColorMaterial(1);
      }
    }

    // fromOBJ helper later
  }
}
