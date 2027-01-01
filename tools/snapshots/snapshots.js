// Compares two versions of the engine: every pixel of the scenes in
// test_C3D_scenes.ts, and the frame times of test_C3D_benchmark.ts.
//
//   pnpm test:visual                the working tree against master
//   pnpm test:speed                 same, for frame times
//   pnpm test:visual --ref abc123   against another commit
//   pnpm test:speed --after abc123  a commit instead of the working tree
//   pnpm test:speed --rounds 5      more rounds than the usual 3, to be more certain
//
// Every run starts by copying the files it needs to a folder of its own, so they can be
// edited again right after. Then it waits for its turn, because only one runs at a time
// on a computer: two at once would slow each other down. If it's stopped before it's
// done, it can be continued with the same files and the same place in line:
//
//   node tools/snapshots/snapshots.js status     lists the runs
//   node tools/snapshots/snapshots.js wait <id>  continues one, or shows its results
//
// The folders are in built/snapshots/runs, which git ignores. Worktrees all use the one
// of the main checkout, so results outlive them. The newest ones are kept.
//
// "test-visual" and "test-speed" are what the pnpm commands run. Their steps also have
// commands, for anything else, like comparing three benchmarks:
//
//   node tools/snapshots/snapshots.js capture before --ref master
//   node tools/snapshots/snapshots.js capture after
//   node tools/snapshots/snapshots.js capture-diff before after
//
//   node tools/snapshots/snapshots.js bench before --ref master
//   node tools/snapshots/snapshots.js bench after
//   node tools/snapshots/snapshots.js bench-diff before after
//
// A name there is the newest capture or benchmark this worktree made with it. The diffs
// also take one half of any run, like <id>/after.
//
// Needs mkc (npm i -g makecode), and Chrome or Edge. The simulator comes from the
// `mkc serve` on port 7001, or from one started just for this if there is none.
//
//   --headless    no window for benchmarks either, the default without a display.
//                 Only compare times that were measured the same way
//   --no-browser  print a URL to open in any browser instead, and wait for that
//   C3D_BROWSER   environment variable with the path of another Chromium browser
//
// Exits with 1 if the images differ, and 2 if something went wrong. Times never fail.
//
// The tests always come from the working tree. Lines in them between "// #if Name" and
// "// #endif" are left out for versions of the engine without a class or enum of that
// name. capture-diff lists their images as missing, test-visual only fails if it's the
// newer version that misses them, and bench-diff shows dashes.
//
// Benchmarks load the page once per round. test-speed takes turns between the two
// versions, so a computer that gets slower over time slows down both. The times are in
// ms per frame, lower is faster. Scores go the other way, higher is faster.
const {
  exec,
  execFileSync,
  execSync,
  spawn,
  spawnSync,
} = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { promisify } = require("util");
const zlib = require("zlib");
const { isLive, waitForTurn } = require("./queue.js");

const ROOT = path.join(__dirname, "..", "..");
const OUT = path.join(mainCheckout(), "built", "snapshots");
const RUNS = path.join(OUT, "runs");
const BASELINES = path.join(OUT, "baselines");
const KEEP_RUNS = 30;
const KEEP_BASELINES = 20;
const DAY = 24 * 60 * 60 * 1000;
const PORT = 7100;
const MKC_PORT = 7001;
const OWN_MKC_PORT = 7101; // for the one started here, so it's never in the way
const SERVE_TIMEOUT = 3 * 60 * 1000; // the first start downloads the simulator
const DEFAULT_ROUNDS = 3;
// per page load
const RUN_TIMEOUTS = { scenes: 5 * 60 * 1000, benchmark: 15 * 60 * 1000 };

let options = { headless: false, browser: true }; // saved with the run
let currentRun = null; // while it's this process that works on it

function git(...args) {
  const result = spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
  return (result.stdout || "").trim();
}

// where .git is, for a worktree that's the checkout it was made from
function mainCheckout() {
  const common = path.resolve(ROOT, git("rev-parse", "--git-common-dir"));
  return path.basename(common) == ".git" ? path.dirname(common) : ROOT;
}

