namespace C3D {
  let Object3DWorldStampCounter = 0;

  export class Object3D {
    // position, rotation, and scale are the only authoritative state
    public readonly position: Vec3;
    public readonly rotation: Quat;
    public readonly scale: Vec3;

    public visible: boolean = true;
    public name: string;

    public parent: Object3D;
    public readonly children: Object3D[];

    public _worldStamp: number;

    public constructor() {
      this.position = new Vec3();
      this.rotation = new Quat();
      this.scale = new Vec3(1, 1, 1);
      this.children = [];
      this.localMatrix = new Mat4();
      this.worldMatrix = new Mat4();
      this.parent = null;
      this._trsSnapshot = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
      this.name = "Object3D";
      this._worldStamp = ++Object3DWorldStampCounter;
    }

    // does not change child's local matrix, update their world matrix
    public addChild(child: Object3D): Object3D {
      child._setParent(this, false);
      return this;
    }

    // does not change child's local matrix, update their world matrix
    public removeChild(child: Object3D): Object3D {
      if (child.parent === this) {
        child._setParent(null, false);
      }
      return this;
    }

    // does not change this object's world matrix, change the TRS
    attachToParent(parent: Object3D): Object3D {
      this._setParent(parent, true);
      return this;
    }

    // does not change this object's world matrix, change the TRS
    detachFromParent(): Object3D {
      this._setParent(null, true);
      return this;
    }

    // The methods from here to getObjectByName are conveniences for user code.
    // The renderer never calls them.

    // Shared by every node: nothing that uses these calls back into user code.
    // Created on first use, see Vec3.UP for why
    private static _qScratch: Quat;
    private static _vScratch: Vec3;
    private static _upScratch: Vec3;
    private static _mScratch: Mat4;

    private static _createScratch() {
      if (Object3D._qScratch) return;
      Object3D._qScratch = new Quat();
      Object3D._vScratch = new Vec3();
      Object3D._upScratch = new Vec3();
      Object3D._mScratch = new Mat4();
    }

    // Turns this node so its forward (local -Z) points at target. target and up
    // are in world space, up defaults to Vec3.UP and doesn't need to be unit.
    // Does nothing if target is at this node's position.
    public lookAt(target: Vec3, up: Vec3 = null): Object3D {
      Object3D._createScratch();
      const dir = Object3D._vScratch.copy(target);
      const localUp = Object3D._upScratch.copy(up ? up : Vec3.UP);

      // Solve in the parent's space, since that's the space rotation is in.
      // Unlike undoing the parent's rotation, this still aims exactly when the
      // parent is mirrored or scaled unevenly.
      if (this.parent) {
        this.parent._updateWorldUpward();
        // a collapsed scale axis has no inverse, so treat target as local
        if (this.parent.worldMatrix.determinant3() !== 0) {
          const inv = Object3D._mScratch.copy(this.parent.worldMatrix).invert();
          dir.applyMat4(inv);
          localUp.transformDirection(inv);
        }
      }

      dir.sub(this.position).normalize();
      if (dir.lengthSquared() === 0) return this;
      localUp.normalize();
      // goes through the scratch Quat because a look-at leaves temporaries
      // behind on the Quat it is called on
      this.rotation.copy(
        Object3D._qScratch.setLookRotationFromUnitVectors(dir, localUp),
      );
      return this;
    }

    // axis is in local space and must be unit
    public rotateOnAxis(axis: Vec3, angle: number): Object3D {
      Object3D._createScratch();
      // normalize so float error doesn't build up when called every frame
      this.rotation
        .multiplyThisWithB(
          Object3D._qScratch.setFromNormalAxisAngle(axis, angle),
        )
        .normalize();
      return this;
    }

    // axis is in the parent's space (world space if there is no parent) and must
    // be unit. Rotates around this node's own position
    public rotateOnWorldAxis(axis: Vec3, angle: number): Object3D {
      Object3D._createScratch();
      this.rotation
        .multiplyAWithThis(
          Object3D._qScratch.setFromNormalAxisAngle(axis, angle),
        )
        .normalize();
      return this;
    }

    // axis is in local space and must be unit. distance is in the parent's units,
    // this node's own scale doesn't affect it
    public translateOnAxis(axis: Vec3, distance: number): Object3D {
      Object3D._createScratch();
      this.position.addScaled(
        Object3D._vScratch.copy(axis).applyUnitQuat(this.rotation),
        distance,
      );
      return this;
    }

    // up to date even if this node or an ancestor moved since the last render
    public getWorldPosition(out: Vec3): Vec3 {
      this._updateWorldUpward();
      const e = this.worldMatrix.e;
      return out.set(e[12], e[13], e[14]);
    }

    // unit vector this node's forward (local -Z) points along in world space, up
    // to date like getWorldPosition
    public getWorldDirection(out: Vec3): Vec3 {
      this._updateWorldUpward();
      const e = this.worldMatrix.e;
      return out.set(-e[8], -e[9], -e[10]).normalize();
    }

    // calls cb on this node, then on every descendant, parents before children.
    // Don't add or remove nodes inside cb
    public traverse(cb: (o: Object3D) => void): void {
      cb(this);
      const children = this.children;
      for (let i = 0; i < children.length; i++) children[i].traverse(cb);
    }

