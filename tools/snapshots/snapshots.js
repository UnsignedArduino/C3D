// Compares two versions of the engine: every pixel of the scenes in
// test_C3D_scenes.ts, and the frame times of test_C3D_benchmark.ts.
//
//   pnpm test:visual               the working tree against master
//   pnpm test:speed                same, for frame times
//   pnpm test:visual --ref abc123  against another commit
//
// Those run "test-visual" and "test-speed" below. Each step also has a command, for
// anything else, like comparing three benchmarks:
//
//   node tools/snapshots/snapshots.js capture before --ref master
//   node tools/snapshots/snapshots.js capture after
//   node tools/snapshots/snapshots.js capture-diff before after
//
//   node tools/snapshots/snapshots.js bench before --ref master
//   node tools/snapshots/snapshots.js bench after
//   node tools/snapshots/snapshots.js bench-diff before after
//
// capture and bench build the working tree, or the commit given with --ref. Everything
// is written to built/snapshots, which git ignores.
//
// Needs mkc (npm i -g makecode), and Chrome or Edge. The simulator comes from the
// `mkc serve` on port 7001, or from one started just for this if there is none.
//
//   --headless    no window for benchmarks either, the default without a display.
//                 Only compare times that were measured the same way
//   --no-browser  print a URL to open in any browser instead, and wait for that
//   C3D_BROWSER   environment variable with the path of another Chromium browser
//
// Only one runs at a time on a computer, others wait for their turn before they build
// anything, even from another worktree. Two at once would slow each other down.
//
// Exits with 1 if the images differ, and 2 if something went wrong. Times never fail.
//
// The tests always come from the working tree. Lines in them between "// #if Name" and
// "// #endif" are left out for versions of the engine without a class or enum of that
// name. capture-diff lists their images as missing, test-visual only fails if it's the
// working tree that misses them, and bench-diff shows dashes.
//
// bench-diff takes two or more benchmarks. Its last column is how much ms changed from
// the first one, so below 0% is faster. Scores go the other way, higher is faster.
const { execFileSync, execSync, spawn, spawnSync } = require("child_process");
const fs = require("fs");
const http = require("http");
const net = require("net");
const path = require("path");
const zlib = require("zlib");

const ROOT = path.join(__dirname, "..", "..");
const OUT = path.join(ROOT, "built", "snapshots");
const PORT = 7100;
const MKC_PORT = 7001;
const OWN_MKC_PORT = 7101; // for the one started here, so it's never in the way
const LOCK_PORT = 7102;
const SERVE_TIMEOUT = 3 * 60 * 1000; // the first start downloads the simulator
const RUN_TIMEOUTS = { scenes: 5 * 60 * 1000, benchmark: 15 * 60 * 1000 };

const options = { headless: false, browser: true };

function fail(message) {
  console.error(message);
  process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- checks

function checkMkc() {
  try {
    execSync("mkc --version", { stdio: "pipe" });
  } catch (e) {
    fail("Can't run mkc, install it with: npm i -g makecode");
  }
}

// the full hash, so a branch can't move between two builds
function resolveRef(ref) {
  const git = (...args) =>
    spawnSync("git", args, { cwd: ROOT, encoding: "utf8" }).stdout.trim();
  // a fresh clone of another branch may only have origin/master
  for (const name of [ref, `origin/${ref}`]) {
    const hash = git("rev-parse", "--verify", "-q", `${name}^{commit}`);
    if (!hash) continue;
    console.log(`${name} is ${git("log", "-1", "--format=%h %s", hash)}`);
    return hash;
  }
  return fail(`No commit called ${ref}, it may have to be fetched first`);
}

// ---- taking turns

const LOCK_GREETING = "C3D snapshots: ";

// resolves to false if the port is taken
function tryLock(command) {
  return new Promise((resolve) => {
    // tells the ones that wait what they're waiting for
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.end(`${LOCK_GREETING}${command} in ${ROOT}`);
    });
    server.on("error", (e) =>
      e.code == "EADDRINUSE" ? resolve(false) : fail(String(e)),
    );
    server.listen(LOCK_PORT, "127.0.0.1", () => {
      server.unref();
      resolve(true);
    });
  });
}

// what the program on the lock port says, "" if it's gone or says nothing
function askLockHolder() {
  return new Promise((resolve) => {
    let text = "";
    const socket = net.connect(LOCK_PORT, "127.0.0.1");
    socket.setTimeout(5000, () => socket.destroy());
    socket.on("data", (data) => (text += data));
    socket.on("error", () => {});
    socket.on("close", () => resolve(text));
  });
}

