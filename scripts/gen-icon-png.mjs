// One-off: render icon.svg to a 180x180 PNG for the marketplace entry.
// The SVG uses stroke="currentColor", so we wrap it with an explicit color
// on a rounded dark tile so it reads as a storefront icon.
import { chromium } from 'playwright-core';
import { readFileSync, writeFileSync } from 'node:fs';

const svg = readFileSync('icon.svg', 'utf8');
const wrapped = svg.replace('fill="none"', 'fill="none" stroke="#f5f5f7"');
const html = `<!doctype html><body style="margin:0">
<div style="width:180px;height:180px;border-radius:40px;background:#1d1d2b;display:flex;align-items:center;justify-content:center">
<div style="width:120px;height:120px">${wrapped}</div>
</div>`;
const browser = await chromium.launch({
  executablePath: '/Users/vincent/Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell',
});
const page = await browser.newPage({ viewport: { width: 180, height: 180 }, deviceScaleFactor: 2 });
await page.setContent(html);
await page.screenshot({ path: 'assets/icon-180.png', clip: { x: 0, y: 0, width: 180, height: 180 } });
await browser.close();
writeFileSync('assets/icon-180.png.check', 'done');
console.log('written assets/icon-180.png');