function fail(message) {
  console.error(message);
  if (currentRun) {
    fs.appendFileSync(runFile(currentRun, "report.txt"), `${message}\n`);
    const verdict = String(message).split("\n")[0];
    updateRun(currentRun, { state: "failed", exitCode: 2, verdict });
  }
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
  // a fresh clone of another branch may only have origin/master
  for (const name of [ref, `origin/${ref}`]) {
    const hash = git("rev-parse", "--verify", "-q", `${name}^{commit}`);
    if (!hash) continue;
    console.log(`${name} is ${git("log", "-1", "--format=%h %s", hash)}`);
    return hash;
  }
  return fail(`No commit called ${ref}, it may have to be fetched first`);
}

// ---- runs
//
// A run is a folder with everything it needs, so any process can work on it:
//   run.json         what to do, and how far it is
//   projects/        a project per version, with copies of the files
//   <version>.txt    what the scenes logged, or <version>_<round>.txt for a benchmark
//   report.txt       what it printed

const runFile = (run, ...names) => path.join(RUNS, run.id, ...names);

// null if there is none, or if it's being written right now
function readRun(id) {
  try {
    return JSON.parse(fs.readFileSync(path.join(RUNS, id, "run.json"), "utf8"));
  } catch (e) {
    return null;
  }
}

function updateRun(run, changes) {
  Object.assign(run, changes);
  fs.writeFileSync(runFile(run, "run.json"), JSON.stringify(run, null, 2));
}

const isOver = (run) => run.state == "finished" || run.state == "failed";

// newest first
function allRuns() {
  if (!fs.existsSync(RUNS)) return [];
  const runs = fs.readdirSync(RUNS).map(readRun).filter(Boolean);
  return runs.sort((a, b) => b.created - a.created);
}

// also keeps the line for later, for when someone else shows the results
function report(line) {
  console.log(line);
  if (currentRun)
    fs.appendFileSync(runFile(currentRun, "report.txt"), `${line}\n`);
}

function prune() {
  allRuns()
    .filter((run) => !isLive(run.id, run.created))
    // one that stopped halfway can still be continued for a day
    .filter((run) => isOver(run) || Date.now() - run.created > DAY)
    .slice(KEEP_RUNS)
    .forEach((run) =>
      fs.rmSync(path.join(RUNS, run.id), { recursive: true, force: true }),
    );
}

const describeRun = (run) => `${run.command} ${run.id} in ${run.worktree}`;

// copies all the files now, so they can change while the run waits. a version is a
// name and the commit to take the engine from, or null for the working tree
function submit(command, mode, versions, rounds) {
  prune();
  const created = Date.now();
  const time = new Date(created - new Date().getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 19)
    .replace(/[-:]/g, "")
    .replace("T", "-");
  const random = crypto.randomBytes(2).toString("hex");
  const id = `${time}-${command.replace("test-", "")}-${random}`;
  const run = { id, command, mode, created, rounds, options };
  run.worktree = ROOT;
  run.branch = git("rev-parse", "--abbrev-ref", "HEAD");
  run.head = git("rev-parse", "HEAD");
  run.versions = versions.map(({ name, ref }) => ({
    name,
    commit: ref,
    ...copyProject(runFile(run, "projects", name), mode, ref),
  }));
  updateRun(run, { state: "queued" });
  console.log(`Copied the files for run ${id}, editing them is safe again`);
  return run;
}

// ---- building

const TEST_FILES = ["test_C3D_benchmark.ts", "test_C3D_scenes.ts", "test.ts"];
const MODE_LINE = 'const C3D_TEST_MODE: string = "benchmark";';
const ROUNDS_LINE = /const ROUNDS = \d+;/;

const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");

// a project of its own with the engine's files and the tests, so a commit never has to
// touch the working tree. mode is one of the modes in test.ts. returns hashes of the
// engine and of everything together
function copyProject(dir, mode, ref) {
  const read = (file) =>
    ref
      ? execFileSync("git", ["show", `${ref}:${file}`], { cwd: ROOT })
      : fs.readFileSync(path.join(ROOT, file));
  fs.mkdirSync(dir, { recursive: true });
  const config = JSON.parse(read("pxt.json").toString());
  const engine = config.files.filter((f) => /^C3D_\w+\.ts$/.test(f));
  let source = "";
  for (const f of engine) {
    const text = read(f).toString();
    source += text;
    fs.writeFileSync(path.join(dir, f), text);
  }
  let everything = source;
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
    if (f == "test_C3D_benchmark.ts") {
      // more rounds are more page loads instead, see bench
      if (!ROUNDS_LINE.test(text)) fail(`${f} has no line ${ROUNDS_LINE}`);
      text = text.replace(ROUNDS_LINE, "const ROUNDS = 1;");
    }
    everything += text;
    fs.writeFileSync(path.join(dir, f), text);
  }
  config.files = [...engine, ...TEST_FILES];
  config.testFiles = [];
  const configText = JSON.stringify(config, null, 4);
  everything += configText;
  fs.writeFileSync(path.join(dir, "pxt.json"), configText);
  return { engineHash: sha256(source), projectHash: sha256(everything) };
}

