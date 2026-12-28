// The entry point for everything that tests the engine. main.ts stays empty and this
// is in pxt.json's testFiles, so none of it ships with the extension.
//
//   benchmark  how fast the engine is, see test_C3D_benchmark.ts
//   scenes     draws fixed scenes and logs their pixels, see test_C3D_scenes.ts
//
// tools/snapshots/snapshots.js replaces the value on the next line in its builds.
const C3D_TEST_MODE: string = "benchmark";

if (C3D_TEST_MODE == "scenes") C3DScenes.start();
else C3DBench.start();
