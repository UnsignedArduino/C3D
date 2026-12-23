const fs = require("fs");

const path = process.argv[2] || "built/binary.js";
const src = fs.readFileSync(path, "utf-8");

const pattern = /function (\w+)_mk\(s\)\s*\{([\s\S]*?)\}\s*\}/g;

const counts = [];
let match;
while ((match = pattern.exec(src)) !== null) {
    const name = match[1];
    const body = match[2];
    const n = (body.match(/\w+\s*:/g) || []).length;
    counts.push([n, name]);
}

counts
    .sort((a, b) => b[0] - a[0])
    .slice(0, 25)
    .forEach(([n, name]) => {
        const flag = n >= 128 ? "  <-- SLOW" : n >= 100 ? "  <-- close" : "";
        console.log(`${String(n).padStart(4)}  ${name}${flag}`);
    });
