import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

fs.mkdirSync(distDir, { recursive: true });

// 1. Bundle MCP server as a self-contained zero-dependency ESM file
await esbuild.build({
  entryPoints: [path.join(rootDir, 'src', 'server.mjs')],
  outfile: path.join(distDir, 'server.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  minify: true,
  treeShaking: true,
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
  sourcemap: false,
});

// 2. Bundle browser UI into a single self-contained HTML file (no external network requests)
const uiBuild = await esbuild.build({
  entryPoints: [path.join(rootDir, 'src', 'ui', 'app.mjs')],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
  write: false,
});

const jsCode = uiBuild.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>UE Asset Viewer</title>
  <style>
    :root {
      color-scheme: light dark;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 16px;
      background: var(--color-background-primary, #111318);
      color: var(--color-text-primary, #e5e7eb);
      font-family: var(--font-sans, system-ui, -apple-system, "Segoe UI", sans-serif);
      font-size: 13px;
      line-height: 1.5;
    }
    .wrap {
      max-width: 720px;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .title-row {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }
    .title {
      margin: 0;
      font-size: 15px;
      font-weight: 600;
      overflow-wrap: anywhere;
      word-break: normal;
    }
    .tag {
      font-size: 11px;
      padding: 2px 7px;
      border-radius: 999px;
      background: var(--color-background-secondary, #1e222b);
      color: var(--color-text-secondary, #9ca3af);
      border: 1px solid var(--color-border-primary, #2e3440);
      white-space: nowrap;
    }
    .pill {
      font-size: 11px;
      font-weight: 500;
      padding: 3px 9px;
      border-radius: 999px;
      white-space: nowrap;
    }
    .pill-ok {
      background: var(--color-background-success, rgba(34, 197, 94, 0.15));
      color: var(--color-text-success, #4ade80);
    }
    .pill-warn {
      background: var(--color-background-warning, rgba(245, 158, 11, 0.16));
      color: var(--color-text-warning, #fbbf24);
    }
    .pill-err {
      background: var(--color-background-danger, rgba(239, 68, 68, 0.16));
      color: var(--color-text-danger, #f87171);
    }
    .pill-info {
      background: var(--color-background-info, rgba(56, 189, 248, 0.15));
      color: var(--color-text-info, #38bdf8);
    }
    .msg {
      color: var(--color-text-secondary, #9ca3af);
      font-size: 12.5px;
      overflow-wrap: anywhere;
      word-break: break-word;
    }
    .card {
      background: var(--color-background-secondary, #171a21);
      border: 1px solid var(--color-border-primary, #2a303c);
      border-radius: 10px;
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .card-title {
      font-size: 12px;
      font-weight: 600;
      color: var(--color-text-secondary, #9ca3af);
    }
    .info-row {
      display: grid;
      grid-template-columns: 72px 1fr;
      gap: 8px;
      align-items: baseline;
    }
    .label {
      color: var(--color-text-secondary, #9ca3af);
      font-size: 12px;
    }
    .val {
      word-break: break-all;
      font-size: 12.5px;
    }
    code.val {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    .btn-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-top: 4px;
    }
    .btn {
      appearance: none;
      border: 1px solid var(--color-border-primary, #323947);
      background: var(--color-background-primary, #1f242f);
      color: var(--color-text-primary, #e5e7eb);
      padding: 6px 11px;
      border-radius: 7px;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
    }
    .btn:hover:not(:disabled) {
      border-color: var(--color-ring-primary, #38bdf8);
    }
    .btn:disabled {
      opacity: 0.55;
      cursor: default;
    }
    .btn-primary {
      background: #0284c7;
      border-color: #0284c7;
      color: #ffffff;
    }
    .btn-primary:hover:not(:disabled) {
      background: #0369a1;
      border-color: #0369a1;
    }
    .cand-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .cand-item {
      text-align: left;
      padding: 8px 10px;
      border-radius: 7px;
      border: 1px solid var(--color-border-primary, #2e3440);
      background: var(--color-background-primary, #111318);
      color: inherit;
      cursor: pointer;
    }
    .cand-item:hover:not(:disabled) {
      border-color: var(--color-ring-primary, #38bdf8);
    }
    .cand-path {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12.5px;
      font-weight: 600;
      word-break: break-all;
    }
    .cand-sub {
      font-size: 11.5px;
      color: var(--color-text-secondary, #9ca3af);
      word-break: break-all;
      margin-top: 2px;
    }
    .jump-form {
      display: flex;
      gap: 8px;
    }
    .jump-input {
      flex: 1;
      min-width: 0;
      padding: 6px 10px;
      border-radius: 7px;
      border: 1px solid var(--color-border-primary, #323947);
      background: var(--color-background-primary, #111318);
      color: var(--color-text-primary, #e5e7eb);
      font-size: 12.5px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    .jump-input:focus {
      outline: 2px solid var(--color-ring-primary, #38bdf8);
      outline-offset: -1px;
    }
    .sep {
      border: 0;
      border-top: 1px solid var(--color-border-primary, #2a303c);
      margin: 4px 0;
    }
    .toast {
      position: fixed;
      right: 16px;
      bottom: 14px;
      padding: 6px 12px;
      border-radius: 8px;
      background: var(--color-background-inverse, #f3f4f6);
      color: var(--color-text-inverse, #111827);
      font-size: 12px;
      font-weight: 500;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.3);
    }
  </style>
</head>
<body>
  <div id="app"></div>
  <script>${jsCode}</script>
</body>
</html>
`;

fs.writeFileSync(path.join(distDir, 'viewer.html'), html, 'utf8');

const serverBytes = fs.statSync(path.join(distDir, 'server.mjs')).size;
const htmlBytes = fs.statSync(path.join(distDir, 'viewer.html')).size;
console.log(`Built dist/server.mjs (${serverBytes} bytes) and dist/viewer.html (${htmlBytes} bytes)`);