// not execSync, which would stop this run's ticket from being refreshed
async function build(run, version) {
  console.log(`Building ${version.name}`);
  const cwd = runFile(run, "projects", version.name);
  try {
    await promisify(exec)("mkc build -j", { cwd, maxBuffer: 1 << 26 });
  } catch (e) {
    fail(`Building ${version.name} failed:\n${e.stdout}${e.stderr}`);
  }
  return path.join(cwd, "built", "binary.js");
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
  const dir = path.join(OUT, "_serve");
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
  if (mode == "benchmark" && !headless) console.log("Keep the window visible");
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
  fetch("/save", { method: "POST", body: log }).then((r) => r.text()).then((next) => {
    if (next == "more") location.reload();
    else status.textContent = "FINISHED, " + how;
  });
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

// loads the page once per job, which is a binary to run and a file for what it logs.
// check is called with that file after each one
async function runJobs(jobs, mode, check) {
  const simulator = await findSimulator();
  const url = `http://127.0.0.1:${PORT}/`;
  let current = 0;
  let saved = () => {};
  const server = http.createServer((req, res) => {
    if (req.url == "/") {
      res.setHeader("content-type", "text/html");
      res.end(PAGE);
    } else if (req.url == "/binary.js") {
      res.setHeader("cache-control", "no-store"); // every job has the same URL
      res.end(fs.readFileSync(jobs[current].binary));
    } else if (req.url == "/save") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const { outFile } = jobs[current];
        fs.writeFileSync(outFile, body);
        check(outFile);
        // with --no-browser it's the page that starts the next one
        const reload = !options.browser && current + 1 < jobs.length;
        if (reload) current++;
        res.end(reload ? "more" : "done", () => {
          if (!reload) saved();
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
  await new Promise((resolve) => server.listen(PORT, "127.0.0.1", resolve));
  if (options.browser) {
    for (; current < jobs.length; current++) {
      console.log(jobs[current].message);
      const finished = new Promise((resolve) => (saved = resolve));
      const close = await openPage(url, mode);
      await finished;
      await close();
    }
  } else {
    const finished = new Promise((resolve) => (saved = resolve));
    console.log(`Open ${url} and wait for FINISHED`);
    await finished;
  }
  server.close();
  server.closeAllConnections();
}

// ---- reading and drawing snapshots

const PALETTE =
  "000000 ffffff ff2121 ff93c4 ff8135 fff609 249ca3 78dc52 003fad 87f2ff 8e2ec4 a4839f 5c406c e5cdc4 91463d 000000"
    .split(" ")
    .map((hex) => [0, 2, 4].map((i) => parseInt(hex.substr(i, 2), 16)));

function load(file, name) {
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
  report(`Wrote ${file}`);
}

const pixel = (image, x, y) => parseInt(image.cols[x][y], 16);

// prints what differs, and returns how many images do and how many only b has
function captureDiff(fileA, nameA, fileB, nameB, diffFile, listSame) {
  const a = load(fileA, nameA);
  const b = load(fileB, nameB);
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
      report(`${n.padEnd(22)} missing in ${nameA}`);
      added++;
      continue;
    }
    if (!after || before.w != after.w || before.h != after.h) {
      report(`${n.padEnd(22)} missing in ${nameB} or a different size`);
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
      report(
        n.padEnd(22) + (count ? ` ${count} pixels differ, ${first}` : " same"),
      );
    if (!sameStats) report(`  stats ${a.stats[n]}\n     -> ${b.stats[n]}`);
    pairs.push({ w: before.w, h: before.h, before, after });
  }
  // the new images, darkened, with the changed pixels in magenta
  writeSheet(diffFile, pairs, (pair, x, y) =>
    pixel(pair.before, x, y) != pixel(pair.after, x, y)
      ? [255, 0, 255]
      : PALETTE[pixel(pair.after, x, y)].map((v) => v >> 2),
  );
  return { total: names.length, different, added };
}

// ---- timings

// one page load's results by test, and its score
function readRound(file) {
  const round = { tests: {}, score: 0 };
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    if (line.startsWith("EXCEPTION")) fail(`${file}: ${line}`);
    const json = /^C3D_BENCH_JSON (.*)/.exec(line);
    if (!json) continue;
    const data = JSON.parse(json[1]);
    if (data.type == "error") fail(`${file}: ${data.message}`);
    if (data.type == "result") round.tests[data.name] = data;
    if (data.type == "summary") round.score = data.score;
  }
  if (Object.keys(round.tests).length == 0) fail(`${file} has no results`);
  return round;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const half = sorted.length >> 1;
  return sorted.length % 2
    ? sorted[half]
    : (sorted[half - 1] + sorted[half]) / 2;
}

const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length;

// the value to show, and the lowest and highest of the rounds
const spread = (value, rounds) => ({
  value,
  low: Math.min(...rounds),
  high: Math.max(...rounds),
});

// the simulator pauses for about 5 ms when a frame takes over 20 ms. if only some frames
// get that, being slightly slower adds 5 ms to many more of them
function isOnEdge(frames) {
  const paused = frames.filter((ms) => ms > 22).length / frames.length;
  return paused > 0.05 && paused < 0.95;
}

// every round of a benchmark together
function loadBench(files, name) {
  const rounds = files.map(readRound);
  const bench = { name, rounds: rounds.length, tests: {}, score: null };
  for (const test in rounds[0].tests) {
    const results = rounds.map((r) => r.tests[test]);
    if (results.some((r) => !r)) fail(`${name}: a round has no ${test}`);
    const frames = results.map((r) => r.frameMs);
    // every round draws the same frames, so the median of each frame leaves out
    // garbage collection and other hitches, but keeps frames that are really slower
    const count = Math.min(...frames.map((f) => f.length));
    const perFrame = [];
    for (let i = 0; i < count; i++)
      perFrame.push(median(frames.map((f) => f[i])));
    const sorted = frames.flat().sort((a, b) => a - b);
    const stages = {};
    for (const stage in results[0].partsMs)
      stages[stage] = median(results.map((r) => r.partsMs[stage]));
    stages.update = median(results.map((r) => r.updateMs));
    bench.tests[test] = {
      // one hitch can't be left out of a single round, so it's in that end of the range
      ms: spread(mean(perFrame), frames.map(mean)),
      p95: sorted[Math.floor(sorted.length * 0.95)],
      max: sorted[sorted.length - 1],
      onEdge: isOnEdge(sorted),
      stages,
    };
  }
  const scores = rounds.map((r) => r.score);
  if (scores.every((score) => score > 0))
    bench.score = spread(median(scores), scores);
  return bench;
}

// how much b differs from a, like "-12.3%"
function change(a, b) {
  const percent = ((b / a - 1) * 100).toFixed(1);
  return `${percent > 0 ? "+" : ""}${percent}%`;
}

// of the rounds of unchanged code, how often two sets don't overlap by chance:
// 2 of all the ways to split them in two
function chanceOfMark(a, b) {
  let ways = 1;
  for (let i = 1; i <= b; i++) ways = (ways * (a + i)) / i;
  return 2 / ways;
}

// the columns of the second table, and the names the benchmark gives them
const STAGES = {
  update: "update", // the test moving things, before the engine starts
  setup: "setup", // anything without a column
  collect: "collect",
  map: "shadowMap",
  cull: "cull",
  mvp: "mvp",
  normals: "normals",
  vertex: "vertex",
  clip: "clip",
  project: "project",
  raster: "raster",
  resolve: "resolve",
};
const TINY_STAGE = 0.1; // ms, a % would only show noise below this

function row(labels, cells) {
  const text = labels.map((label) => label.padEnd(18)).join("");
  report(text + cells.map((c) => c.padStart(9)).join(""));
}

// whole frames for every test, then each stage, compared with the first benchmark
function printTimes(benches) {
  const first = benches[0];
  const tests = new Set(benches.flatMap((b) => Object.keys(b.tests)));
  const range = (s, digits) =>
    `${s.low.toFixed(digits)}-${s.high.toFixed(digits)}`;
  const overlap = (a, b) => a.low <= b.high && b.low <= a.high;
  // fewer rounds would mark too much
  const canMark = (bench) =>
    bench != first && first.rounds >= 3 && bench.rounds >= 3;

  report(
    "\nWhole frames, ms. The range is over the rounds and includes hitches, so it can be higher",
  );
  let header = "test".padEnd(18);
  for (const { name } of benches) {
    header += name.slice(0, 15).padStart(17) + "range".padStart(14);
    if (name != first.name) header += "change".padStart(9) + " ".repeat(8);
  }
  report(header.trimEnd());
  let marks = 0;
  let onEdge = false;
  for (const test of tests) {
    const base = first.tests[test];
    let line = test.padEnd(18);
    for (const bench of benches) {
      const result = bench.tests[test];
      line += (result ? result.ms.value.toFixed(2) : "-").padStart(17);
      line += (result ? range(result.ms, 2) : "-").padStart(14);
      if (bench == first) continue;
      const known = base && result;
      line += (known ? change(base.ms.value, result.ms.value) : "-").padStart(
        9,
      );
      let mark = "";
      if (known && (base.onEdge || result.onEdge)) {
        mark = " ~20 ms";
        onEdge = true;
      } else if (known && canMark(bench) && !overlap(base.ms, result.ms)) {
        mark = result.ms.low > base.ms.low ? " slower" : " faster";
        marks++;
      }
      line += mark.padEnd(8);
    }
    report(line.trimEnd());
  }

  if (onEdge)
    report(
      "~20 ms: only some of its frames are long enough for the simulator to pause for 5 ms, so a tiny change can look like a big one.",
    );

  report("\nStages, ms. They add up to about the mean, hitches included");
  row(["test", "benchmark"], [...Object.keys(STAGES), "p95", "max"]);
  for (const test of tests)
    for (const bench of benches) {
      const result = bench.tests[test];
      if (!result) {
        row([test, bench.name], ["-"]);
        continue;
      }
      const columns = (t) => [
        ...Object.values(STAGES).map((stage) => t.stages[stage]),
        t.p95,
        t.max,
      ];
      const values = columns(result);
      row(
        [test, bench.name],
        values.map((v) => v.toFixed(2)),
      );
      const base = first.tests[test];
      if (bench == first || !base) continue;
      const before = columns(base);
      row(
        ["", "  change"],
        values.map((v, i) =>
          Math.max(v, before[i]) < TINY_STAGE || before[i] == 0
            ? "."
            : change(before[i], v),
        ),
      );
    }

  report("");
  for (const { name, score } of benches) {
    let line = `${name}: no score`;
    if (score) line = `${name}: score ${score.value} (${range(score, 0)})`;
    if (name != first.name && score && first.score)
      line += ` ${change(first.score.value, score.value)}`;
    report(line);
  }
  const marking = benches.filter(canMark);
  if (marking.length) {
    const expected = mean(
      marking.map((b) => chanceOfMark(first.rounds, b.rounds)),
    );
    report(
      `${marks} marked faster or slower, because their ranges don't overlap. Without any real change that would be about ${Math.round(expected * tests.size * marking.length)}, so only believe the ones that show up in another run too. --rounds 5 is more certain`,
    );
  }
}

// ---- working on a run

const roundFiles = (run, name) =>
  Array.from({ length: run.rounds }, (_, i) =>
    runFile(run, `${name}_${i + 1}.txt`),
  );
const loadRunBench = (run, name) => loadBench(roundFiles(run, name), name);

async function draw(run, version) {
  const binary = await build(run, version);
  const outFile = runFile(run, `${version.name}.txt`);
  const job = { binary, outFile, message: `Drawing ${version.name}` };
  await runJobs([job], run.mode, (file) => load(file, version.name));
}

function writeImages(run, version) {
  const file = runFile(run, `${version.name}.txt`);
  const images = Object.values(load(file, version.name).images);
  writeSheet(
    runFile(run, `${version.name}.png`),
    images,
    (image, x, y) => PALETTE[pixel(image, x, y)],
  );
}

// the images of a commit only have to be drawn once for the same tests
const baselineFile = (version) =>
  path.join(BASELINES, `${version.projectHash}.txt`);

function saveBaseline(run, version) {
  fs.mkdirSync(BASELINES, { recursive: true });
  const file = baselineFile(version);
  fs.copyFileSync(runFile(run, `${version.name}.txt`), file);
  fs.readdirSync(BASELINES)
    .map((f) => path.join(BASELINES, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
    .slice(KEEP_BASELINES)
    .forEach((f) => fs.rmSync(f));
}

// every round measures all versions, and every second one in the opposite order, so a
// computer that gets slower over time doesn't make the last version look worse
async function measure(run) {
  const binaries = [];
  for (const version of run.versions) binaries.push(await build(run, version));
  const jobs = [];
  for (let round = 1; round <= run.rounds; round++) {
    const turn = run.versions.map(({ name }, i) => ({
      binary: binaries[i],
      outFile: runFile(run, `${name}_${round}.txt`),
      message: `Measuring ${name}, round ${round} of ${run.rounds}`,
    }));
    jobs.push(...(round % 2 ? turn : turn.reverse()));
  }
  await runJobs(jobs, run.mode, readRound);
}

// or comparing a commit with itself would look like a pass
function noteSameEngine(run) {
  const [before, after] = run.versions;
  if (before.engineHash == after.engineHash)
    report(
      "NOTE: both versions have the same C3D_*.ts files. Use --ref with a commit from before your change",
    );
}

async function testVisual(run) {
  const [before, after] = run.versions;
  const beforeFile = runFile(run, "before.txt");
  const baseline = baselineFile(before);
  const reuse = fs.existsSync(baseline);
  if (reuse) {
    console.log("Using the images of before from an earlier run");
    fs.copyFileSync(baseline, beforeFile);
  } else {
    await draw(run, before);
    saveBaseline(run, before);
  }
  await draw(run, after);
  const sameText = () =>
    fs.readFileSync(beforeFile, "utf8") ==
    fs.readFileSync(runFile(run, "after.txt"), "utf8");
  if (reuse && !sameText()) {
    // could also be from another browser or version of mkc
    console.log("Something differs, so drawing before again to be sure");
    await draw(run, before);
    saveBaseline(run, before);
  }
  writeImages(run, before);
  writeImages(run, after);
  const { total, different, added } = captureDiff(
    beforeFile,
    "before",
    runFile(run, "after.txt"),
    "after",
    runFile(run, "diff.png"),
    false,
  );
  let verdict = `${different ? "FAIL" : "PASS"}: ${different} of ${total - added} images differ`;
  if (added) verdict += `, ${added} new ones have nothing to compare with`;
  report(verdict);
  if (different)
    report("If that's intended, check the .png files listed above");
  noteSameEngine(run);
  return { verdict, exitCode: different ? 1 : 0 };
}

async function testSpeed(run) {
  await measure(run);
  const benches = run.versions.map(({ name }) => loadRunBench(run, name));
  printTimes(benches);
  noteSameEngine(run);
  const [a, b] = benches.map((bench) => bench.score);
  const scores = a && b;
  return {
    verdict: scores
      ? `score ${a.value} -> ${b.value} (${change(a.value, b.value)})`
      : "no score",
    exitCode: 0,
  };
}

async function captureOne(run) {
  const [version] = run.versions;
  await draw(run, version);
  writeImages(run, version);
  return { verdict: `captured ${version.name}`, exitCode: 0 };
}

async function benchOne(run) {
  await measure(run);
  const [{ name }] = run.versions;
  printTimes([loadRunBench(run, name)]);
  return { verdict: `measured ${name}`, exitCode: 0 };
}

const WORK = {
  "test-visual": testVisual,
  "test-speed": testSpeed,
  capture: captureOne,
  bench: benchOne,
};

// waits for the run's turn and does it, or shows the results if it's already over or
// another process finishes it first
async function finishRun(run) {
  const { id, created } = run;
  let latest = run;
  const isDone = () => {
    latest = readRun(id) || latest;
    return isOver(latest);
  };
  const ticket = { id, created, description: describeRun(run) };
  if (isDone() || !(await waitForTurn(ticket, isDone, fail))) {
    const file = runFile(run, "report.txt");
    if (fs.existsSync(file)) process.stdout.write(fs.readFileSync(file));
    process.exitCode = latest.exitCode;
    return;
  }
  options = run.options;
  currentRun = run;
  // what's left from a process that was stopped halfway
  fs.rmSync(runFile(run, "report.txt"), { force: true });
  updateRun(run, { state: "running" });
  const { verdict, exitCode } = await WORK[run.command](run);
  // keeps the source, in case it was never committed
  for (const { name } of run.versions)
    for (const made of ["built", "pxt_modules"])
      fs.rmSync(runFile(run, "projects", name, made), {
        recursive: true,
        force: true,
      });
  updateRun(run, { state: "finished", verdict, exitCode });
  currentRun = null;
  console.log(`Results are in ${path.join(RUNS, id)}`);
  process.exitCode = exitCode;
}

// ---- command line

// what a name in capture-diff or bench-diff stands for, see the top
function findResult(name, mode) {
  const [id, version] = name.split("/");
  const run = version
    ? readRun(id)
    : allRuns().find(
        (r) =>
          r.command == (mode == "scenes" ? "capture" : "bench") &&
          r.worktree == ROOT &&
          r.state == "finished" &&
          r.versions[0].name == name,
      );
  const found = run && run.versions.some((v) => v.name == (version || name));
  if (!found || run.mode != mode || run.state != "finished")
    fail(`No finished ${mode == "scenes" ? "capture" : "benchmark"} ${name}`);
  return { run, version: version || name };
}

function printStatus() {
  const runs = allRuns().slice(0, KEEP_RUNS);
  if (runs.length == 0) console.log("No runs yet");
  for (const run of runs) {
    let { state } = run;
    if (!isOver(run) && !isLive(run.id, run.created)) state = "stopped";
    let line = `${run.id.padEnd(36)} ${state.padEnd(9)} ${run.branch} ${run.head.slice(0, 7)}`;
    if (run.verdict) line += `, ${run.verdict}`;
    console.log(line);
  }
  if (runs.some((run) => !isOver(run)))
    console.log("Continue a stopped one with: snapshots.js wait <id>");
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (name) => {
    const at = args.indexOf(name);
    if (at >= 0) args.splice(at, 1);
    return at >= 0;
  };
  const value = (name) => {
    const at = args.indexOf(name);
    if (at < 0) return null;
    return args.splice(at, 2)[1] || fail(`${name} needs a value`);
  };
  options.headless = flag("--headless");
  options.browser = !flag("--no-browser");
  let ref = value("--ref");
  let after = value("--after");
  const roundsText = value("--rounds");
  const rounds = roundsText == null ? DEFAULT_ROUNDS : Number(roundsText);
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 50)
    fail("--rounds needs a number from 1 to 50");
  const [command, ...names] = args;
  const count = names.length;
  const known = {
    "test-visual": count == 0,
    "test-speed": count == 0,
    status: count == 0,
    wait: count == 1,
    capture: count == 1,
    bench: count == 1,
    "capture-diff": count == 2,
    "bench-diff": count >= 2,
  };
  const isTest = command == "test-visual" || command == "test-speed";
  if (
    !known[command] ||
    names.some((n) => !/^[\w-]+(\/[\w-]+)?$/.test(n)) ||
    (WORK[command] && names.some((n) => n.includes("/"))) ||
    (after && !isTest) ||
    (ref && !WORK[command])
  )
    fail("Usage: see the top of tools/snapshots/snapshots.js");

  if (command == "status") return printStatus();
  if (command == "capture-diff") {
    const [a, b] = names.map((name) => findResult(name, "scenes"));
    const { total, different, added } = captureDiff(
      runFile(a.run, `${a.version}.txt`),
      names[0],
      runFile(b.run, `${b.version}.txt`),
      names[1],
      path.join(OUT, "diff.png"),
      true,
    );
    console.log(`${total} images, ${different + added} with differences`);
    process.exitCode = different + added ? 1 : 0;
    return;
  }
  if (command == "bench-diff") {
    const benches = names.map((name) => {
      const { run, version } = findResult(name, "benchmark");
      return loadBench(roundFiles(run, version), name);
    });
    return printTimes(benches);
  }

  checkMkc();
  if (command == "wait") {
    const run = readRun(names[0]);
    if (!run) fail(`No run called ${names[0]}, see snapshots.js status`);
    return finishRun(run);
  }
  if (isTest) ref = ref || "master";
  if (ref) ref = resolveRef(ref);
  if (after) after = resolveRef(after);
  const versions = isTest
    ? [
        { name: "before", ref },
        { name: "after", ref: after },
      ]
    : [{ name: names[0], ref }];
  const mode = /visual|capture/.test(command) ? "scenes" : "benchmark";
  await finishRun(submit(command, mode, versions, rounds));
}

process.on("exit", () => stopMkcServe());
// without these the exit handlers don't run
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
  process.on(signal, () => process.exit(130));

main().then(
  () => stopMkcServe(), // it would keep this running
  (e) => fail(e.stack),
);
