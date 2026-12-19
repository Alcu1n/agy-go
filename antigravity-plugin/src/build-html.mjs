import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "dist");
fs.mkdirSync(distDir, { recursive: true });

const result = await build({
  entryPoints: [path.join(rootDir, "src", "relay-app.ts")],
  bundle: true,
  minify: true,
  format: "iife",
  target: ["es2022"],
  write: false,
});

const jsCode = result.outputFiles[0].text;

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Agy Go 接力</title>
<style>
  :root {
    color-scheme: light dark;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--color-background-primary, #0f1218);
    color: var(--color-text-primary, #eef2f8);
    font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif);
    font-size: 13px;
    line-height: 1.45;
    -webkit-font-smoothing: antialiased;
  }
  .shell {
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    max-width: 520px;
    margin: 0 auto;
  }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }
  .brand-copy { min-width: 0; }
  .session-title {
    font-size: 13.5px;
    font-weight: 600;
    color: var(--color-text-primary, inherit);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .mark {
    width: 34px;
    height: 34px;
    border-radius: 10px;
    display: grid;
    place-items: center;
    background: color-mix(in srgb, #5b7bff 16%, transparent);
    color: #7091ff;
    flex-shrink: 0;
  }
  .title {
    font-size: 14px;
    font-weight: 600;
    letter-spacing: -0.01em;
  }
  .subtitle {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11.5px;
    color: var(--color-text-secondary, rgba(255,255,255,0.62));
  }
  .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    flex-shrink: 0;
  }
  .dot-on { background: #31c47d; }
  .dot-off { background: #e89b2d; }
  .panel {
    background: var(--color-background-secondary, rgba(255,255,255,0.04));
    border: 1px solid var(--color-border-primary, rgba(255,255,255,0.09));
    border-radius: 13px;
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 9px;
  }
  .row-between {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .label {
    font-size: 12px;
    font-weight: 600;
    color: var(--color-text-secondary, rgba(255,255,255,0.72));
  }
  .muted {
    font-size: 11.5px;
    color: var(--color-text-tertiary, rgba(255,255,255,0.5));
  }
  .pill {
    font-size: 11px;
    font-weight: 600;
    padding: 2px 8px;
    border-radius: 999px;
  }
  .pill-on {
    background: color-mix(in srgb, #31c47d 18%, transparent);
    color: #31c47d;
  }
  .pill-warn {
    background: color-mix(in srgb, #e89b2d 18%, transparent);
    color: #e89b2d;
  }
  .select {
    width: 100%;
    padding: 7px 10px;
    border-radius: 9px;
    border: 1px solid var(--color-border-primary, rgba(255,255,255,0.12));
    background: var(--color-background-primary, rgba(0,0,0,0.2));
    color: var(--color-text-primary, inherit);
    font-size: 12.5px;
    outline: none;
  }
  .meta-line {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    font-size: 11.5px;
    color: var(--color-text-secondary, rgba(255,255,255,0.62));
  }
  .actions-row {
    display: flex;
    gap: 8px;
  }
  button {
    font: inherit;
    cursor: pointer;
    border-radius: 8px;
    transition: opacity 0.14s ease;
  }
  button:hover { opacity: 0.86; }
  .btn-ghost {
    border: 1px solid var(--color-border-primary, rgba(255,255,255,0.12));
    background: transparent;
    color: var(--color-text-secondary, inherit);
    padding: 4px 10px;
    font-size: 11.5px;
    font-weight: 500;
  }
  .btn-secondary {
    border: 1px solid var(--color-border-primary, rgba(255,255,255,0.12));
    background: var(--color-background-tertiary, rgba(255,255,255,0.06));
    color: var(--color-text-primary, inherit);
    padding: 6px 11px;
    font-size: 12px;
    font-weight: 500;
  }
  .qr-panel { align-items: center; }
  .qr-card {
    width: 184px;
    height: 184px;
    padding: 10px;
    border-radius: 14px;
    background: #ffffff;
    display: grid;
    place-items: center;
    box-shadow: 0 4px 18px rgba(0,0,0,0.14);
  }
  .qr-card svg {
    width: 100%;
    height: 100%;
    display: block;
  }
  .qr-hint {
    font-size: 11.5px;
    color: var(--color-text-secondary, rgba(255,255,255,0.65));
  }
  .pin-box {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 12px;
    border-radius: 10px;
    background: var(--color-background-tertiary, rgba(255,255,255,0.05));
  }
  .pin {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 20px;
    font-weight: 600;
    letter-spacing: 0.08em;
    font-variant-numeric: tabular-nums;
  }
  .pin-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .countdown {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11.5px;
    color: var(--color-text-tertiary, rgba(255,255,255,0.55));
    font-variant-numeric: tabular-nums;
  }
  .net-list {
    width: 100%;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .net-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 5px 9px;
    border-radius: 8px;
    background: var(--color-background-tertiary, rgba(255,255,255,0.035));
    font-size: 11.5px;
    color: var(--color-text-secondary, rgba(255,255,255,0.65));
  }
  .net-row code {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    color: var(--color-text-primary, inherit);
  }
  .log-list {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .log-item {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 9px;
    border-radius: 8px;
    background: var(--color-background-tertiary, rgba(255,255,255,0.04));
    font-size: 11.5px;
  }
  .log-time {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    color: var(--color-text-tertiary, rgba(255,255,255,0.45));
    flex-shrink: 0;
  }
  .log-text { flex: 1; word-break: break-word; }
  .log-sent .log-text { color: #31c47d; }
  .log-error .log-text { color: #f06060; }
</style>
</head>
<body>
<div id="root"></div>
<script>${jsCode}</script>
</body>
</html>`;

const outPath = path.join(distDir, "relay.html");
fs.writeFileSync(outPath, html, "utf8");
console.log(`Built ${outPath} (${Buffer.byteLength(html)} bytes)`);
