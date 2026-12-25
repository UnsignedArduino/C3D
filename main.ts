// any code below is temporarily here, will be moved into separate files later

// game.consoleOverlay.setVisible(true);
game.stats = true;

// single rotating cube, ported from docs/old_main.ts

// 8 unique corners, 3 numbers each
const CUBE_POSITIONS = [
  -1,
  -1,
  -1, // 0  back  bottom left
  1,
  -1,
  -1, // 1  back  bottom right
  1,
  1,
  -1, // 2  back  top    right
  -1,
  1,
  -1, // 3  back  top    left
  -1,
  -1,
  1, // 4  front bottom left
  1,
  -1,
  1, // 5  front bottom right
  1,
  1,
  1, // 6  front top    right
  -1,
  1,
  1, // 7  front top    left
];
// 12 triangles, 3 indices each, CCW from outside
const CUBE_INDICES = [
  4,
  5,
  6,
  4,
  6,
  7, // front  (+Z)
  0,
  3,
  2,
  0,
  2,
  1, // back   (-Z)
  0,
  4,
  7,
  0,
  7,
  3, // left   (-X)
  1,
  2,
  6,
  1,
  6,
  5, // right  (+X)
  3,
  7,
  6,
  3,
  6,
  2, // top    (+Y)
  0,
  1,
  5,
  0,
  5,
  4, // bottom (-Y)
];
// one palette index per triangle
const CUBE_COLORS = [2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7];

const picture = image.create(scene.screenWidth(), scene.screenHeight());
scene.setBackgroundImage(picture);

const cubeMesh = new C3D.Mesh(CUBE_POSITIONS, CUBE_INDICES);
const cubeMaterial = new C3D.FaceColorMaterial(CUBE_COLORS);
const world = new C3D.Scene();

world.background = 9;

const cube1 = new C3D.Model(cubeMesh, cubeMaterial);
world.addChild(cube1);

// textured models

// not square, and different along every edge, so a flipped, mirrored or
// transposed texture is easy to spot
const letterTexture = img`
  2 2 2 2 2 2 2 4
  2 1 1 1 1 1 1 4
  2 1 f f f f 1 4
  2 1 f 1 1 1 1 4
  2 1 f f f 1 1 4
  2 1 f 1 1 1 1 4
  2 1 f 1 1 1 1 4
  2 1 f 1 1 1 1 4
  2 1 1 1 1 1 1 4
  8 8 8 8 8 8 8 8
`;
// colour 0 is transparent
const fenceTexture = img`
  5 5 5 5
  5 . . 5
  5 . . 5
  5 5 5 5
`;
const checkerTexture = img`
  1 c
  c 7
`;

const letterBox = new C3D.Model(
  C3D.Mesh.box(2, 2, 2),
  new C3D.TextureMaterial(letterTexture),
);
letterBox.position.set(-3, 0, 0);
letterBox.scale.set(0.5, 2, 0.5);
world.addChild(letterBox);

// uvs from -2 to 2 repeat the texture, including the negative side
const fence = new C3D.Model(
  new C3D.Mesh(
    [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0],
    [0, 1, 2, 0, 2, 3],
    [-2, 2, 2, 2, 2, -2, -2, -2],
  ),
  new C3D.TextureMaterial(fenceTexture, C3D.CullMode.None),
);
fence.position.set(3, 0, 0);
world.addChild(fence);

// should show through the holes in the fence
const behindFence = new C3D.Model(
  C3D.Mesh.box(),
  new C3D.SingleColorMaterial(2),
);
behindFence.position.set(3, 0, -2);
world.addChild(behindFence);

// big enough to get clipped by the near plane, bent lines here mean the
// perspective correction is wrong. split up because each face gets one brightness,
// so the spot light's circle wouldn't show on just two triangles
const floorMesh = C3D.Mesh.plane(40, 40, 40, 40);
// repeat the texture 10 times
for (let i = 0; i < floorMesh.uvs.length; i++) floorMesh.uvs[i] *= 10;
const floor = new C3D.Model(
  floorMesh,
  // new C3D.TextureMaterial(checkerTexture),
  new C3D.SingleColorMaterial(7),
);
floor.position.set(0, -2, 0);
// nothing is below it, and drawing it into the shadow maps is slow
floor.castShadow = false;
world.addChild(floor);

// one of each built-in shape besides the box, up behind everything else and
// tilted so the plane faces the camera
const shapeMaterial = new C3D.TextureMaterial(letterTexture);
const shapeMeshes = [
  C3D.Mesh.plane(2, 2, 2, 2),
  C3D.Mesh.sphere(1, 12, 8),
  C3D.Mesh.cylinder(1, 2, 12),
  C3D.Mesh.cone(1, 2, 12),
];
for (let i = 0; i < shapeMeshes.length; i++) {
  const shape = new C3D.Model(shapeMeshes[i], shapeMaterial);
  shape.position.set((i - 1.5) * 3, 4, -6);
  shape.rotation.setFromEuler(0.6, 0, 0);
  world.addChild(shape);
}

