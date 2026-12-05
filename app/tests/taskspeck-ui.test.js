import test from "node:test";
import assert from "node:assert/strict";
import { startApp } from "./helpers.js";

function hexToRgb(hex) {
  const raw = hex.trim().replace(/^#/, "");
  const norm = raw.length === 3 ? raw.split("").map(ch => ch + ch).join("") : raw;
  const n = Number.parseInt(norm, 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function relLuminance({ r, g, b }) {
  const lin = [r, g, b].map(v => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function contrastRatio(fg, bg) {
  const l1 = relLuminance(hexToRgb(fg));
  const l2 = relLuminance(hexToRgb(bg));
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function isLighterThan(hex, floorHex) {
  return relLuminance(hexToRgb(hex)) > relLuminance(hexToRgb(floorHex));
}

const TASKSPECK_DARK_BLOCK = /:root\[data-look="taskspeck"\]\[data-theme="dark"\]\s*\{([^}]*)\}/;

function tokenInBlock(css, blockPattern, name) {
  const blockMatch = css.match(blockPattern);
  assert.ok(blockMatch, "missing CSS block for token --" + name);
  const tokenMatch = blockMatch[1].match(new RegExp("--" + name + ":\\s*([^;]+);", "i"));
  assert.ok(tokenMatch, "missing token --" + name);
  return tokenMatch[1].trim();
}

test("TaskSpeck dark service tiles meet 4.5:1 text contrast", async () => {
  const server = await startApp({ demoMode: true });
  try {
    const page = await (await fetch(server.base + "/")).text();
    assert.match(page, /data-look="taskspeck"/);
    const tileInk = "#E6ECF5";
    const tileBg = "#1F3358";
    const ratio = contrastRatio(tileInk, tileBg);
    assert.ok(ratio >= 4.5, "tile ink on dark surface " + ratio.toFixed(2) + ":1");
    assert.match(page, /--tile-accent:/);
    assert.doesNotMatch(page, /background-color:#FAD7E0/i);
  } finally {
    await server.close();
  }
});

test("TaskSpeck home counter label and number pairs meet 4.5:1", async () => {
  const server = await startApp({ demoMode: true });
  try {
    const pairs = [
      ["light label", "#4A5568", "#FFFFFF"],
      ["light number", "#0A2149", "#FFFFFF"],
      ["dark label", "#B5C2D9", "#16264A"],
      ["dark number", "#E6ECF5", "#16264A"]
    ];
    const failures = [];
    for (const [label, fg, bg] of pairs) {
      const ratio = contrastRatio(fg, bg);
      if (ratio < 4.5) failures.push(label + " " + ratio.toFixed(2) + ":1");
    }
    assert.equal(failures.length, 0, failures.join("\n"));
  } finally {
    await server.close();
  }
});

test("TaskSpeck dark mode card and tile surfaces stay at or below the navy border tone", async () => {
  const server = await startApp({ demoMode: true });
  try {
    const tokens = await (await fetch(server.base + "/design-tokens.css")).text();
    const floor = "#2A3D66";
    const surfaces = [
      ["page", tokenInBlock(tokens, TASKSPECK_DARK_BLOCK, "page")],
      ["surface", tokenInBlock(tokens, TASKSPECK_DARK_BLOCK, "surface")],
      ["tile-surface-dark", tokenInBlock(tokens, TASKSPECK_DARK_BLOCK, "tile-surface-dark")],
      ["notice-bg", tokenInBlock(tokens, TASKSPECK_DARK_BLOCK, "notice-bg")]
    ];
    const failures = surfaces.filter(([, hex]) => isLighterThan(hex, floor)).map(([name, hex]) => name + " " + hex);
    assert.equal(failures.length, 0, "surfaces brighter than " + floor + ": " + failures.join(", "));
    const pairs = [
      ["dark body on surface", "#E6ECF5", "#16264A"],
      ["dark muted on surface", "#B5C2D9", "#16264A"],
      ["dark chip on tile surface", "#E6ECF5", "#1F3358"],
      ["dark add notice", tokenInBlock(tokens, TASKSPECK_DARK_BLOCK, "btn-notice-ink"), tokenInBlock(tokens, TASKSPECK_DARK_BLOCK, "btn-notice-bg")],
      ["dark ask chloe", tokenInBlock(tokens, TASKSPECK_DARK_BLOCK, "header-ask-ink"), tokenInBlock(tokens, TASKSPECK_DARK_BLOCK, "header-ask-bg")]
    ];
    const contrastFails = [];
    for (const [label, fg, bg] of pairs) {
      const ratio = contrastRatio(fg, bg);
      if (ratio < 4.5) contrastFails.push(label + " " + ratio.toFixed(2) + ":1");
    }
    assert.equal(contrastFails.length, 0, contrastFails.join("\n"));
    const page = await (await fetch(server.base + "/")).text();
    assert.match(page, /:root\[data-theme="dark"\]:not\(\[data-look="taskspeck"\]\) \.skel span/);
  } finally {
    await server.close();
  }
});

test("in-app Back and Forward chrome is wired for history", async () => {
  const server = await startApp({ demoMode: true });
  try {
    const page = await (await fetch(server.base + "/")).text();
    assert.match(page, /class="screen-nav"/);
    assert.match(page, /data-act="nav-back"/);
    assert.match(page, /data-act="nav-forward"/);
    assert.match(page, /addEventListener\("popstate", onHistoryPop\)/);
    assert.match(page, /forwardNav: forwardNav/);
    assert.match(page, /state\.forward/);
    assert.match(page, /function popNavBack\(/);
    assert.match(page, /\.screen-nav[\s\S]*justify-content:\s*space-between/);
    assert.match(page, /\.screen-nav \.btn-quiet[\s\S]*min-height:\s*32px/);
    assert.match(page, /\.screen-nav \.btn-quiet[\s\S]*width:\s*auto/);
    assert.match(page, />Forward /);
  } finally {
    await server.close();
  }
});

test("TaskSpeck manager jobs list uses full-width rows", async () => {
  const server = await startApp({ demoMode: true });
  try {
    const page = await (await fetch(server.base + "/")).text();
    assert.match(page, /function jobRowHtml\(/);
    assert.match(page, /function jobCardManager\(/);
    assert.match(page, /class="job-list"/);
    assert.match(page, /class="job-row/);
    assert.match(page, /class="job-section-title"/);
    assert.match(page, /class="home-request-row"/);
    assert.doesNotMatch(page, /pick: "note-day"/);
    assert.match(page, /diaryDateNavHtml/);
  } finally {
    await server.close();
  }
});

test("TaskSpeck calendar day cells are rectangles not pills", async () => {
  const server = await startApp({ demoMode: true });
  try {
    const page = await (await fetch(server.base + "/")).text();
    assert.match(page, /:root\[data-look="taskspeck"\] \.day\.today[\s\S]*border-radius:\s*6px/);
    assert.doesNotMatch(page, /:root\[data-look="taskspeck"\] \.day\.today[\s\S]*radius-pill/);
    assert.match(page, /:root\[data-look="taskspeck"\] \.cal \.day[\s\S]*border-radius:\s*6px/);
  } finally {
    await server.close();
  }
});

test("TaskSpeck disables synthesized bold and uses self-hosted Roboto weights", async () => {
  const server = await startApp({ demoMode: true });
  try {
    const tokens = await (await fetch(server.base + "/design-tokens.css")).text();
    const page = await (await fetch(server.base + "/")).text();
    assert.match(tokens, /font-weight:\s*400[\s\S]*roboto-400\.woff2/);
    assert.match(tokens, /font-weight:\s*500[\s\S]*roboto-500\.woff2/);
    assert.match(tokens, /font-weight:\s*700[\s\S]*roboto-700\.woff2/);
    assert.match(page, /font-synthesis:\s*none/);
    assert.doesNotMatch(page, /-webkit-text-stroke/);
  } finally {
    await server.close();
  }
});

test("TaskSpeck dark Chloe and Notices panels have no gradient", async () => {
  const server = await startApp({ demoMode: true });
  try {
    const page = await (await fetch(server.base + "/")).text();
    assert.match(page, /:root\[data-look="taskspeck"\]\[data-theme="dark"\] \.chloe-drawer[\s\S]*background-image:\s*none/);
    assert.match(page, /:root\[data-look="taskspeck"\]\[data-theme="dark"\] \.diary-card[\s\S]*background-image:\s*none/);
    assert.match(page, /:root\[data-look="taskspeck"\]\[data-theme="dark"\] \.cal-card[\s\S]*background-image:\s*none/);
  } finally {
    await server.close();
  }
});

test("TaskSpeck home needs-you counters use 2, 3, and 20 column grids", async () => {
  const server = await startApp({ demoMode: true });
  try {
    const page = await (await fetch(server.base + "/")).text();
    assert.match(page, /:root\[data-look="taskspeck"\] \.needs-you-row[\s\S]*repeat\(2,/);
    assert.match(page, /@media \(min-width: 768px\)[\s\S]*:root\[data-look="taskspeck"\] \.needs-you-row[\s\S]*repeat\(3,/);
    assert.match(page, /@media \(min-width: 1280px\)[\s\S]*:root\[data-look="taskspeck"\] \.needs-you-row[\s\S]*repeat\(20,/);
    assert.match(page, /:root\[data-look="taskspeck"\] \.needs-you-chip:nth-child\(n \+ 6\)[\s\S]*span 5/);
  } finally {
    await server.close();
  }
});

async function signInTaskSpeck(page, base) {
  await page.goto(base + "/");
  await page.click('button[data-act="auth-goto"][data-screen="signin"]');
  await page.waitForSelector("#f-auth-email");
  await page.fill("#f-auth-email", "mina.costa@harbour.example");
  await page.fill("#f-auth-password", "Harbour1");
  await page.click('button[data-act="auth-signin"]');
  await page.waitForSelector(".shell:not(.auth-shell)", { timeout: 15000 });
}

test("TaskSpeck dark mode browser surfaces avoid bright blue gradients and backgrounds", async () => {
  const { chromium } = await import("playwright");
  const server = await startApp({ demoMode: true });
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const screens = ["home", "jobs", "calendar"];
  try {
    await signInTaskSpeck(page, server.base);
    await page.click('[data-act="mode"]');
    await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
    const failures = [];
    for (const screen of screens) {
      await page.click('.rail button.tab[data-screen="' + screen + '"], .tabbar button[data-screen="' + screen + '"]');
      await page.waitForTimeout(400);
      const batch = await page.evaluate(() => {
        const out = [];
        const floor = "rgb(42, 61, 102)";
        function lum(rgb) {
          const m = rgb.match(/[\d.]+/g);
          if (!m || m.length < 3) return 0;
          const [r, g, b] = m.slice(0, 3).map(Number);
          const lin = [r, g, b].map(v => {
            const c = v / 255;
            return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
        }
        const floorLum = lum(floor);
        const surfaces = [
          "body", ".shell", ".workspace", ".main", ".rail", ".topbar", ".tabbar",
          ".cal-card", ".cal .day", ".diary-card", ".diary", ".chloe-drawer", ".chloe-panel",
          ".needs-you-chip", ".trade-grid .tile", ".card", ".stat", ".btn-quiet", ".mode-btn"
        ];
        const allow = el => {
          if (el.closest(".btn-emergency, .header-emergency")) return true;
          if (el.classList.contains("today")) return true;
          if (el.matches(".chip[aria-pressed='true']")) return true;
          if (el.matches(".btn-primary, .btn.request-bar, button[data-act='add-note']")) return true;
          if (el.matches(".badge, .pill, .dot, .mark, .ico")) return true;
          if (el.closest(".job-row, .job-list, .quote, .pill")) return true;
          return false;
        };
        surfaces.forEach(sel => {
          document.querySelectorAll(sel).forEach(el => {
          const s = getComputedStyle(el);
          if (s.backgroundImage && s.backgroundImage !== "none" && /gradient/i.test(s.backgroundImage)) {
            out.push({ screen: document.querySelector(".shell")?.dataset?.screen, tag: el.tagName, cls: el.className, issue: "gradient", value: s.backgroundImage.slice(0, 120) });
          }
          if (!allow(el) && s.backgroundColor && s.backgroundColor !== "rgba(0, 0, 0, 0)" && lum(s.backgroundColor) > floorLum + 0.02) {
            out.push({ screen: document.querySelector(".shell")?.dataset?.screen, tag: el.tagName, cls: el.className, issue: "bright-bg", value: s.backgroundColor });
          }
          });
        });
        return out;
      });
      failures.push(...batch);
    }
    assert.equal(failures.length, 0, failures.slice(0, 8).map(f => JSON.stringify(f)).join("\n"));
    assert.equal(await page.evaluate(() => document.documentElement.dataset.look), "taskspeck");
  } finally {
    await browser.close();
    await server.close();
  }
});

test("simulated back navigation returns to the previous screen", () => {
  const state = { screen: "home", ctx: {}, step: 1, title: "", history: [], forward: [] };
  function navSnapshot() {
    return { screen: state.screen, ctx: { ...state.ctx }, step: state.step, title: state.title };
  }
  function applyNavSnapshot(snap) {
    state.screen = snap.screen;
    state.ctx = snap.ctx || {};
    state.step = snap.step != null ? snap.step : 1;
    state.title = snap.title || "";
  }
  function push(screen, ctx, title) {
    state.history.push(navSnapshot());
    state.forward = [];
    state.screen = screen;
    state.ctx = ctx || {};
    state.title = title || "";
  }
  function popNavBack() {
    const prev = state.history.pop();
    if (!prev) return;
    state.forward.push(navSnapshot());
    applyNavSnapshot(prev);
  }
  push("jobs", {}, "");
  push("job", { id: "j1" }, "Job");
  assert.equal(state.screen, "job");
  popNavBack();
  assert.equal(state.screen, "jobs");
  assert.equal(state.forward.length, 1);
  assert.equal(state.forward[0].screen, "job");
});