// a port as the lock, because the system frees it however this process ends
async function waitForTurn(command) {
  let waitingFor = "";
  let silent = 0;
  while (!(await tryLock(command))) {
    const holder = await askLockHolder();
    if (holder.startsWith(LOCK_GREETING)) {
      silent = 0;
      if (holder != waitingFor)
        console.log(`Waiting for ${holder.slice(LOCK_GREETING.length)}`);
      waitingFor = holder;
    } else if (++silent == 5) {
      // once can be a run that just ended
      fail(`Port ${LOCK_PORT} is in use by another program`);
    }
    await sleep(1000);
  }
}

// ---- building

const TEST_FILES = ["test_C3D_benchmark.ts", "test_C3D_scenes.ts", "test.ts"];
const MODE_LINE = 'const C3D_TEST_MODE: string = "benchmark";';

// a project of its own with the engine's files and the tests, so --ref never has to
// touch the working tree. mode is one of the modes in test.ts
function build(name, mode, ref) {
  const read = (file) =>
    ref
      ? execFileSync("git", ["show", `${ref}:${file}`], { cwd: ROOT })
      : fs.readFileSync(path.join(ROOT, file));
  console.log(`Building ${name}`);
  const dir = path.join(OUT, "projects", name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const config = JSON.parse(read("pxt.json").toString());
  const engine = config.files.filter((f) => /^C3D_\w+\.ts$/.test(f));
  let source = "";
  for (const f of engine) {
    const text = read(f).toString();
    source += text;
    fs.writeFileSync(path.join(dir, f), text);
  }
  // always today's tests, or there would be nothing to compare
  for (const f of TEST_FILES) {
    let text = fs
      .readFileSync(path.join(ROOT, f), "utf8")
      .replace(/\/\/ #if (\w+)[^]*?\/\/ #endif/g, (block, needed) =>
        new RegExp(`(class|enum) ${needed}\\b`).test(source) ? block : "",
      );
    if (f == "test.ts") {
      if (!text.includes(MODE_LINE)) fail(`test.ts has no line ${MODE_LINE}`);
      text = text.replace(MODE_LINE, MODE_LINE.replace("benchmark", mode));
    }
    fs.writeFileSync(path.join(dir, f), text);
  }
  config.files = [...engine, ...TEST_FILES];
  config.testFiles = [];
  fs.writeFileSync(path.join(dir, "pxt.json"), JSON.stringify(config, null, 4));
  try {
    execSync("mkc build -j", { cwd: dir, stdio: "pipe" });
  } catch (e) {
    fail(`Build failed:\n${e.stdout}${e.stderr}`);
  }
  return path.join(dir, "built", "binary.js");
}

// ---- the simulator

function hasSimulator(port) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: "127.0.0.1", port, path: "/sim.html", timeout: 5000 },
      (res) => {
        res.resume();
        resolve(res.statusCode == 200);
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
  });
}

let stopMkcServe = () => {}; // does something once it's started