// const CUBE_AMOUNT = 1000;
// for (let i = 0; i < CUBE_AMOUNT; i++) {
//   const cubeModel = new C3D.Model(cubeMesh, cubeMaterial);
//   cubeModel.position.set(
//     randint(-500, 500) / 100,
//     randint(-500, 500) / 100,
//     randint(-500, 500) / 100,
//   );
//   cubeModel.rotation.setFromEuler(
//     randint(1, 628) / 100,
//     randint(1, 628) / 100,
//     randint(1, 628) / 100,
//   );
//   world.addChild(cubeModel);
// }

const camera = new C3D.PerspectiveCamera(70, 0.1, 100);
// const camera = new C3D.OrthographicCamera(10, 0.1, 100);
camera.position.set(0, 0, 5);
world.addChild(camera);

const sunModel = new C3D.Model(
  C3D.Mesh.sphere(1, 12, 8),
  new C3D.SingleColorMaterial(5),
);
sunModel.position.set(-6, 9, -4);
sunModel.castShadow = false;
sunModel.material.shading = C3D.ShadingMode.Unlit;
world.addChild(sunModel);
const sun = new C3D.DirectionalLight();
sun.position.set(-6, 9, -4);
sun.lookAt(new C3D.Vec3(0, 0, 0));
sun.castShadow = true;
// sun.shadow.setBounds(new C3D.Vec3(0, -1, 0), 10);
sun.shadow.fit = C3D.ShadowFit.View;
sun.shadow.mapSize = 256;
// dim, like the spot light below, so the floor stays under the top level where all
// three lights reach it. any brighter and it can still be at the top level in one
// light's shadow, which hides it. the point light's goes first, since it adds the least
sun.intensity = 0.2;
world.addChild(sun);

// a spot light from the other side, so the shadows cross
const spot = new C3D.SpotLight();
spot.position.set(6, 9, -4);
spot.lookAt(new C3D.Vec3(0, 0, 0));
spot.range = 30; // the floor under the origin is about 13 away
spot.angle = 0.5;
spot.intensity = 0.4;
spot.castShadow = true;
spot.shadow.mapSize = 256;
world.addChild(spot);
// a child of the light, so it follows and turns with it. the light shines along its
// local -Z and a cone's tip is at +Y, so tip it back to point the open end forward
const spotModel = new C3D.Model(
  C3D.Mesh.cone(1, 2, 12),
  new C3D.SingleColorMaterial(4),
);
spotModel.position.set(0, 0, 1); // puts the base at the light
spotModel.rotation.setFromEuler(Math.PI / 2, 0, 0);
spotModel.castShadow = false;
spotModel.material.shading = C3D.ShadingMode.Unlit;
spot.addChild(spotModel);

// a point light low over the floor in front of the cube, shining in every direction
const point = new C3D.PointLight();
point.position.set(-1.5, -1, 1.5);
point.castShadow = true;
world.addChild(point);
// a child of the light, so it follows it
const pointModel = new C3D.Model(
  C3D.Mesh.sphere(0.1, 8, 6),
  new C3D.SingleColorMaterial(5),
);
pointModel.castShadow = false;
pointModel.material.shading = C3D.ShadingMode.Unlit;
point.addChild(pointModel);

const renderer = new C3D.Renderer(picture);
renderer.collectStats = true;

// fly camera: p1 moves (up/down = forward/back, left/right = strafe,
// A/B = rise/fall),
// p2 looks (up/down = pitch, left/right = yaw)
const CAMERA_MOVE_SPEED = 3; // units per second
const CAMERA_TURN_SPEED = Math.PI / 2; // radians per second
const CAMERA_MAX_PITCH = Math.PI / 2 - 0.01; // stop just short of straight up/down
let cameraYaw = 0;
let cameraPitch = 0;

function updateCamera(dt: number) {
  if (controller.player2.left.isPressed()) cameraYaw += CAMERA_TURN_SPEED * dt;
  if (controller.player2.right.isPressed()) cameraYaw -= CAMERA_TURN_SPEED * dt;
  if (controller.player2.up.isPressed()) cameraPitch += CAMERA_TURN_SPEED * dt;
  if (controller.player2.down.isPressed())
    cameraPitch -= CAMERA_TURN_SPEED * dt;
  cameraPitch = Math.max(
    -CAMERA_MAX_PITCH,
    Math.min(CAMERA_MAX_PITCH, cameraPitch),
  );
  // YXZ = yaw about world Y, then pitch about the local X, no roll
  camera.rotation.setFromEuler(cameraPitch, cameraYaw, 0);

  // the camera looks down its local -Z, so yawing that by cameraYaw gives
  // forward = (-sin, 0, -cos) and right = (cos, 0, -sin), kept level so
  // pitching doesn't change the movement plane
  let forward = 0;
  let strafe = 0;
  if (controller.player1.up.isPressed()) forward += 1;
  if (controller.player1.down.isPressed()) forward -= 1;
  if (controller.player1.right.isPressed()) strafe += 1;
  if (controller.player1.left.isPressed()) strafe -= 1;
  const step = CAMERA_MOVE_SPEED * dt;
  const s = Math.sin(cameraYaw);
  const c = Math.cos(cameraYaw);
  camera.position.x += (-s * forward + c * strafe) * step;
  camera.position.z += (-c * forward - s * strafe) * step;
  // A/B rise/fall straight along world Y, regardless of where the camera looks
  if (controller.player1.A.isPressed()) camera.position.y += step;
  if (controller.player1.B.isPressed()) camera.position.y -= step;
}

