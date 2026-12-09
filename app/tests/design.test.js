import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { DEMO_OWNER, DEMO_MANAGER } from "../src/demo-seed.js";
import { cleanDesignTheme } from "../src/payments.js";
import { client, startApp } from "./helpers.js";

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

function tokenInBlock(css, blockPattern, name) {
  const blockMatch = css.match(blockPattern);
  assert.ok(blockMatch, "missing CSS block for token --" + name);
  const tokenMatch = blockMatch[1].match(new RegExp("--" + name + ":\\s*([^;]+);", "i"));
  assert.ok(tokenMatch, "missing token --" + name);
  return tokenMatch[1].trim();
}

const TASKSPECK_LIGHT_BLOCK = /:root\[data-look="taskspeck"\]\s*\{([^}]*)\}/;
const TASKSPECK_DARK_BLOCK = /:root\[data-theme="dark"\]:not\(\[data-look="grove"\]\):not\(\[data-look="harbour"\]\):not\(\[data-look="daylight"\]\):not\(\[data-look="warm"\]\):not\(\[data-look="modern"\]\)\s*\{([^}]*)\}/;

test("cleanDesignTheme defaults to TaskSpeck and still recognises legacy looks", () => {
  assert.equal(cleanDesignTheme(), "taskspeck");
  assert.equal(cleanDesignTheme("clear"), "taskspeck");
  assert.equal(cleanDesignTheme("taskspeck"), "taskspeck");
  assert.equal(cleanDesignTheme("grove"), "grove");
  assert.equal(cleanDesignTheme("harbour"), "harbour");
  assert.equal(cleanDesignTheme("daylight"), "daylight");
  assert.equal(cleanDesignTheme("warm"), "harbour");
  assert.equal(cleanDesignTheme("bogus", "grove"), "grove");
});

test("the owner can save one of four looks and everyone else sees it", async () => {
  const server = await startApp({ demoMode: true });
  const owner = client(server.base);
  const manager = client(server.base);
  try {
    const health = await fetch(server.base + "/api/health");
    assert.equal((await health.json()).designTheme, "taskspeck");
    assert.equal((await owner("POST", "/api/login", { email: DEMO_OWNER.email, password: DEMO_OWNER.password })).status, 200);
    assert.equal((await manager("POST", "/api/login", { email: DEMO_MANAGER.email, password: DEMO_MANAGER.password })).status, 200);
    assert.equal((await manager("PATCH", "/api/owner/settings", { designTheme: "harbour" })).status, 403);
    const saved = await owner("PATCH", "/api/owner/settings", { designTheme: "harbour" });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.designTheme, "harbour");
    const again = await fetch(server.base + "/api/health");
    assert.equal((await again.json()).designTheme, "harbour");
    const grove = await owner("PATCH", "/api/owner/settings", { designTheme: "grove" });
    assert.equal(grove.status, 200);
    assert.equal(grove.json.designTheme, "grove");
    const admin = await owner("PATCH", "/api/admin/settings", { designTheme: "daylight", confirm: true, reason: "Preview Daylight" });
    assert.equal(admin.status, 200);
    assert.equal(admin.json.designTheme, "daylight");
    const db = new DatabaseSync(server.config.databasePath, { readOnly: true });
    assert.ok(db.prepare("PRAGMA user_version").get().user_version >= 20);
    db.close();
  } finally {
    await server.close();
  }
});

