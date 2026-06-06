// Zero-dependency bundler: turns the multi-file dev app into one
// self-contained HTML file in dist/ that runs from file:// (double-click).
//
//   node build.js
//
// What it does:
//   - inlines styles.css into a <style> tag
//   - embeds solver.js + worker.js (minus its importScripts line) into a
//     <script id="workerScript"> element; app.js builds the Worker from this
//     via a Blob URL, which is what makes file:// work in every browser
//   - inlines app.js into a normal <script>

const fs = require("fs");
const path = require("path");

const root = __dirname;
const distDir = path.join(root, "dist");
const outFile = path.join(distDir, "lock-solver.html");

function read(name) {
    return fs.readFileSync(path.join(root, name), "utf8");
}

const html = read("lock-solver.html");
const css = read("styles.css");
const solver = read("solver.js");

// worker.js pulls in solver.js with importScripts at runtime; in the bundle
// the two are concatenated, so that line must go.
const worker = read("worker.js")
    .replace(/^\s*importScripts\([^)]*\);\s*$/m, "")
    .trim();

const app = read("app.js");

const workerSource = solver + "\n\n" + worker + "\n";

// Replace the external <link> and <script> references with inlined content.
let bundle = html;

bundle = bundle.replace(
    /<link rel="stylesheet" href="styles\.css">/,
    "<style>\n" + css + "</style>"
);

bundle = bundle.replace(
    /<script src="app\.js"><\/script>/,
    '<script id="workerScript" type="text/js-worker">\n' +
    workerSource +
    "</script>\n\n" +
    "<script>\n" +
    app +
    "</script>"
);

if (bundle.includes('href="styles.css"') || bundle.includes('src="app.js"')) {
    throw new Error(
        "Build failed: an external asset reference was not replaced. " +
        "Did the markup in lock-solver.html change?"
    );
}

fs.mkdirSync(distDir, { recursive: true });
fs.writeFileSync(outFile, bundle);

const kb = (Buffer.byteLength(bundle) / 1024).toFixed(1);
console.log("Built " + path.relative(root, outFile) + " (" + kb + " KB)");