let lastDebugStrLog = 1000;

game.onUpdate(() => {
  updateCamera(game.currentScene().eventContext.deltaTime);

  // old Transform built R = Ry * Rx * Rz, which is EulerOrder.YXZ (the default)
  const r = (game.runtime() / 8000) * Math.PI;
  cube1.rotation.setFromEuler(r, r, r);
  letterBox.rotation.setFromEuler(r / 2, r, 0);
  // for (let i = 0; i < world.children.length; i++) {
  //   const m = world.children[i];
  //   if (m == camera) {
  //     continue;
  //   }
  //   let r = (game.runtime() / 1000) * Math.PI;
  //   if (i % 3 == 0) {
  //     r /= 4;
  //   } else if (i % 3 == 1) {
  //     r /= 2;
  //   } /* if (i % 3 == 2) */ else {
  //     r /= 1;
  //   }
  //   m.rotation.setFromEuler(r, r / 2, r / 4);
  // }

  renderer.render(world, camera);

  const s = renderer.stats;
  checkTriangleStats(s);
  convertStatTimingsToMs(s);
  const debugStr =
    `tFrame: ${s.timeElapsed}\n` +
    `tModelCollect: ${s.timeModelCollect}\n` +
    `tShadowMap: ${s.timeShadowMap}\n` +
    `tSetupAndMats: ${s.timeModelSetupAndMats}\n` +
    `tMVPs: ${s.timeModelMVPs}\n` +
    `tShadeFaces: ${s.timeModelShadeFaces}\n` +
    `tVertexTrans: ${s.timeModelVertexTrans}\n` +
    `tTriClip: ${s.timeModelTriangleClip}\n` +
    `tProj: ${s.timeModelProjection}\n` +
    `tRaster: ${s.timeModelRasterize}\n` +
    `tResolve: ${s.timeResolve}\n` +
    `pxTest: ${s.pixelsTested}\n` +
    `pxWrite: ${s.pixelsWritten}\n` +
    `tris: ${s.trianglesRasterized} / ${s.trianglesInput}`;

  // picture.print(debugStr, 0, 0, 1);
  if (game.runtime() - lastDebugStrLog > 1000) {
    console.log(debugStr);
    lastDebugStrLog = game.runtime();
  }
});

// every triangle must land in exactly one bucket at each stage, see the comment
// on RendererStats; a mismatch means classification or the clipper fan is off
function checkTriangleStats(st: C3D.RendererStats) {
  const sorted =
    st.trianglesTrivialReject + st.trianglesTrivialAccept + st.trianglesClipped;
  if (st.trianglesInput != sorted) {
    console.log(
      `stats: input ${st.trianglesInput} != reject+accept+clipped ${sorted}`,
    );
  }
  const toRaster = st.trianglesTrivialAccept + st.trianglesClipOutput;
  const drawnOrCulled = st.trianglesCulled + st.trianglesRasterized;
  if (toRaster != drawnOrCulled) {
    console.log(
      `stats: accept+clipOutput ${toRaster} != culled+rasterized ${drawnOrCulled}`,
    );
  }
}

function convertStatTimingsToMs(st: C3D.RendererStats) {
  const convert = (t: number): number => {
    // @ts-expect-error MakeCode Arcade implements roundWithPrecision
    return Math.roundWithPrecision(t / 1000, 3);
  };

  st.timeElapsed = convert(st.timeElapsed);
  st.timeModelCollect = convert(st.timeModelCollect);
  st.timeShadowMap = convert(st.timeShadowMap);
  st.timeResolve = convert(st.timeResolve);
  st.timeModelSetupAndMats = convert(st.timeModelSetupAndMats);
  st.timeModelMVPs = convert(st.timeModelMVPs);
  st.timeModelShadeFaces = convert(st.timeModelShadeFaces);
  st.timeModelVertexTrans = convert(st.timeModelVertexTrans);
  st.timeModelTriangleClip = convert(st.timeModelTriangleClip);
  st.timeModelProjection = convert(st.timeModelProjection);
  st.timeModelRasterize = convert(st.timeModelRasterize);
}