test("the app serves the council map, self-hosted fonts, tokens, and the new layout", async () => {
  const server = await startApp({ demoMode: true });
  try {
    const map = await fetch(server.base + "/maps/melbourne-lgas.geojson");
    assert.equal(map.status, 200);
    const geo = await map.json();
    assert.equal(geo.type, "FeatureCollection");
    assert.ok(geo.features.some(feature => feature.properties.name === "Melbourne"));
    assert.match(geo.attribution, /CC BY 4.0/);
    const font = await fetch(server.base + "/fonts/roboto-400.woff2");
    assert.equal(font.status, 200);
    const tokens = await (await fetch(server.base + "/design-tokens.css")).text();
    assert.match(tokens, /--navy:\s*#0a2149/i);
    assert.match(tokens, /--bg-soft:\s*#edf1ee/i);
    assert.match(tokens, /--btn-primary-bg:\s*var\(--warn-yellow\)/i);
    assert.match(tokens, /--warn-yellow:\s*#ffc93c/i);
    assert.match(tokens, /--btn-confirm-bg:\s*#0a2149/i);
    assert.match(tokens, /--link:\s*var\(--navy\)/i);
    assert.match(tokens, /--brand-green:\s*#147350/i);
    assert.match(tokens, /--rail-active-bg:\s*#eef1ef/i);
    assert.match(tokens, /--accent-bar:\s*#147350/i);
    const page = await (await fetch(server.base + "/")).text();
    assert.doesNotMatch(page, /fonts\.googleapis\.com/);
    assert.match(page, /roboto-400\.woff2/);
    assert.match(page, /var\(--font-sans\)/);
    assert.match(tokens, /font-family:\s*"Roboto"/);
    assert.match(page, /design-tokens\.css/);
    assert.match(page, /data-look="taskspeck"/);
    assert.match(page, /TaskSpeck/);
    assert.match(page, /height: 360px/);
    assert.match(page, /height: 220px/);
    assert.doesNotMatch(page, /Try a look/);
    assert.match(page, /taskspeck-logo-full-colour\.svg/);
    assert.match(page, /\/favicon\.ico/);
    assert.match(page, /Grove/);
    assert.match(page, /Harbour/);
    assert.match(page, /Daylight/);
    assert.match(page, /Ask /);
    assert.match(page, /chloe-drawer/);
    assert.match(page, /Finish profile/);
    assert.doesNotMatch(page, /chloe-fab/);
    assert.match(page, /melbourne-lgas\.geojson/);
    assert.doesNotMatch(page, /header-sign-out/);
    const root = fs.readFileSync(new URL("../../index.html", import.meta.url), "utf8");
    assert.doesNotMatch(root, /fonts\.googleapis\.com/);
  } finally {
    await server.close();
  }
});

test("TaskSpeck header and chrome tokens meet 4.5:1 contrast in light and dark", async () => {
  const server = await startApp({ demoMode: true });
  try {
    const css = await (await fetch(server.base + "/design-tokens.css")).text();
    const pairs = [
      ["light ask chloe", tokenInBlock(css, TASKSPECK_LIGHT_BLOCK, "header-ask-ink"), tokenInBlock(css, TASKSPECK_LIGHT_BLOCK, "header-ask-bg")],
      ["light dark-mode button", tokenInBlock(css, TASKSPECK_LIGHT_BLOCK, "header-mode-ink"), "#ffffff"],
      ["light emergency", tokenInBlock(css, TASKSPECK_LIGHT_BLOCK, "header-emergency-ink"), tokenInBlock(css, TASKSPECK_LIGHT_BLOCK, "header-emergency-bg")],
      ["light active menu", tokenInBlock(css, TASKSPECK_LIGHT_BLOCK, "rail-active-ink"), tokenInBlock(css, TASKSPECK_LIGHT_BLOCK, "rail-active-bg")],
      ["light add notice", tokenInBlock(css, TASKSPECK_LIGHT_BLOCK, "btn-notice-ink"), tokenInBlock(css, TASKSPECK_LIGHT_BLOCK, "btn-notice-bg")],
      ["dark ask chloe", tokenInBlock(css, TASKSPECK_DARK_BLOCK, "header-ask-ink"), tokenInBlock(css, TASKSPECK_DARK_BLOCK, "header-ask-bg")],
      ["dark light-mode button", tokenInBlock(css, TASKSPECK_DARK_BLOCK, "header-mode-ink"), tokenInBlock(css, TASKSPECK_DARK_BLOCK, "page")],
      ["dark emergency", tokenInBlock(css, TASKSPECK_DARK_BLOCK, "header-emergency-ink"), tokenInBlock(css, TASKSPECK_DARK_BLOCK, "header-emergency-bg")],
      ["dark active menu", tokenInBlock(css, TASKSPECK_DARK_BLOCK, "rail-active-ink"), tokenInBlock(css, TASKSPECK_DARK_BLOCK, "rail-active-bg")],
      ["dark add notice", tokenInBlock(css, TASKSPECK_DARK_BLOCK, "btn-notice-ink"), tokenInBlock(css, TASKSPECK_DARK_BLOCK, "btn-notice-bg")]
    ];
    const failures = [];
    for (const [label, fg, bg] of pairs) {
      const ratio = contrastRatio(fg, bg);
      if (ratio < 4.5) failures.push(label + " " + ratio.toFixed(2) + ":1 (" + fg + " on " + bg + ")");
    }
    assert.equal(failures.length, 0, failures.join("\n"));
    const page = await (await fetch(server.base + "/")).text();
    assert.match(page, /help-tab/);
    assert.match(page, /data-act="open-help"/);
  } finally {
    await server.close();
  }
});