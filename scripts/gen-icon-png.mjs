// One-off: render icon.svg to a 180x180 PNG for the marketplace entry.
// The SVG uses stroke="currentColor", so we wrap it with an explicit color
// on a rounded dark tile so it reads as a storefront icon.
import { chromium } from 'playwright-core';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..'); // repo root — CWD-independent
const svg = readFileSync(join(root, 'icon.svg'), 'utf8');
const wrapped = svg.replace('fill="none"', 'fill="none" stroke="#f5f5f7"');
if (wrapped === svg) throw new Error('icon.svg: no fill="none" attribute found — the stroke color was not applied');
const html = `<!doctype html><body style="margin:0">
<div style="width:180px;height:180px;border-radius:40px;background:#1d1d2b;display:flex;align-items:center;justify-content:center">
<div style="width:120px;height:120px">${wrapped}</div>
</div>`;
// Prefer an explicit override, else the newest chromium_headless_shell-* cache dir playwright-core left behind.
const findChromium = () => {
  const base = join(homedir(), 'Library/Caches/ms-playwright');
  const found = readdirSync(base).filter((d) => d.startsWith('chromium_headless_shell-')).sort().reverse()
    .map((d) => join(base, d, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'))
    .find((p) => existsSync(p));
  if (!found) throw new Error('no chromium_headless_shell under ~/Library/Caches/ms-playwright — set STT_CHROMIUM to the binary path');
  return found;
};
const browser = await chromium.launch({ executablePath: process.env.STT_CHROMIUM ?? findChromium() });
const page = await browser.newPage({ viewport: { width: 180, height: 180 }, deviceScaleFactor: 2 });
await page.setContent(html);
await page.screenshot({ path: join(root, 'assets/icon-180.png'), clip: { x: 0, y: 0, width: 180, height: 180 } });
await browser.close();
writeFileSync(join(root, 'assets/icon-180.png.check'), 'done');
console.log('written assets/icon-180.png');