function startMkcServe() {
  // an empty project, because serve also builds the one it runs in
  const dir = path.join(OUT, "projects", "_serve");
  fs.mkdirSync(dir, { recursive: true });
  const config = JSON.parse(fs.readFileSync(path.join(ROOT, "pxt.json")));
  config.files = ["main.ts"];
  config.testFiles = [];
  fs.writeFileSync(path.join(dir, "pxt.json"), JSON.stringify(config, null, 4));
  fs.writeFileSync(path.join(dir, "main.ts"), "");
  const windows = process.platform == "win32";
  const serve = spawn(`mkc serve --no-watch -p ${OWN_MKC_PORT}`, {
    cwd: dir,
    shell: true, // mkc is a .cmd file on Windows
    detached: !windows, // a process group, so the shell's children stop too
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const state = { output: "", exited: false };
  serve.stdout.on("data", (data) => (state.output += data));
  serve.stderr.on("data", (data) => (state.output += data));
  serve.on("exit", () => (state.exited = true));
  stopMkcServe = () => {
    if (state.exited) return;
    state.exited = true;
    if (windows) spawnSync("taskkill", ["/pid", `${serve.pid}`, "/t", "/f"]);
    else process.kill(-serve.pid);
  };
  return state;
}

let simulatorPort = 0;

async function findSimulator() {
  if (simulatorPort) return simulatorPort;
  if (await hasSimulator(MKC_PORT)) return (simulatorPort = MKC_PORT);
  // the previous run's can take a moment to stop. if it doesn't, that run was killed
  // and left it behind, so use it
  for (let i = 0; await hasSimulator(OWN_MKC_PORT); i++) {
    if (i == 10) return (simulatorPort = OWN_MKC_PORT);
    await sleep(500);
  }
  console.log("Starting mkc serve, because it isn't running");
  const serve = startMkcServe();
  const end = Date.now() + SERVE_TIMEOUT;
  while (!(await hasSimulator(OWN_MKC_PORT))) {
    if (serve.exited) fail(`mkc serve stopped:\n${serve.output}`);
    if (Date.now() > end) fail(`mkc serve didn't start:\n${serve.output}`);
    await sleep(500);
  }
  return (simulatorPort = OWN_MKC_PORT);
}

// ---- the browser

async function launchBrowser(mode) {
  let chromium;
  try {
    chromium = require("playwright-core").chromium;
  } catch (e) {
    fail("playwright-core is missing, run pnpm install (or use --no-browser)");
  }
  const noDisplay =
    process.platform == "linux" &&
    !process.env.DISPLAY &&
    !process.env.WAYLAND_DISPLAY;
  // a window is closer to how games run, but only times care about that
  const headless = mode == "scenes" || options.headless || noDisplay;
  if (mode == "benchmark")
    console.log(headless ? "Measuring headless" : "Keep the window visible");
  const custom = process.env.C3D_BROWSER;
  const choices = custom
    ? [{ executablePath: custom }]
    : [{ channel: "chrome" }, { channel: "msedge" }, {}];
  const errors = [];
  for (const choice of choices) {
    try {
      return await chromium.launch({ ...choice, headless });
    } catch (e) {
      errors.push(e.message.split("\n")[0]);
    }
  }
  return fail(
    `No browser could be started. Install Chrome or Edge, set C3D_BROWSER to the path of one, or use --no-browser\n  ${errors.join("\n  ")}`,
  );
}

// opens the page and fails if it doesn't get to the end. returns what closes it
async function openPage(url, mode) {
  const browser = await launchBrowser(mode);
  const page = await browser.newPage();
  let closing = false;
  const closed = () => {
    if (!closing) fail("The browser was closed before the tests finished");
  };
  page.on("close", closed);
  page.on("crash", () => fail("The page crashed"));
  browser.on("disconnected", closed);
  const minutes = RUN_TIMEOUTS[mode] / 60000;
  const timer = setTimeout(async () => {
    const giveUp = (log) =>
      fail(`Not finished after ${minutes} minutes. The log ends with:\n${log}`);
    setTimeout(() => giveUp("(the page doesn't answer)"), 5000);
    giveUp(await page.evaluate("log.slice(-1000)"));
  }, RUN_TIMEOUTS[mode]);
  await page.goto(url);
  return async () => {
    closing = true;
    clearTimeout(timer);
    await browser.close();
  };
}

// ---- running

const PAGE = `<!doctype html><title>C3D snapshots</title>
<body style="margin:0;background:#222;color:#fff;font:14px monospace">
<iframe id="sim" style="width:480px;height:400px;border:0"></iframe>
<pre id="status">loading</pre>
<script>
const sim = document.getElementById("sim");
const status = document.getElementById("status");
let code, log = "", finished = false;
function finish(how) {
  if (finished) return;
  finished = true;
  fetch("/save", { method: "POST", body: log }).then(() => (status.textContent = "FINISHED, " + how));
}
addEventListener("message", (e) => {
  const d = e.data;
  if (!d) return;
  if (d.type == "ready" && code) {
    const read = (key) => { const m = new RegExp("^//\\\\s+" + key + "=([^\\\\n]+)", "m").exec(code); return m ? JSON.parse(m[1]) : undefined; };
    const meta = read("meta");
    sim.contentWindow.postMessage({ type: "run", parts: [], builtinParts: [], code, partDefinitions: {}, fnArgs: {},
      cdnUrl: meta.cdnUrl, version: meta.target, storedState: {}, frameCounter: 1, boardDefinition: read("boardDefinition"),
      options: { theme: "green", player: "" }, id: "snapshots" }, "*");
    status.textContent = "running";
  }
  if (d.type == "bulkserial") for (const line of d.data) log += line.data;
  if (d.type == "debugger" && d.exceptionMessage) {
    log += "\\nEXCEPTION " + d.exceptionMessage + "\\n";
    finish("with an exception");
  }
  if (/C3D_(BENCH|SCENES)_DONE/.test(log)) finish("you can close this tab");
});
fetch("/binary.js").then((r) => r.text()).then((text) => { code = text; sim.src = "/sim.html"; });
</script>`;

async function run(binary, outFile, mode) {
  const simulator = await findSimulator();
  const url = `http://127.0.0.1:${PORT}/`;
  let saved;
  const finished = new Promise((resolve) => (saved = resolve));
  await new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url == "/") {
        res.setHeader("content-type", "text/html");
        res.end(PAGE);
      } else if (req.url == "/binary.js") {
        res.end(fs.readFileSync(binary));
      } else if (req.url == "/save") {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          fs.writeFileSync(outFile, body);
          res.end("ok", () => {
            server.close();
            server.closeAllConnections();
            saved();
          });
        });
      } else {
        // the simulator itself comes from mkc serve
        const proxied = http.request(
          { host: "127.0.0.1", port: simulator, path: req.url },
          (r) => {
            res.writeHead(r.statusCode, r.headers);
            r.pipe(res);
          },
        );
        proxied.on("error", () => {
          res.statusCode = 502;
          res.end();
          fail(`mkc serve on port ${simulator} stopped answering`);
        });
        req.pipe(proxied);
      }
    });
    server.on("error", (e) =>
      fail(
        e.code == "EADDRINUSE"
          ? `Port ${PORT} is in use by another program`
          : String(e),
      ),
    );
    server.listen(PORT, "127.0.0.1", resolve);
  });
  if (options.browser) {
    console.log(
      mode == "benchmark" ? "Measuring, takes a few minutes" : "Drawing",
    );
    const close = await openPage(url, mode);
    await finished;
    await close();
  } else {
    console.log(`Open ${url} and wait for FINISHED`);
    await finished;
  }
}

