import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const fontkit = require("fontkit");

const root = path.dirname(fileURLToPath(import.meta.url)) + "/../public";
const roboto700 = fontkit.openSync(root + "/fonts/roboto-700.woff2");
const roboto500 = fontkit.openSync(root + "/fonts/roboto-500.woff2");

const TARGET_W = 400;
const SLOGAN = "Maintenance Made Smarter";

/** Font outlines use y-up; SVG uses y-down — flip when scaling. */
function pathForRun(font, text, size, letterSpacing = 0) {
  const scale = size / font.unitsPerEm;
  const run = font.layout(text);
  let x = 0;
  const parts = [];
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < run.glyphs.length; i++) {
    const g = run.glyphs[i];
    const p = g.path.scale(scale, -scale);
    const d = p.toSVG();
    if (!d || d.length < 4) {
      x += (g.advanceWidth / font.unitsPerEm) * size + letterSpacing;
      continue;
    }
    parts.push(`<g transform="translate(${x.toFixed(2)} 0)"><path d="${d}"/></g>`);
    const b = g.bbox;
    minY = Math.min(minY, -b.maxY * scale);
    maxY = Math.max(maxY, -b.minY * scale);
    x += (g.advanceWidth / font.unitsPerEm) * size + letterSpacing;
  }
  const width = x - (run.glyphs.length ? letterSpacing : 0);
  const top = Number.isFinite(minY) ? minY : 0;
  const bottom = Number.isFinite(maxY) ? maxY : 0;
  return { svg: parts.join(""), width, top, bottom, height: bottom - top };
}

function scaleName() {
  const probe = 48;
  const taskW = pathForRun(roboto700, "Task", probe).width;
  const speckW = pathForRun(roboto700, "Speck", probe).width;
  const scale = TARGET_W / (taskW + speckW);
  const size = probe * scale;
  const task = pathForRun(roboto700, "Task", size);
  const speck = pathForRun(roboto700, "Speck", size);
  const nameTop = Math.min(task.top, speck.top);
  const nameBottom = Math.max(task.bottom, speck.bottom);
  return { size, task, speck, nameTop, nameHeight: nameBottom - nameTop };
}

function sloganForWidth(nameW, minSize = 22) {
  let best = null;
  for (let size = minSize; size <= 36; size += 0.25) {
    const base = pathForRun(roboto500, SLOGAN, size);
    if (base.width > nameW) continue;
    const letterSpacing = (nameW - base.width) / Math.max(1, SLOGAN.length - 1);
    const laid = pathForRun(roboto500, SLOGAN, size, letterSpacing);
    if (Math.abs(laid.width - nameW) <= 0.5) {
      best = { size, letterSpacing, ...laid };
      break;
    }
    if (!best || Math.abs(laid.width - nameW) < Math.abs(best.width - nameW)) {
      best = { size, letterSpacing, ...laid };
    }
  }
  if (!best) {
    const size = minSize;
    const letterSpacing = (nameW - pathForRun(roboto500, SLOGAN, size).width) / Math.max(1, SLOGAN.length - 1);
    best = { size, letterSpacing, ...pathForRun(roboto500, SLOGAN, size, letterSpacing) };
  }
  return best;
}

function paint(chunk, fill) {
  return chunk.replace(/<path d="/g, `<path fill="${fill}" d="`);
}

function buildLogo({ taskFill, speckFill, sloganFill }) {
  const { size, task, speck, nameTop, nameHeight } = scaleName();
  const gap = size * 0.22;
  const slogan = sloganForWidth(TARGET_W);
  const shift = (-nameTop).toFixed(2);
  const taskSvg = paint(task.svg, taskFill);
  const speckSvg = paint(speck.svg, speckFill);
  const sloganSvg = paint(slogan.svg, sloganFill);
  const speckX = task.width;
  const sloganY = (nameHeight + gap + (-slogan.top)).toFixed(2);
  const totalH = nameHeight + gap + slogan.height;
  return {
    width: TARGET_W,
    height: Math.ceil(totalH + 2),
    inner: `<g transform="translate(0 ${shift})">${taskSvg}</g>` +
      `<g transform="translate(${speckX.toFixed(2)} ${shift})">${speckSvg}</g>` +
      `<g transform="translate(0 ${sloganY})">${sloganSvg}</g>`,
    sloganSize: slogan.size
  };
}

function buildNameOnly({ taskFill, speckFill }) {
  const { task, speck, nameTop, nameHeight } = scaleName();
  const shift = (-nameTop).toFixed(2);
  const taskSvg = paint(task.svg, taskFill);
  const speckSvg = paint(speck.svg, speckFill);
  const speckX = task.width;
  return {
    width: TARGET_W,
    height: Math.ceil(nameHeight + 2),
    inner: `<g transform="translate(0 ${shift})">${taskSvg}</g>` +
      `<g transform="translate(${speckX.toFixed(2)} ${shift})">${speckSvg}</g>`
  };
}

function writeSvg(file, body, w, h) {
  const svg =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="TaskSpeck — Maintenance Made Smarter">\n` +
    body + "\n</svg>\n";
  fs.writeFileSync(file, svg);
}

const colour = buildLogo({ taskFill: "#0A2149", speckFill: "#147350", sloganFill: "#0A2149" });
const reversed = buildLogo({ taskFill: "#F4F7F5", speckFill: "#9BE0B8", sloganFill: "#D8E4EC" });
const nameColour = buildNameOnly({ taskFill: "#0A2149", speckFill: "#147350" });
const nameReversed = buildNameOnly({ taskFill: "#F4F7F5", speckFill: "#9BE0B8" });

const imgDir = root + "/images";
writeSvg(imgDir + "/taskspeck-logo-full-colour.svg", colour.inner, colour.width, colour.height);
writeSvg(imgDir + "/taskspeck-logo-full-reversed.svg", reversed.inner, reversed.width, reversed.height);
writeSvg(imgDir + "/taskspeck-name-colour.svg", nameColour.inner, nameColour.width, nameColour.height);
writeSvg(imgDir + "/taskspeck-name-reversed.svg", nameReversed.inner, nameReversed.width, nameReversed.height);

async function exportPngs() {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 512, height: 512 } });
  const namePath = path.resolve(imgDir + "/taskspeck-name-colour.svg");
  const sizes = [
    { out: "taskspeck-icon-32.png", width: 32, height: 32 },
    { out: "taskspeck-icon-180.png", width: 180, height: 180 },
    { out: "taskspeck-icon-192.png", width: 192, height: 192 },
    { out: "taskspeck-icon-512.png", width: 512, height: 512 }
  ];
  for (const job of sizes) {
    await page.setViewportSize({ width: job.width, height: job.height });
    const src = job.full
      ? path.resolve(imgDir + "/taskspeck-logo-full-colour.svg")
      : namePath;
    await page.goto("file://" + src);
    await page.waitForTimeout(100);
    await page.screenshot({
      path: path.resolve(imgDir + "/" + job.out),
      omitBackground: !job.full
    });
  }
  await browser.close();
}

console.log("colour", colour.width, colour.height, "slogan px", colour.sloganSize.toFixed(2));
await exportPngs();
console.log("PNG icons regenerated");