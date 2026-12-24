// main.ts of the snapshot build
scene.setBackgroundImage(Snapshots.picture);
control.runInParallel(() => {
  pause(500);
  Snapshots.runAll();
});