// ---- reading and drawing snapshots

const PALETTE =
  "000000 ffffff ff2121 ff93c4 ff8135 fff609 249ca3 78dc52 003fad 87f2ff 8e2ec4 a4839f 5c406c e5cdc4 91463d 000000"
    .split(" ")
    .map((hex) => [0, 2, 4].map((i) => parseInt(hex.substr(i, 2), 16)));

function load(name) {
  const file = path.join(OUT, `${name}.txt`);
  if (!fs.existsSync(file)) fail(`No capture called ${name}`);
  const images = {};
  const stats = {};
  let current = null;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const [kind, a, b, c] = line.trim().split(" ");
    if (kind == "SNAP") images[a] = current = { w: +b, h: +c, cols: [] };
    else if (kind == "COL") current.cols.push(a);
    else if (kind == "STATS") stats[a] = b;
    else if (kind == "EXCEPTION") fail(`${name}: ${line}`);
  }
  for (const n in images) {
    const s = images[n];
    if (s.cols.length != s.w || s.cols.some((col) => col.length != s.h))
      fail(`${name}: ${n} is incomplete, capture it again`);
  }
  if (Object.keys(images).length == 0) fail(`${name} has no images`);
  return { images, stats };
}

function writePng(file, w, h, rgb) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++)
    rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w, 0);
  header.writeUInt32BE(h, 4);
  header[8] = 8; // bits per channel
  header[9] = 2; // RGB
  fs.writeFileSync(
    file,
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", header),
      chunk("IDAT", zlib.deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

// every image in one grid, at 2x. colorAt gets (image, x, y)
function writeSheet(file, images, colorAt) {
  const perRow = 4;
  const cellW = 164;
  const cellH = 132;
  const zoom = 2;
  const w = perRow * cellW * zoom;
  const h = Math.ceil(images.length / perRow) * cellH * zoom;
  const rgb = Buffer.alloc(w * h * 3, 60);
  images.forEach((image, i) => {
    const left = (i % perRow) * cellW;
    const top = Math.floor(i / perRow) * cellH;
    for (let x = 0; x < image.w * zoom; x++)
      for (let y = 0; y < image.h * zoom; y++) {
        const c = colorAt(image, Math.floor(x / zoom), Math.floor(y / zoom));
        rgb.set(c, ((top * zoom + y) * w + left * zoom + x) * 3);
      }
  });
  writePng(file, w, h, rgb);
  console.log(`Wrote ${path.relative(ROOT, file)}`);
}

const pixel = (image, x, y) => parseInt(image.cols[x][y], 16);

// prints what differs, and returns how many images do and how many only b has
function captureDiff(nameA, nameB, listSame) {
  const a = load(nameA);
  const b = load(nameB);
  const names = [
    ...new Set([...Object.keys(a.images), ...Object.keys(b.images)]),
  ];
  const pairs = [];
  let different = 0;
  let added = 0;
  for (const n of names) {
    const before = a.images[n];
    const after = b.images[n];
    if (!before) {
      console.log(`${n.padEnd(22)} missing in ${nameA}`);
      added++;
      continue;
    }
    if (!after || before.w != after.w || before.h != after.h) {
      console.log(`${n.padEnd(22)} missing in ${nameB} or a different size`);
      different++;
      continue;
    }
    let count = 0;
    let first = "";
    for (let x = 0; x < before.w; x++)
      for (let y = 0; y < before.h; y++) {
        const p = pixel(before, x, y);
        const q = pixel(after, x, y);
        if (p == q) continue;
        if (count == 0) first = `first at (${x}, ${y}), ${p} -> ${q}`;
        count++;
      }
    // triangle and pixel counts, a change there can be invisible
    const sameStats = a.stats[n] == b.stats[n];
    if (count > 0 || !sameStats) different++;
    if (count > 0 || !sameStats || listSame)
      console.log(
        n.padEnd(22) + (count ? ` ${count} pixels differ, ${first}` : " same"),
      );
    if (!sameStats) console.log(`  stats ${a.stats[n]}\n     -> ${b.stats[n]}`);
    pairs.push({ w: before.w, h: before.h, before, after });
  }
  // the new images, darkened, with the changed pixels in magenta
  writeSheet(path.join(OUT, "diff.png"), pairs, (pair, x, y) =>
    pixel(pair.before, x, y) != pixel(pair.after, x, y)
      ? [255, 0, 255]
      : PALETTE[pixel(pair.after, x, y)].map((v) => v >> 2),
  );
  return { total: names.length, different, added };
}

// ---- timings

function loadBench(name) {
  const file = path.join(OUT, `${name}_bench.txt`);
  if (!fs.existsSync(file)) fail(`No benchmark called ${name}`);
  const bench = { name, tests: {}, summary: null };
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    if (line.startsWith("EXCEPTION")) fail(`${name}: ${line}`);
    const json = /^C3D_BENCH_JSON (.*)/.exec(line);
    if (!json) continue;
    const data = JSON.parse(json[1]);
    if (data.type == "error") fail(`${name}: ${data.message}`);
    if (data.type == "result") bench.tests[data.name] = data;
    if (data.type == "summary") bench.summary = data;
  }
  if (Object.keys(bench.tests).length == 0) fail(`${name} has no results`);
  return bench;
}

// how much b differs from a, like "-12.3%"
function change(a, b) {
  const percent = ((b / a - 1) * 100).toFixed(1);
  return `${percent > 0 ? "+" : ""}${percent}%`;
}

// one row per benchmark for every test, compared with the first benchmark
function printTimes(names) {
  const benches = names.map(loadBench);
  // ms is what the score uses, the parts add up to about the mean
  const columns = {
    ms: (t) => t.ms,
    mean: (t) => t.meanMs,
    p95: (t) => t.p95Ms,
    max: (t) => t.maxMs,
    map: (t) => t.partsMs.shadowMap,
    normals: (t) => t.partsMs.normals,
    geom: (t) => t.partsMs.vertex + t.partsMs.clip + t.partsMs.project,
    raster: (t) => t.partsMs.raster,
    resolve: (t) => t.partsMs.resolve,
  };
  const row = (test, name, cells) =>
    console.log(
      test.padEnd(20) +
        name.padEnd(16) +
        cells.map((c) => c.padStart(9)).join(""),
    );
  const comparing = benches.length > 1;
  const first = benches[0];
  const header = Object.keys(columns);
  if (comparing) header.push("change");
  row("test", "benchmark", header);
  const tests = new Set(benches.flatMap((b) => Object.keys(b.tests)));
  for (const test of tests)
    for (const bench of benches) {
      const result = bench.tests[test];
      const cells = Object.values(columns).map((read) =>
        result ? read(result).toFixed(2) : "-",
      );
      if (comparing) {
        const base = first.tests[test];
        const known = bench != first && base && result;
        cells.push(known ? change(base.ms, result.ms) : "-");
      }
      row(test, bench.name, cells);
    }
  for (const bench of benches) {
    const { name, summary } = bench;
    let line = `${name}: ${summary ? `score ${summary.score}` : "no score"}`;
    if (bench != first && summary && first.summary)
      line += ` (${change(first.summary.score, summary.score)})`;
    console.log(line);
  }
}

// ---- command line

const buildScenes = (name, ref) => build(name, "scenes", ref);
const buildBench = (name, ref) => build(`${name}_bench`, "benchmark", ref);

async function capture(name, binary) {
  await run(binary, path.join(OUT, `${name}.txt`), "scenes");
  const images = Object.values(load(name).images);
  writeSheet(path.join(OUT, `${name}.png`), images, (image, x, y) =>
    PALETTE[pixel(image, x, y)],
  );
}

async function bench(name, binary) {
  await run(binary, path.join(OUT, `${name}_bench.txt`), "benchmark");
}

// or comparing a commit with itself would look like a pass
function sameEngineNote(ref) {
  const same = spawnSync("git", ["diff", "--quiet", ref, "--", "C3D_*.ts"], {
    cwd: ROOT,
  });
  return same.status == 0
    ? "NOTE: both versions have the same C3D_*.ts files. Use --ref with a commit from before your change"
    : "";
}

// both before running either, so edits made during the run don't end up in it
function buildBoth(buildOne, prefix, ref) {
  const before = buildOne(`${prefix}_before`, ref);
  const after = buildOne(`${prefix}_after`, null);
  const note = sameEngineNote(ref);
  console.log("Both versions are built, editing files is safe again");
  return { before, after, note };
}

async function testVisual(ref) {
  const { before, after, note } = buildBoth(buildScenes, "visual", ref);
  await capture("visual_before", before);
  await capture("visual_after", after);
  const { total, different, added } = captureDiff(
    "visual_before",
    "visual_after",
    false,
  );
  let verdict = `${different ? "FAIL" : "PASS"}: ${different} of ${total - added} images differ`;
  if (added) verdict += `, ${added} new ones have nothing to compare with`;
  console.log(verdict);
  if (different)
    console.log("If that's intended, check the .png files listed above");
  if (note) console.log(note);
  process.exitCode = different ? 1 : 0;
}

async function testSpeed(ref) {
  const { before, after, note } = buildBoth(buildBench, "speed", ref);
  await bench("speed_before", before);
  await bench("speed_after", after);
  printTimes(["speed_before", "speed_after"]);
  console.log(
    "Times are noisy: the same code has differed by 14% in score. Run it a few times before trusting a change",
  );
  if (note) console.log(note);
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (name) => {
    const at = args.indexOf(name);
    if (at >= 0) args.splice(at, 1);
    return at >= 0;
  };
  options.headless = flag("--headless");
  options.browser = !flag("--no-browser");
  let ref = null;
  const at = args.indexOf("--ref");
  if (at >= 0) ref = args.splice(at, 2)[1] || fail("--ref needs a commit");
  const [command, ...names] = args;
  const usage = "Usage: see the top of tools/snapshots/snapshots.js";
  const count = names.length;
  const known = {
    "test-visual": count == 0,
    "test-speed": count == 0,
    capture: count == 1,
    bench: count == 1,
    "capture-diff": count == 2,
    "bench-diff": count >= 2,
  };
  if (!known[command] || names.some((n) => !/^[\w-]+$/.test(n))) fail(usage);
  fs.mkdirSync(OUT, { recursive: true });
  if (command == "capture-diff") {
    const { total, different, added } = captureDiff(names[0], names[1], true);
    console.log(`${total} images, ${different + added} with differences`);
    process.exitCode = different + added ? 1 : 0;
    return;
  }
  if (command == "bench-diff") {
    printTimes(names);
    return;
  }
  checkMkc();
  if (command.startsWith("test-")) ref = ref || "master";
  if (ref) ref = resolveRef(ref);
  await waitForTurn(command);
  if (command == "test-visual") await testVisual(ref);
  if (command == "test-speed") await testSpeed(ref);
  if (command == "capture") await capture(names[0], buildScenes(names[0], ref));
  if (command == "bench") {
    await bench(names[0], buildBench(names[0], ref));
    printTimes(names);
  }
}

process.on("exit", () => stopMkcServe());
// without these the exit handler doesn't run
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
  process.on(signal, () => process.exit(130));

main().then(
  () => stopMkcServe(), // it would keep this running
  (e) => fail(e.stack),
);
