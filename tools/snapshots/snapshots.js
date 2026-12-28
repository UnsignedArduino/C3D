// Compares two versions of the engine: every pixel of the scenes in
// test_C3D_scenes.ts, and the frame times of test_C3D_benchmark.ts. Needs `mkc serve`
// running (it borrows its simulator) and a browser.
//
//   node tools/snapshots/snapshots.js capture before --ref master
//   node tools/snapshots/snapshots.js capture after
//   node tools/snapshots/snapshots.js capture-diff before after
//
//   node tools/snapshots/snapshots.js bench before --ref master
//   node tools/snapshots/snapshots.js bench after
//   node tools/snapshots/snapshots.js bench-diff before after
//
// capture and bench build the working tree, or the commit given with --ref, then
// print a URL to open and exit once the page is done. Everything is written to
// built/snapshots, which git ignores.
//
// The tests always come from the working tree. Lines in them between "// #if Name" and
// "// #endif" are left out for versions of the engine without a class or enum of that
// name. capture-diff lists their images as missing, and bench-diff shows dashes.
//
// bench-diff takes two or more benchmarks. Its last column is how much ms changed from
// the first one, so below 0% is faster. Scores go the other way, higher is faster.
const { execFileSync, execSync } = require("child_process");
const fs = require("fs");
const http = require("http");
const path = require("path");
const zlib = require("zlib");

const ROOT = path.join(__dirname, "..", "..");
const OUT = path.join(ROOT, "built", "snapshots");
const PORT = 7100;
const MKC_PORT = 7001;

function fail(message) {
  console.error(message);
  process.exit(1);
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

function run(binary, outFile) {
  return new Promise((resolve) => {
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
            resolve(body);
          });
        });
      } else {
        // the simulator itself comes from mkc serve
        const proxied = http.request(
          { host: "127.0.0.1", port: MKC_PORT, path: req.url },
          (r) => {
            res.writeHead(r.statusCode, r.headers);
            r.pipe(res);
          },
        );
        proxied.on("error", () => {
          res.statusCode = 502;
          res.end();
          console.error(`Nothing answers on port ${MKC_PORT}, start mkc serve`);
        });
        req.pipe(proxied);
      }
    });
    server.on("error", (e) => fail(String(e)));
    server.listen(PORT, "127.0.0.1", () =>
      console.log(`Open http://127.0.0.1:${PORT}/ and wait for FINISHED`),
    );
  });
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

function captureDiff(nameA, nameB) {
  const a = load(nameA);
  const b = load(nameB);
  const names = [
    ...new Set([...Object.keys(a.images), ...Object.keys(b.images)]),
  ];
  const pairs = [];
  let different = 0;
  for (const n of names) {
    const before = a.images[n];
    const after = b.images[n];
    if (!before || !after || before.w != after.w || before.h != after.h) {
      console.log(`${n.padEnd(22)} missing or a different size`);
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
  console.log(`${names.length} images, ${different} with differences`);
  process.exitCode = different ? 1 : 0;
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

async function main() {
  const args = process.argv.slice(2);
  let ref = null;
  const at = args.indexOf("--ref");
  if (at >= 0) ref = args.splice(at, 2)[1] || fail("--ref needs a commit");
  const [command, ...names] = args;
  const usage = "Usage: see the top of tools/snapshots/snapshots.js";
  if (names.length == 0 || names.some((n) => !/^[\w-]+$/.test(n))) fail(usage);
  fs.mkdirSync(OUT, { recursive: true });
  const name = names[0];
  if (command == "capture") {
    await run(build(name, "scenes", ref), path.join(OUT, `${name}.txt`));
    const images = Object.values(load(name).images);
    writeSheet(path.join(OUT, `${name}.png`), images, (image, x, y) =>
      PALETTE[pixel(image, x, y)],
    );
  } else if (command == "bench") {
    await run(
      build(`${name}_bench`, "benchmark", ref),
      path.join(OUT, `${name}_bench.txt`),
    );
    printTimes([name]);
  } else if (command == "capture-diff" && names.length == 2) {
    captureDiff(names[0], names[1]);
  } else if (command == "bench-diff" && names.length >= 2) {
    printTimes(names);
  } else {
    fail(usage);
  }
}

main();
