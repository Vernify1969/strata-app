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
const NAME = "TaskSpeck";

function pathForRun(font, text, size, letterSpacing = 0) {
  const run = font.layout(text);
  let x = 0;
  const parts = [];
  for (let i = 0; i < run.glyphs.length; i++) {
    const g = run.glyphs[i];
    const p = g.path.scale(1 / font.unitsPerEm * size);
    const d = p.toSVG();
    if (!d || d.length < 4) {
      x += (g.advanceWidth / font.unitsPerEm) * size + letterSpacing;
      continue;
    }
    parts.push(`<g transform="translate(${x.toFixed(2)} 0)"><path d="${d}"/></g>`);
    x += (g.advanceWidth / font.unitsPerEm) * size + letterSpacing;
  }
  const width = x - (run.glyphs.length ? letterSpacing : 0);
  const b = run.glyphs.reduce(
    (box, g) => {
      const gb = g.bbox;
      const s = size / font.unitsPerEm;
      return {
        minY: Math.min(box.minY, gb.minY * s),
        maxY: Math.max(box.maxY, gb.maxY * s)
      };
    },
    { minY: 0, maxY: 0 }
  );
  return { svg: parts.join(""), width, ascent: -b.minY, descent: b.maxY };
}

function scaleName() {
  const probe = 48;
  const taskW = pathForRun(roboto700, "Task", probe).width;
  const speckW = pathForRun(roboto700, "Speck", probe).width;
  const nameW = taskW + speckW;
  const scale = TARGET_W / nameW;
  const size = probe * scale;
  const task = pathForRun(roboto700, "Task", size);
  const speck = pathForRun(roboto700, "Speck", size);
  const nameHeight = Math.max(task.ascent + task.descent, speck.ascent + speck.descent);
  return { size, task, speck, nameW: TARGET_W, nameHeight };
}

function sloganForWidth(nameW, fill, minSize = 22) {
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
  return { ...best, fill };
}

function buildLogo({ taskFill, speckFill, sloganFill }) {
  const { size, task, speck, nameW, nameHeight } = scaleName();
  const gap = size * 0.22;
  const slogan = sloganForWidth(nameW, sloganFill);
  const totalH = nameHeight + gap + slogan.ascent + slogan.descent;
  const paint = (chunk, fill) => chunk.replace(/<path d="/g, `<path fill="${fill}" d="`);
  const taskSvg = paint(task.svg, taskFill);
  const speckSvg = paint(speck.svg, speckFill);
  const sloganSvg = paint(slogan.svg, sloganFill);
  const speckX = task.width;
  const sloganY = nameHeight + gap;
  return {
    width: TARGET_W,
    height: Math.ceil(totalH + 2),
    inner: `<g transform="translate(0 ${task.ascent.toFixed(2)})">${taskSvg}</g>` +
      `<g transform="translate(${speckX.toFixed(2)} ${speck.ascent.toFixed(2)})">${speckSvg}</g>` +
      `<g transform="translate(0 ${sloganY.toFixed(2)})">${sloganSvg}</g>`,
    sloganSize: slogan.size
  };
}

function writeSvg(file, body, w, h) {
  const svg =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="TaskSpeck — Maintenance Made Smarter">\n` +
    body + "\n</svg>\n";
  fs.writeFileSync(file, svg);
}

function buildNameOnly({ taskFill, speckFill }) {
  const { size, task, speck, nameHeight } = scaleName();
  const paint = (chunk, fill) => chunk.replace(/<path d="/g, `<path fill="${fill}" d="`);
  const taskSvg = paint(task.svg, taskFill);
  const speckSvg = paint(speck.svg, speckFill);
  const speckX = task.width;
  return {
    width: TARGET_W,
    height: Math.ceil(nameHeight + 2),
    inner: `<g transform="translate(0 ${task.ascent.toFixed(2)})">${taskSvg}</g>` +
      `<g transform="translate(${speckX.toFixed(2)} ${speck.ascent.toFixed(2)})">${speckSvg}</g>`
  };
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
console.log("colour", colour.width, colour.height, "slogan px", colour.sloganSize.toFixed(2));
console.log("reversed", reversed.width, reversed.height);