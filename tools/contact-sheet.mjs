/**
 * Many poses of the avatar in one image, for judging hands and faces side by side.
 *
 *   pnpm dev
 *   node tools/contact-sheet.mjs out.png letter:A@palm sign:HELLO@close face:wh_question@face
 *
 * See apps/web/dev/contact.tsx for the subjects and views. Options come from the
 * environment: COLS, CELL (e.g. 320x360), MANNEQUIN=1 for the fallback figure,
 * GLB=/path/under/public.glb to compare builds, CHROMIUM_PATH as in screenshot.mjs.
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const [out, ...jobs] = process.argv.slice(2);
if (!out || jobs.length === 0) {
  console.error('usage: node tools/contact-sheet.mjs <out.png> <subject@view>...');
  process.exit(1);
}
const [w, h] = (process.env.CELL ?? '320x360').split('x').map(Number);
const cols = Math.min(jobs.length, Number(process.env.COLS ?? 4));
const query = new URLSearchParams({ w: String(w), h: String(h), cols: String(cols), jobs: JSON.stringify(jobs) });
if (process.env.MANNEQUIN) query.set('mannequin', '1');
if (process.env.GLB) query.set('glb', process.env.GLB);

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'],
});
const page = await browser.newPage({ viewport: { width: w * cols, height: h * Math.ceil(jobs.length / cols) } });
const problems = [];
page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('404')) problems.push(m.text()); });
page.on('pageerror', (e) => problems.push(`PAGEERROR: ${e.message}`));
await page.goto(`http://localhost:5173/dev/contact.html?${query}`);
await page.waitForFunction(() => window.done, undefined, { timeout: 90_000 });
mkdirSync(dirname(out), { recursive: true });
await page.screenshot({ path: out });
await browser.close();
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`wrote ${out}`);
