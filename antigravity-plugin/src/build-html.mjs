import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "dist");
fs.mkdirSync(distDir, { recursive: true });

const [jsResult, cssResult] = await Promise.all([
  build({
    entryPoints: [path.join(rootDir, "src", "relay-app.ts")],
    bundle: true,
    minify: true,
    format: "iife",
    target: ["es2022"],
    write: false,
  }),
  build({
    entryPoints: [path.join(rootDir, "src", "styles.css")],
    bundle: true,
    minify: true,
    write: false,
  }),
]);

const jsCode = jsResult.outputFiles[0].text;
const cssCode = cssResult.outputFiles[0].text;

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Agy Go 工作台</title>
<style>${cssCode}</style>
</head>
<body>
<div id="app"></div>
<script>${jsCode}</script>
</body>
</html>`;

const outPath = path.join(distDir, "relay.html");
fs.writeFileSync(outPath, html, "utf8");
console.log(`Built ${outPath} (${Buffer.byteLength(html, "utf8")} bytes)`);