    // first match in traverse order, starting with this node. null if none
    public getObjectByName(name: string): Object3D {
      if (this.name === name) return this;
      const children = this.children;
      for (let i = 0; i < children.length; i++) {
        const found = children[i].getObjectByName(name);
        if (found) return found;
      }
      return null;
    }

    public localMatrix: Mat4;
    public worldMatrix: Mat4;

    public matrixAutoUpdate = true;

    // public because setting an attribute is faster then going through func call like _markDirty
    // trs changed, recompose L, detected by snapshot compare or _setParent
    public _localDirty: boolean = true;
    // parent changed, L is fine, W must recompute
    public _worldDirty: boolean = true;

    private _mTmp: Mat4;

    private _setParent(newParent: Object3D, keepWorld: boolean): void {
      if (newParent === this.parent) {
        // throw "Cannot set parent to itself";
        return;
      }

      // reject cycles: newParent must not be this or a descendant of this
      let p = newParent;
      while (p) {
        if (p === this) {
          // throw "Cannot parent itself in tree";
          return;
        }
        p = p.parent;
      }

      if (keepWorld) {
        this._updateWorldUpward();
        if (newParent) newParent._updateWorldUpward();
      }

      if (this.parent) {
        const sibs = this.parent.children;
        const i = sibs.indexOf(this);
        if (i >= 0) sibs.splice(i, 1);
      }
      this.parent = newParent;
      if (newParent) newParent.children.push(this);

      if (keepWorld) {
        if (newParent && newParent.worldMatrix.determinant3() !== 0) {
          if (!this._mTmp) this._mTmp = new Mat4();
          this._mTmp.copy(newParent.worldMatrix).invert();
          this.localMatrix.multiplyAWithB(this._mTmp, this.worldMatrix);
        } else {
          // no parent, or parent has a collapsed scale axis: invert() would be
          // silently wrong, so keep the local matrix as a copy of world instead
          this.localMatrix.copy(this.worldMatrix);
        }
        this.localMatrix.decompose(this.position, this.rotation, this.scale);
        this._localDirty = true; // recompose L from TRS next update, so they agree
      }
      this._worldDirty = true;
    }

    public updateWorldMatrix(force: boolean = false): void {
      let dirty = force || this._worldDirty;

      if (this.matrixAutoUpdate) {
        // the compare with the last TRS is written out instead of calling
        // _trsChanged, because this runs for every node every frame
        const position = this.position;
        const rotation = this.rotation;
        const scale = this.scale;
        const last = this._trsSnapshot;
        if (
          this._localDirty ||
          last[0] !== position.x ||
          last[1] !== position.y ||
          last[2] !== position.z ||
          last[3] !== rotation.x ||
          last[4] !== rotation.y ||
          last[5] !== rotation.z ||
          last[6] !== rotation.w ||
          last[7] !== scale.x ||
          last[8] !== scale.y ||
          last[9] !== scale.z
        ) {
          this.localMatrix.compose(position, rotation, scale);
          last[0] = position.x;
          last[1] = position.y;
          last[2] = position.z;
          last[3] = rotation.x;
          last[4] = rotation.y;
          last[5] = rotation.z;
          last[6] = rotation.w;
          last[7] = scale.x;
          last[8] = scale.y;
          last[9] = scale.z;
          this._localDirty = false;
          dirty = true;
        }
        if (dirty) {
          if (this.parent) {
            this.worldMatrix.multiplyAWithB(
              this.parent.worldMatrix,
              this.localMatrix,
            );
          } else {
            this.worldMatrix.copy(this.localMatrix);
          }
          this._worldStamp = ++Object3DWorldStampCounter;
        }
      } else {
        dirty = true; // user wrote worldMatrix; children can't trust their cache
        this._worldStamp = ++Object3DWorldStampCounter;
      }

      this._worldDirty = false;
      const children = this.children;
      const n = children.length;
      for (let i = 0; i < n; i++) children[i].updateWorldMatrix(dirty);
    }

    // walks UP the parent chain, refreshing world matrices so this.worldMatrix is
    // correct right now. deliberately does not touch dirty flags or snapshots —
    // see the note below. not valid to call on a node in a cycle.
    private _updateWorldUpward(): void {
      if (this.parent) this.parent._updateWorldUpward();
      if (!this.matrixAutoUpdate) return;
      if (this._localDirty || this._trsChanged()) {
        this.localMatrix.compose(this.position, this.rotation, this.scale);
      }
      if (this.parent)
        this.worldMatrix.multiplyAWithB(
          this.parent.worldMatrix,
          this.localMatrix,
        );
      else this.worldMatrix.copy(this.localMatrix);
    }

    private _trsSnapshot: number[];

    public _trsChanged(): boolean {
      return (
        this._trsSnapshot[0] !== this.position.x ||
        this._trsSnapshot[1] !== this.position.y ||
        this._trsSnapshot[2] !== this.position.z ||
        this._trsSnapshot[3] !== this.rotation.x ||
        this._trsSnapshot[4] !== this.rotation.y ||
        this._trsSnapshot[5] !== this.rotation.z ||
        this._trsSnapshot[6] !== this.rotation.w ||
        this._trsSnapshot[7] !== this.scale.x ||
        this._trsSnapshot[8] !== this.scale.y ||
        this._trsSnapshot[9] !== this.scale.z
      );
    }
  }
}
