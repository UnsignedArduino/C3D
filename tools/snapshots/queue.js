// Lets one process at a time through on this computer, in the order they asked, even
// from different worktrees. Used by snapshots.js.
//
// A port is the lock, because the system frees it however a process ends. The order
// comes from tickets, one file per waiting run in a temporary folder that all worktrees
// share. A ticket counts for as long as its process keeps writing it. If the tickets
// ever go wrong only the order does, two can still never run at once.
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");

const LOCK_PORT = 7102;
const LOCK_GREETING = "C3D snapshots: ";
const REFRESH = 1000;
const STALE = 10 * 1000;
const user = process.getuid ? process.getuid() : ""; // Windows has a folder per user
const TICKETS = path.join(os.tmpdir(), `c3d-snapshots${user}`);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// resolves to false if the port is taken
function tryLock(description, fail) {
  return new Promise((resolve) => {
    // tells the ones that wait what they're waiting for
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.end(LOCK_GREETING + description);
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

// the runs that a process is waiting for or working on, first in line first
function liveTickets() {
  const tickets = [];
  if (!fs.existsSync(TICKETS)) return tickets;
  for (const file of fs.readdirSync(TICKETS).sort()) {
    const full = path.join(TICKETS, file);
    try {
      const age = Date.now() - fs.statSync(full).mtimeMs;
      if (age < STALE)
        tickets.push({ file, description: fs.readFileSync(full, "utf8") });
      else if (age > 6 * STALE) fs.rmSync(full, { force: true });
    } catch (e) {
      // its process just removed it
    }
  }
  return tickets;
}

// created is in ms since 1970 and decides the place in line. a run that continues
// after its process was stopped gets its old place back
const ticketFile = (id, created) => `${created}-${id}`;

const isLive = (id, created) =>
  liveTickets().some((t) => t.file == ticketFile(id, created));

// resolves to true when it's this run's turn, which lasts until this process ends. or
// to false as soon as isDone returns true, because another process finished the run
async function waitForTurn({ id, created, description }, isDone, fail) {
  const mine = ticketFile(id, created);
  fs.mkdirSync(TICKETS, { recursive: true });
  const refresh = () => fs.writeFileSync(path.join(TICKETS, mine), description);
  refresh();
  setInterval(refresh, REFRESH).unref();
  process.on("exit", () =>
    fs.rmSync(path.join(TICKETS, mine), { force: true }),
  );

  let lastMessage = "";
  let silent = 0;
  while (!isDone()) {
    const tickets = liveTickets().filter((t) => t.file <= mine);
    const ahead = tickets.filter((t) => t.file != mine);
    if (ahead.length == 0 && (await tryLock(description, fail))) {
      // it can have finished between the check and getting the lock
      return !isDone();
    }
    const answer = await askLockHolder();
    if (answer.startsWith(LOCK_GREETING)) {
      silent = 0;
      const holder = answer.slice(LOCK_GREETING.length);
      const between = ahead.filter((t) => t.description != holder).length;
      const message =
        `Waiting for ${holder}` + (between ? `, then ${between} more` : "");
      if (message != lastMessage) console.log(message);
      lastMessage = message;
    } else if (ahead.length == 0 && ++silent == 5) {
      // once can be a run that just ended
      fail(`Port ${LOCK_PORT} is in use by another program`);
    }
    await sleep(REFRESH);
  }
  return false;
}

module.exports = { waitForTurn, isLive };
