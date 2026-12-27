// Runs the benchmark in test.ts in a headless browser and reports the results. Needs
// `mkc serve` running, and Chrome installed (or CHROME_PATH set to a Chromium).
//
//   node tools/benchmark/run.js
//
// Exits with 1 if the benchmark crashes, reports an error, skips a test or takes too
// long. Everything is written to built/benchmark, which git ignores: report.md,
// results.json, console.log and screenshot.png. In a GitHub workflow the report also
// goes on the run's summary page.
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright-core");

const URL = process.env.BENCHMARK_URL || "http://127.0.0.1:7001/";
const TIMEOUT_MINUTES = Number(process.env.BENCHMARK_TIMEOUT_MINUTES || 15);
const OUT = path.join(__dirname, "..", "..", "built", "benchmark");
const JSON_PREFIX = "C3D_BENCH_JSON ";

// resolves with everything the benchmark logged, and why it failed, if it did
async function run() {
  const chrome = process.env.CHROME_PATH;
  const browser = await chromium.launch(
    chrome ? { executablePath: chrome } : { channel: "chrome" },
  );
  const messages = [];
  let log = "";
  let failure = null;
  let crashed = false;
  try {
    const page = await browser.newPage({
      viewport: { width: 800, height: 640 },
    });
    let finish;
    const finished = new Promise((resolve) => (finish = resolve));
    page.on("console", (message) => {
      // the simulator puts a log level like "l>" in front
      const text = message.text().trim().replace(/^\w>/, "");
      if (!text) return;
      log += text + "\n";
      if (text.startsWith(JSON_PREFIX)) {
        const data = JSON.parse(text.slice(JSON_PREFIX.length));
        messages.push(data);
        if (data.type == "error") failure = `Benchmark error: ${data.message}`;
      } else if (!text.startsWith("[")) {
        console.log(text);
      }
      if (crashed) {
        failure += "\n" + text;
      } else if (text.includes("Simulator crashed")) {
        crashed = true;
        failure = text;
        // the next message has the line numbers in test.ts
        setTimeout(finish, 1000);
      }
      if (text.includes("C3D_BENCH_DONE")) finish();
    });
    await page.goto(URL);
    const timer = setTimeout(() => {
      failure = `Not finished after ${TIMEOUT_MINUTES} minutes`;
      finish();
    }, TIMEOUT_MINUTES * 60 * 1000);
    await finished;
    clearTimeout(timer);
    // the results are only on screen after the next frame
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(OUT, "screenshot.png") });
  } catch (e) {
    failure = failure || String(e);
  } finally {
    await browser.close();
  }
  return { messages, log, failure };
}

// what's missing from a run that seemed to work, or null
function findProblem(start, results, summary) {
  if (!start) return "The benchmark never started";
  const missing = start.tests.filter(
    (name) => !results.some((result) => result.name == name),
  );
  if (missing.length > 0) return `No results for ${missing.join(", ")}`;
  if (!summary) return "No summary";
  return null;
}

function makeReport(results, summary) {
  const row = (cells) => `| ${cells.join(" | ")} |`;
  const lines = [
    `## C3D benchmark: ${summary.score}`,
    "",
    `Took ${Math.round(summary.seconds)} s. Best quality with at least ` +
      `${summary.smoothFps} fps in every game: **${summary.bestSmoothQuality}**`,
    "",
    row(["Group", "Score"]),
    row(["---", "---:"]),
    ...Object.entries(summary.groupScores).map(row),
    "",
    row(["Game quality", "Average fps"]),
    row(["---", "---:"]),
    ...Object.entries(summary.qualityFps).map(([quality, fps]) =>
      row([quality, fps.toFixed(0)]),
    ),
    "",
    "<details><summary>Every test</summary>",
    "",
    row(["Test", "ms", "Noise", "fps", "p95 ms", "max ms", "Slowest part"]),
    row(["---", "---:", "---:", "---:", "---:", "---:", "---"]),
    ...results.map((result) => {
      const [part, ms] = Object.entries(result.partsMs).sort(
        (a, b) => b[1] - a[1],
      )[0];
      return row([
        result.name + (result.capped ? " (stopped early)" : ""),
        result.ms.toFixed(2),
        `${result.noisePercent.toFixed(1)}%`,
        result.fps.toFixed(0),
        result.p95Ms.toFixed(2),
        result.maxMs.toFixed(2),
        `${part}, ${ms.toFixed(2)} ms`,
      ]);
    }),
    "",
    "</details>",
    "",
    "Noise is how far apart the even and odd rounds were. Speeds differ between " +
      "machines, so only compare runs from the same one.",
  ];
  return lines.join("\n") + "\n";
}

async function main() {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  const { messages, log, failure } = await run();
  fs.writeFileSync(path.join(OUT, "console.log"), log);

  const start = messages.find((m) => m.type == "start");
  const results = messages.filter((m) => m.type == "result");
  const summary = messages.find((m) => m.type == "summary");
  const problem = failure || findProblem(start, results, summary);
  fs.writeFileSync(
    path.join(OUT, "results.json"),
    JSON.stringify({ problem, start, results, summary }, null, 2) + "\n",
  );
  const report = problem
    ? `## C3D benchmark failed\n\n\`\`\`\n${problem}\n\`\`\`\n`
    : makeReport(results, summary);
  fs.writeFileSync(path.join(OUT, "report.md"), report);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  }
  if (problem) {
    console.error(`FAILED: ${problem}`);
    process.exitCode = 1;
  }
}

main();
