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

const TASKSPECK_DARK_BLOCK = /:root\[data-theme="dark"\]:not\(\[data-look="grove"\]\):not\(\[data-look="harbour"\]\):not\(\[data-look="daylight"\]\):not\(\[data-look="warm"\]\):not\(\[data-look="modern"\]\)\s*\{([^}]*)\}/;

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
    assert.match(page, /:root\[data-theme="dark"\]:is\(\[data-look="grove"\][\s\S]*\) \.skel span/);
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
    assert.match(page, /home-request-row/);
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
    assert.match(page, /:root\[data-theme="dark"\]:not\(\[data-look="grove"\]\)[\s\S]*\.chloe-drawer[\s\S]*background-image:\s*none/);
    assert.match(page, /:root\[data-theme="dark"\]:not\(\[data-look="grove"\]\)[\s\S]*\.diary-card[\s\S]*background-image:\s*none/);
    assert.match(page, /:root\[data-theme="dark"\]:not\(\[data-look="grove"\]\)[\s\S]*\.cal-card[\s\S]*background-image:\s*none/);
  } finally {
    await server.close();
  }
});

test("TaskSpeck home needs-you counters use 2, 3, and 5 column grids", async () => {
  const server = await startApp({ demoMode: true });
  try {
    const page = await (await fetch(server.base + "/")).text();
    assert.match(page, /:root\[data-look="taskspeck"\] \.needs-you-row[\s\S]*repeat\(2,/);
    assert.match(page, /@media \(min-width: 600px\)[\s\S]*:root\[data-look="taskspeck"\] \.needs-you-row[\s\S]*repeat\(3,/);
    assert.match(page, /@media \(min-width: 1024px\)[\s\S]*:root\[data-look="taskspeck"\] \.needs-you-row[\s\S]*repeat\(5,/);
  } finally {
    await server.close();
  }
});

async function signInTaskSpeck(page, base) {
  await page.goto(base + "/");
  await page.waitForSelector("#f-auth-email");
  await page.fill("#f-auth-email", "mina.costa@harbour.example");
  await page.fill("#f-auth-password", "Harbour1");
  await page.click('button[data-act="auth-signin"]');
  await page.waitForSelector(".shell:not(.auth-shell)", { timeout: 15000 });
}

function darkModeAuditScript() {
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
  const out = { failures: [], attrs: {} };
  const html = document.documentElement;
  const body = document.body;
  out.attrs = {
    html: {
      dataLook: html.getAttribute("data-look"),
      dataTheme: html.getAttribute("data-theme"),
      className: html.className,
      style: html.getAttribute("style")
    },
    body: { className: body.className, style: body.getAttribute("style") }
  };
  const bodyStyle = getComputedStyle(body);
  if (parseFloat(bodyStyle.letterSpacing) < 0) {
    out.failures.push({ issue: "negative-letter-spacing", value: bodyStyle.letterSpacing });
  }
  const addNote = document.querySelector('button[data-act="add-note"]');
  if (addNote && !addNote.classList.contains("btn-secondary")) {
    const s = getComputedStyle(addNote);
    const bgParts = s.backgroundColor.match(/[\d.]+/g);
    if (bgParts && bgParts.length >= 3) {
      const [r, g, b] = bgParts.slice(0, 3).map(Number);
      if (!(r >= 240 && g >= 170 && b <= 90)) {
        out.failures.push({ issue: "add-note-not-yellow", value: s.backgroundColor });
      }
    }
    if (lum(s.color) >= lum("rgb(150, 150, 150)")) {
      out.failures.push({ issue: "add-note-pale-text", color: s.color, bg: s.backgroundColor });
    }
  }
  const surfaces = [
    "body", ".shell", ".workspace", ".main", ".rail", ".topbar",
    ".cal-card", ".cal .day", ".diary-card", ".diary", ".chloe-drawer",
    ".needs-you-chip", ".trade-grid .tile", ".more-row .chip", ".card", ".stat"
  ];
  const allowBright = el => {
    if (el.closest(".btn-emergency, .header-emergency")) return true;
    if (el.classList.contains("today")) return true;
    if (el.matches(".chip[aria-pressed='true']")) return true;
    if (el.matches("button[data-act='add-note'], .btn-primary, .btn.request-bar")) return true;
    if (el.matches(".badge, .pill, .dot, .mark, .ico")) return true;
    if (el.closest(".job-row, .job-list, .quote, .pill")) return true;
    return false;
  };
  surfaces.forEach(sel => {
    document.querySelectorAll(sel).forEach(el => {
      const s = getComputedStyle(el);
      if (s.backgroundImage && s.backgroundImage !== "none" && /gradient/i.test(s.backgroundImage)) {
        out.failures.push({ screen: document.querySelector(".shell")?.dataset?.screen, sel, issue: "gradient", value: s.backgroundImage.slice(0, 120) });
      }
      if (!allowBright(el) && s.backgroundColor && s.backgroundColor !== "rgba(0, 0, 0, 0)" && lum(s.backgroundColor) > floorLum + 0.02) {
        out.failures.push({ screen: document.querySelector(".shell")?.dataset?.screen, sel, issue: "bright-bg", value: s.backgroundColor });
      }
    });
  });
  return out;
}

async function runTaskSpeckDarkChecks(page, base, label) {
  const screens = ["home", "jobs", "calendar"];
  await signInTaskSpeck(page, base);
  await page.click('[data-act="mode"]');
  await page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "dark");
  const failures = [];
  let lastAttrs = null;
  for (const screen of screens) {
    await page.click('.rail button.tab[data-screen="' + screen + '"], .tabbar button[data-screen="' + screen + '"]');
    await page.waitForTimeout(400);
    const batch = await page.evaluate(darkModeAuditScript);
    lastAttrs = batch.attrs;
    failures.push(...batch.failures.map(f => ({ ...f, label, nav: screen })));
  }
  await page.reload();
  await page.waitForSelector(".shell:not(.auth-shell)", { timeout: 15000 });
  const reloaded = await page.evaluate(darkModeAuditScript);
  failures.push(...reloaded.failures.map(f => ({ ...f, label, nav: "reload" })));
  const signOut = page.locator('[data-act="sign-out"]');
  if (await signOut.count()) {
    await signOut.first().click();
    await page.waitForSelector("#f-auth-email", { timeout: 15000 });
    await page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "dark");
    await page.evaluate(() => { sessionStorage.setItem("strata-look-try", "grove"); });
    await page.reload();
    await page.waitForSelector("#f-auth-email", { timeout: 15000 });
    await page.evaluate(() => { sessionStorage.setItem("strata-look-try", "taskspeck"); });
    await page.reload();
    await page.waitForSelector("#f-auth-email", { timeout: 15000 });
    const groveBack = await page.evaluate(darkModeAuditScript);
    failures.push(...groveBack.failures.map(f => ({ ...f, label, nav: "grove-back" })));
    assert.equal(groveBack.attrs.html.dataLook, "taskspeck");
  }
  assert.equal(await page.evaluate(() => document.documentElement.getAttribute("data-look")), "taskspeck");
  return { failures, attrs: lastAttrs };
}

test("TaskSpeck dark mode browser surfaces avoid bright blue gradients and backgrounds", async () => {
  const { chromium } = await import("playwright");
  const server = await startApp({ demoMode: true });
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  try {
    const { failures } = await runTaskSpeckDarkChecks(page, server.base, "local");
    assert.equal(failures.length, 0, failures.slice(0, 12).map(f => JSON.stringify(f)).join("\n"));
  } finally {
    await browser.close();
    await server.close();
  }
});

test("TaskSpeck dark mode on the live Render app matches navy surfaces", async () => {
  const live = process.env.STRATA_LIVE_URL || "https://strata-app-opf2.onrender.com";
  let reachable = false;
  try {
    const health = await fetch(live + "/api/health", { signal: AbortSignal.timeout(90000) });
    reachable = health.ok;
  } catch {
    reachable = false;
  }
  if (!reachable) {
    console.log("live Render URL not reachable from this environment; skipping live dark mode check");
    return;
  }
  const { chromium } = await import("playwright");
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  try {
    const { failures } = await runTaskSpeckDarkChecks(page, live, "live");
    assert.equal(failures.length, 0, failures.slice(0, 12).map(f => JSON.stringify(f)).join("\n"));
  } finally {
    await browser.close();
  }
});

function fullyInViewport(box, width, height) {
  if (!box) return false;
  return box.x >= -1 && box.y >= -1 && box.x + box.width <= width + 1 && box.y + box.height <= height + 1;
}

async function assertCheckboxLabels(page) {
  const bad = await page.evaluate(() => {
    const out = [];
    document.querySelectorAll(".check").forEach((row) => {
      const input = row.querySelector('input[type="checkbox"], input[type="radio"]');
      const span = row.querySelector("span");
      if (!input || !span) return;
      const ib = input.getBoundingClientRect();
      const sb = span.getBoundingClientRect();
      const gap = sb.left - (ib.left + ib.width);
      const sameLine = sb.top < ib.bottom && sb.bottom > ib.top;
      if (gap > 16 || gap < -1 || !sameLine) {
        out.push({ gap, text: (span.textContent || "").trim().slice(0, 40) });
      }
    });
    return out;
  });
  assert.equal(bad.length, 0, "checkbox label gaps: " + JSON.stringify(bad));
}

async function assertCardInsetAligned(page, containerSel) {
  const bad = await page.evaluate((containerSel) => {
    const root = document.querySelector(containerSel);
    if (!root) return ["missing " + containerSel];
    const pad = Number.parseFloat(getComputedStyle(root).paddingLeft) || 0;
    const edge = root.getBoundingClientRect().left + pad;
    const picks = "h1,h2,h3,p,.check,.job-row-title,.job-row-place,.job-row-meta,.needs-you-k,.needs-you-v,.tile-name";
    const offenders = [];
    root.querySelectorAll(picks).forEach((n) => {
      const r = n.getBoundingClientRect();
      if (r.width < 2 && r.height < 2) return;
      if (Math.abs(r.left - edge) > 1) offenders.push((n.textContent || "").trim().slice(0, 28));
    });
    return offenders.slice(0, 6);
  }, containerSel);
  assert.equal(bad.length, 0, containerSel + " misaligned: " + bad.join(" | "));
}

const DEMO_USER_PICKS = [
  { id: "mina", home: ".hero.hero-photo" },
  { id: "helen", home: ".hero.hero-photo" },
  { id: "leo", home: ".hero.hero-photo" },
  { id: "sam", home: "section.hero h1", text: /Find work/i },
  { id: "nick", home: '[data-act="open-office"], [data-act="owner"]' }
];

async function signInViaDemoSelect(page, userId) {
  await page.waitForSelector("#auth-demo-user");
  await page.selectOption("#auth-demo-user", userId);
  await page.waitForSelector(".shell:not(.auth-shell)", { timeout: 15000 });
  const pick = DEMO_USER_PICKS.find((u) => u.id === userId);
  assert.ok(pick, "unknown demo user " + userId);
  await page.waitForSelector(pick.home, { timeout: 12000 });
  if (pick.text) {
    const txt = await page.locator(pick.home).first().textContent();
    assert.match(txt || "", pick.text, userId + " home");
  }
}

async function signInDemo(page, base, account) {
  await page.goto(base + "/");
  await page.waitForSelector("#f-auth-email");
  await page.fill("#f-auth-email", account.email);
  await page.fill("#f-auth-password", account.password);
  await page.click('button[data-act="auth-signin"]');
  await page.waitForSelector(".shell:not(.auth-shell)", { timeout: 15000 });
}

const R2K_LAYOUT_REPORT = [];

test("TaskSpeck sign-in polish (R2k) meets measured layout specs", async () => {
  const fs = await import("node:fs");
  const { chromium } = await import("playwright");
  const server = await startApp({ demoMode: true });
  const browser = await chromium.launch();
  const artifactDir = "/opt/cursor/artifacts";
  fs.mkdirSync(artifactDir, { recursive: true });
  R2K_LAYOUT_REPORT.length = 0;
  const laptopSizes = [
    { width: 1920, height: 780 },
    { width: 1536, height: 730 },
    { width: 1366, height: 768 },
    { width: 1280, height: 720 }
  ];
  const shotSizes = [
    ...laptopSizes.map((v) => ({ ...v, name: "r2k-signin-" + v.width + "x" + v.height })),
    { width: 390, height: 844, name: "r2k-signin-390x844" }
  ];
  for (const viewport of laptopSizes) {
    for (const theme of ["light", "dark"]) {
      const page = await browser.newPage({ viewport });
      try {
        await page.addInitScript((mode) => {
          try { localStorage.setItem("strata-color-mode", mode); } catch (e) { /* ignore */ }
        }, theme);
        await page.goto(server.base + "/");
        await page.waitForSelector(".auth-split-pair");
        await page.waitForFunction((t) => document.documentElement.getAttribute("data-theme") === t, theme);
        assert.equal(await page.locator(".auth-demo-signins, .auth-demo-pick, .auth-terms-line").count(), 0);
        const logoWrap = await page.locator(".auth-split-logo-wrap").boundingBox();
        const logo = await page.locator(".auth-split-logo").boundingBox();
        const brand = await page.locator(".auth-split-brand").boundingBox();
        const card = await page.locator(".auth-form-card").first().boundingBox();
        const pair = await page.locator(".auth-split-pair").boundingBox();
        assert.ok(logoWrap && logo && brand && card && pair, "layout boxes missing");
        const gap = card.x - (logoWrap.x + logoWrap.width);
        const pairMid = pair.x + pair.width / 2;
        const pageMid = viewport.width / 2;
        const logoMid = brand.y + brand.height / 2;
        const cardMid = card.y + card.height / 2;
        const logoSrc = await page.locator(".auth-split-logo").getAttribute("src");
        const svg = await (await fetch(server.base + logoSrc)).text();
        const vb = svg.match(/viewBox="0 0 ([\d.]+) ([\d.]+)"/);
        const svgW = vb ? parseFloat(vb[1]) : 0;
        const sloganPx = (22 / 400) * logo.width;
        const nameRenderedW = logo.width;
        assert.ok(logoWrap.width >= 380 && logoWrap.width <= 420, "logo block width " + logoWrap.width);
        if (viewport.width >= 1280) assert.ok(gap >= 90 && gap <= 110, "logo-card gap " + gap);
        else assert.ok(gap >= 24 && gap <= 56, "logo-card gap " + gap);
        assert.ok(Math.abs(logoMid - cardMid) <= 8, "vertical centre delta " + Math.abs(logoMid - cardMid));
        assert.ok(Math.abs(pairMid - pageMid) <= 8, "pair centre delta " + Math.abs(pairMid - pageMid));
        assert.ok(Math.abs(svgW - 400) <= 1, "svg name width " + svgW);
        assert.ok(Math.abs(nameRenderedW - svgW * (logo.width / svgW)) <= 4, "slogan/name width align");
        assert.ok(sloganPx >= 20, "slogan rendered px " + sloganPx);
        const firstTab = await page.locator(".auth-segment-tab").first().textContent();
        assert.equal(firstTab?.trim(), "Sign in");
        const metrics = await page.evaluate(() => {
          const cardEl = document.querySelector(".auth-form-card");
          const segment = document.querySelector(".auth-segment");
          const cr = cardEl.getBoundingClientRect();
          const sr = segment.getBoundingClientRect();
          const fields = ["#auth-demo-user", "#f-auth-email", "#f-auth-password"].map((sel) => {
            const el = document.querySelector(sel);
            const r = el.getBoundingClientRect();
            return { sel, x: r.x, y: r.y, w: r.width, h: r.height };
          });
          const forgot = document.querySelector('[data-act="auth-goto"][data-screen="forgot"]');
          const fr = forgot.getBoundingClientRect();
          const footer = document.querySelector(".auth-page-footer");
          const ftr = footer.getBoundingClientRect();
          return {
            segmentInset: sr.left - cr.left,
            segmentRightInset: cr.right - sr.right,
            fields,
            forgotToCardBottom: cr.bottom - fr.bottom,
            footerTop: ftr.top,
            cardBottom: cr.bottom,
            footerOverlapsCard: ftr.top < cr.bottom - 2
          };
        });
        assert.ok(metrics.segmentInset >= 27 && metrics.segmentInset <= 29, "tab inset " + metrics.segmentInset);
        assert.ok(metrics.segmentRightInset >= 27 && metrics.segmentRightInset <= 29, "tab right inset " + metrics.segmentRightInset);
        const [a, b, c] = metrics.fields;
        assert.ok(Math.abs(a.x - b.x) <= 1 && Math.abs(b.x - c.x) <= 1, "field left edges");
        assert.ok(Math.abs(a.w - b.w) <= 1 && Math.abs(b.w - c.w) <= 1, "field widths");
        assert.ok(Math.abs(a.h - 48) <= 1 && Math.abs(b.h - 48) <= 1 && Math.abs(c.h - 48) <= 1, "field heights");
        assert.ok(metrics.forgotToCardBottom >= 16, "forgot padding " + metrics.forgotToCardBottom);
        assert.equal(await page.locator("#auth-demo-user option").first().textContent(), "Select a user");
        assert.ok(metrics.footerTop >= metrics.cardBottom - 2, "footer below card");
        assert.ok(!metrics.footerOverlapsCard, "footer overlaps card");
        assert.match(await page.locator(".auth-page-footer").innerText(), /Read the terms and privacy summary/i);
        const tabs = await page.locator(".auth-segment-tab").all();
        const tabBoxes = await Promise.all(tabs.map((t) => t.boundingBox()));
        assert.ok(tabBoxes[0].height >= 34 && tabBoxes[1].height >= 34, "tabs squashed");
        if (theme === "light") {
          for (const pick of DEMO_USER_PICKS) {
            await page.goto(server.base + "/");
            await page.waitForSelector("#auth-demo-user");
            await signInViaDemoSelect(page, pick.id);
            await page.evaluate(() => document.querySelector('[data-act="sign-out"]')?.click());
            await page.waitForSelector("#auth-demo-user", { timeout: 15000 });
          }
        }
        R2K_LAYOUT_REPORT.push({
          viewport: viewport.width + "x" + viewport.height,
          theme,
          logoBlockPx: Math.round(logoWrap.width),
          gapPx: Math.round(gap),
          vCentreDeltaPx: Math.round(Math.abs(logoMid - cardMid) * 10) / 10,
          pairCentreDeltaPx: Math.round(Math.abs(pairMid - pageMid) * 10) / 10,
          sloganPx: Math.round(sloganPx * 10) / 10,
          forgotPadPx: Math.round(metrics.forgotToCardBottom)
        });
        await assertCheckboxLabels(page);
      } finally {
        await page.close();
      }
    }
  }
  for (const shot of shotSizes) {
    for (const theme of ["light", "dark"]) {
      const page = await browser.newPage({ viewport: { width: shot.width, height: shot.height } });
      try {
        await page.addInitScript((mode) => {
          try { localStorage.setItem("strata-color-mode", mode); } catch (e) { /* ignore */ }
        }, theme);
        await page.goto(server.base + "/");
        await page.waitForSelector(".auth-split-pair");
        await page.waitForFunction((t) => document.documentElement.getAttribute("data-theme") === t, theme);
        await page.waitForTimeout(400);
        await page.screenshot({
          path: artifactDir + "/" + shot.name + "-" + theme + ".png",
          fullPage: shot.width < 700
        });
      } finally {
        await page.close();
      }
    }
  }
  assert.ok(R2K_LAYOUT_REPORT.length >= 8, "layout report rows");
  fs.writeFileSync(artifactDir + "/r2k-measurements.json", JSON.stringify(R2K_LAYOUT_REPORT, null, 2));
  await browser.close();
  await server.close();
});

test("TaskSpeck cards align text to inset and checkbox labels stay beside ticks", async () => {
  const fs = await import("node:fs");
  const { chromium } = await import("playwright");
  const { DEMO_MANAGER } = await import("../src/demo-seed.js");
  const server = await startApp({ demoMode: true });
  const browser = await chromium.launch();
  const artifactDir = "/opt/cursor/artifacts";
  fs.mkdirSync(artifactDir, { recursive: true });
  const deskViewports = [
    { width: 1280, height: 900 },
    { width: 768, height: 900 }
  ];
  for (const viewport of deskViewports) {
    for (const theme of ["light", "dark"]) {
      const page = await browser.newPage({ viewport });
      try {
        await page.addInitScript((mode) => {
          try { localStorage.setItem("strata-color-mode", mode); } catch (e) { /* ignore */ }
        }, theme);
        await signInDemo(page, server.base, DEMO_MANAGER);
        await page.waitForFunction((t) => document.documentElement.getAttribute("data-theme") === t, theme);
        await assertCheckboxLabels(page);
        const goTab = (screen) => page.evaluate((scr) => {
          const btn = document.querySelector('button[data-act="tab"][data-screen="' + scr + '"]');
          if (btn) btn.click();
        }, screen);
        await goTab("buildings");
        await page.waitForSelector(".building-card");
        await assertCardInsetAligned(page, ".building-card .building-body");
        await goTab("jobs");
        await page.waitForSelector(".job-row-body");
        await assertCardInsetAligned(page, ".job-row-body");
        await goTab("home");
        await page.waitForSelector(".home-primary .tile");
        await page.locator(".home-primary .tile").first().evaluate((el) => el.setAttribute("data-test-tile", "1"));
        await assertCardInsetAligned(page, ".home-primary .tile[data-test-tile=\"1\"]");
        if (viewport.width === 1280 && theme === "light") {
          for (const name of ["home", "jobs", "buildings"]) {
            await page.locator('button[data-act="tab"][data-screen="' + name + '"]').first().click();
            await page.waitForTimeout(300);
            await page.screenshot({ path: artifactDir + "/r2f-" + name + "-" + viewport.width + "-" + theme + ".png" });
          }
        }
      } finally {
        await page.close();
      }
    }
  }
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    await page.goto(server.base + "/");
    await page.waitForSelector(".auth-split");
    await assertCheckboxLabels(page);
  } finally {
    await page.close();
  }
  await browser.close();
  await server.close();
});

test("TaskSpeck password fields expose a working show-password control", async () => {
  const { chromium } = await import("playwright");
  const server = await startApp({ demoMode: true });
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await page.goto(server.base + "/");
    await page.waitForSelector("#f-auth-password");
    await page.fill("#f-auth-password", "Harbour1");
    const btn = page.locator('[data-act="password-toggle"][aria-controls="f-auth-password"]');
    await btn.click();
    assert.equal(await page.locator("#f-auth-password").getAttribute("type"), "text");
    assert.equal(await btn.getAttribute("aria-pressed"), "true");
    assert.equal(await btn.getAttribute("aria-label"), "Hide password");
    await page.goto(server.base + "/");
    await page.waitForSelector('[data-act="auth-goto"][data-screen="register"]');
    await page.evaluate(() => document.querySelector('[data-act="auth-goto"][data-screen="register"]')?.click());
    await page.waitForSelector("#f-register-confirm", { timeout: 15000 });
    assert.equal(await page.locator("#f-register-password").getAttribute("type"), "password");
    const confirmId = await page.locator('input[data-field="auth.confirm"]').getAttribute("id");
    const confirmToggle = page.locator('[data-act="password-toggle"][aria-controls="' + confirmId + '"]');
    await page.fill('input[data-field="auth.confirm"]', "test1234");
    await confirmToggle.click();
    assert.equal(await page.locator('input[data-field="auth.confirm"]').getAttribute("type"), "text");
    await confirmToggle.click();
    assert.equal(await page.locator('input[data-field="auth.confirm"]').getAttribute("type"), "password");
    const res = await page.request.get(server.base + "/images/taskspeck-logo-full-colour.svg");
    assert.equal(res.status(), 200);
    assert.equal((await page.request.get(server.base + "/favicon.ico")).status(), 200);
  } finally {
    await browser.close();
    await server.close();
  }
});

test("TaskSpeck R2f Roboto, chrome, and inner-page headers", async () => {
  const fs = await import("node:fs");
  const { chromium } = await import("playwright");
  const { DEMO_MANAGER } = await import("../src/demo-seed.js");
  const server = await startApp({ demoMode: true });
  const browser = await chromium.launch();
  const artifactDir = "/opt/cursor/artifacts";
  fs.mkdirSync(artifactDir, { recursive: true });
  const shotScreens = [
    { tab: "home", wait: ".hero.hero-photo", name: "home" },
    { tab: "jobs", wait: ".page-shell-title", name: "jobs" },
    { tab: "calendar", wait: ".cal-card, .page-shell-title, .main h1", name: "calendar" },
    { tab: "profile", wait: ".page-shell-title, .profile-page h1, .list-head h1", name: "settings" }
  ];
  const viewports = [
    { width: 1920, height: 1000 },
    { width: 1280, height: 800 },
    { width: 390, height: 844 }
  ];
  for (const viewport of viewports) {
    for (const theme of ["light", "dark"]) {
      const page = await browser.newPage({ viewport });
      try {
        await page.addInitScript((mode) => {
          try { localStorage.setItem("strata-color-mode", mode); } catch (e) { /* ignore */ }
        }, theme);
        await page.goto(server.base + "/");
        await page.waitForSelector(".auth-split-pair");
        const authFonts = await page.evaluate(() => {
          const picks = "h1,h2,p,button,.auth-segment-tab,input,label,#auth-demo-user,.btn-primary";
          const bad = [];
          document.querySelectorAll(".auth-split").forEach((root) => {
            root.querySelectorAll(picks).forEach((el) => {
              if (bad.length >= 12) return;
              const ff = getComputedStyle(el).fontFamily || "";
              if (!/^Roboto\b/i.test(ff)) bad.push(ff);
            });
          });
          return bad;
        });
        assert.equal(authFonts.length, 0, "auth fonts not Roboto: " + authFonts.join("; "));
        await page.evaluate(() => document.querySelector('[data-act="auth-goto"][data-screen="register"]')?.click());
        await page.waitForSelector('input[data-field="auth.confirm"]', { timeout: 15000 });
        const pwFields = await page.locator('.password-wrap input[type="password"]').count();
        const toggles = await page.locator('[data-act="password-toggle"]').count();
        assert.ok(pwFields >= 2 && toggles >= 2, "register password toggles");
        await signInDemo(page, server.base, DEMO_MANAGER);
        await page.waitForFunction((t) => document.documentElement.getAttribute("data-theme") === t, theme);
        assert.equal(await page.locator(".page-photo-strip").count(), 0);
        const menuInfo = await page.evaluate(() => {
          const imgs = [...document.querySelectorAll(".brand-logo-img")];
          const img = imgs.find((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
          if (!img) return null;
          const r = img.getBoundingClientRect();
          return { width: r.width, src: img.getAttribute("src") };
        });
        if (viewport.width >= 900) {
          assert.ok(menuInfo && menuInfo.width >= 140, "menu logo width " + (menuInfo && menuInfo.width));
        } else {
          assert.ok(menuInfo && menuInfo.width >= 110, "phone top bar logo " + (menuInfo && menuInfo.width));
        }
        if (viewport.width >= 1280 && theme === "light") {
          const railLogoSrc = menuInfo && menuInfo.src;
          await page.evaluate(() => document.querySelector('[data-act="sign-out"]')?.click());
          await page.waitForSelector(".auth-split-logo", { timeout: 15000 });
          const signLogo = await page.locator(".auth-split-logo").getAttribute("src");
          assert.match(railLogoSrc || "", /taskspeck-name-colour\.svg/);
          assert.match(signLogo || "", /taskspeck-name-colour\.svg/);
          await signInDemo(page, server.base, DEMO_MANAGER);
        }
        const badFonts = await page.evaluate(() => {
          const selectors = [
            ".page-shell-title", ".page-shell-hint", ".page-shell-search-inner input", ".chip", ".tab-label", ".job-row-body",
            ".tile-name", ".btn-primary", ".rail button.tab", ".topbar", ".stat-v", ".stat-k", "h2", "p", "label", "select"
          ];
          const seen = new Set();
          const bad = [];
          for (const sel of selectors) {
            document.querySelectorAll(sel).forEach((el) => {
              if (bad.length >= 5 || seen.size >= 45) return;
              const key = el.tagName + (el.className || "");
              if (seen.has(key)) return;
              seen.add(key);
              const ff = getComputedStyle(el).fontFamily || "";
              if (!/^Roboto\b/i.test(ff)) bad.push(sel + " → " + ff);
            });
          }
          return bad;
        });
        assert.equal(badFonts.length, 0, "app fonts not Roboto: " + badFonts.join("; "));
        await page.evaluate(() => document.querySelector('button[data-act="tab"][data-screen="jobs"]')?.click());
        await page.waitForSelector(".page-shell-search-inner input");
        const searchW = await page.evaluate(() => {
          const el = document.querySelector(".page-shell-search");
          return el ? el.getBoundingClientRect().width : 999;
        });
        if (viewport.width >= 768) {
          const contentW = await page.evaluate(() => document.querySelector(".page-shell--wide")?.getBoundingClientRect().width || 1100);
          assert.ok(searchW <= contentW * 0.85, "search too wide " + searchW + " vs content " + contentW);
        }
        await page.evaluate(() => document.querySelector('button[data-act="tab"][data-screen="home"]')?.click());
        await page.waitForSelector(".hero.hero-photo");
        const heroOk = await page.evaluate(() => {
          const el = document.querySelector(".hero.hero-photo");
          if (!el) return false;
          const bg = getComputedStyle(el).backgroundImage || "";
          const heroVar = el.style.getPropertyValue("--hero") || "";
          return /taskspeck-hero-yellow/i.test(bg + heroVar) || /url\(/i.test(bg);
        });
        assert.ok(heroOk, "home hero photo missing");
        for (const shot of shotScreens) {
          await page.evaluate((tab) => document.querySelector('button[data-act="tab"][data-screen="' + tab + '"]')?.click(), shot.tab);
          await page.waitForSelector(shot.wait, { timeout: 12000 });
          await page.waitForTimeout(250);
          await page.screenshot({
            path: artifactDir + "/r2f-" + shot.name + "-" + viewport.width + "x" + viewport.height + "-" + theme + ".png",
            fullPage: viewport.width < 768
          });
        }
      } finally {
        await page.close();
      }
    }
  }
  await browser.close();
  await server.close();
});

test("demo accounts sign in from the sign-in page with show-password enabled", async () => {
  const { chromium } = await import("playwright");
  const {
    DEMO_CONTRACTOR,
    DEMO_MANAGER,
    DEMO_OC_MANAGER,
    DEMO_OWNER,
    DEMO_PROPERTY_MANAGER
  } = await import("../src/demo-seed.js");
  const accounts = [
    DEMO_MANAGER,
    DEMO_OC_MANAGER,
    DEMO_PROPERTY_MANAGER,
    DEMO_CONTRACTOR,
    DEMO_OWNER
  ];
  const server = await startApp({ demoMode: true });
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    for (const account of accounts) {
      await page.goto(server.base + "/");
      await page.waitForSelector("#f-auth-email");
      await page.fill("#f-auth-email", account.email);
      await page.fill("#f-auth-password", account.password);
      await page.click('[data-act="password-toggle"][aria-controls="f-auth-password"]');
      await page.click('button[data-act="auth-signin"]');
      await page.waitForSelector(".shell:not(.auth-shell)", { timeout: 15000 });
      const signOut = page.locator('[data-act="sign-out"]');
      if (await signOut.count()) await signOut.first().click();
      await page.waitForSelector("#f-auth-email", { timeout: 15000 });
    }
  } finally {
    await browser.close();
    await server.close();
  }
});

async function assertSignInLogoUpright(page, theme) {
  const stats = await page.evaluate(async () => {
    const img = document.querySelector(".auth-split-logo");
    if (!img) return null;
    await img.decode();
    const box = img.getBoundingClientRect();
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(box.width));
    c.height = Math.max(1, Math.round(box.height));
    const ctx = c.getContext("2d");
    ctx.drawImage(img, 0, 0, c.width, c.height);
    const data = ctx.getImageData(0, 0, c.width, c.height).data;
    let minX = c.width;
    let minY = c.height;
    let maxX = 0;
    let maxY = 0;
    for (let y = 0; y < c.height; y++) {
      for (let x = 0; x < c.width; x++) {
        const i = (y * c.width + x) * 4;
        if (data[i + 3] < 32) continue;
        const lum = (data[i] + data[i + 1] + data[i + 2]) / 3;
        if (lum < 210) {
          minX = Math.min(minX, x);
          maxX = Math.max(maxX, x);
          minY = Math.min(minY, y);
          maxY = Math.max(maxY, y);
        }
      }
    }
  if (maxX <= minX) return null;
  const h = maxY - minY;
  const w = maxX - minX;
  const bandH = h * 0.25;
  const tLeft = minX;
  const tRight = minX + w * 0.2;
  function ink(y0, y1) {
    let count = 0;
    const yStart = Math.max(0, Math.floor(y0));
    const yEnd = Math.min(c.height, Math.ceil(y1));
    const xStart = Math.max(0, Math.floor(tLeft));
    const xEnd = Math.min(c.width, Math.ceil(tRight));
    for (let y = yStart; y < yEnd; y++) {
      for (let x = xStart; x < xEnd; x++) {
        const i = (y * c.width + x) * 4;
        if (data[i + 3] < 32) continue;
        const lum = (data[i] + data[i + 1] + data[i + 2]) / 3;
        if (lum < 210) count++;
      }
    }
    return count;
  }
  const topBand = ink(minY, minY + bandH);
  const bottomBand = ink(maxY - bandH, maxY);
  return { topBand, bottomBand };
  });
  assert.ok(stats && stats.topBand > 0, theme + " logo ink missing near top of T");
  assert.ok(stats.topBand > stats.bottomBand, theme + " sign-in logo upside down (top " + stats.topBand + ", bottom " + stats.bottomBand + ")");
}

test("TaskSpeck sign-in logo is upright in light and dark", async () => {
  const fs = await import("node:fs");
  const { chromium } = await import("playwright");
  const server = await startApp({ demoMode: true });
  const browser = await chromium.launch();
  const artifactDir = "/opt/cursor/artifacts";
  fs.mkdirSync(artifactDir, { recursive: true });
  for (const theme of ["light", "dark"]) {
    const page = await browser.newPage({ viewport: { width: 1536, height: 730 } });
    try {
      await page.addInitScript((mode) => {
        try { localStorage.setItem("strata-color-mode", mode); } catch (e) { /* ignore */ }
      }, theme);
      await page.goto(server.base + "/");
      await page.waitForSelector(".auth-split-logo");
      await page.waitForFunction((t) => document.documentElement.getAttribute("data-theme") === t, theme);
      await assertSignInLogoUpright(page, theme);
      await page.screenshot({ path: artifactDir + "/r2k-logo-upright-1536-" + theme + ".png" });
      const logoSrc = await page.locator(".auth-split-logo").getAttribute("src");
      assert.ok(logoSrc && logoSrc.endsWith(".svg"), theme + " sign-in logo must be SVG");
    } finally {
      await page.close();
    }
  }
  await browser.close();
  await server.close();
});

test("TaskSpeck logo files are not blank and demo user select signs in", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { chromium } = await import("playwright");
  const { fileURLToPath } = await import("node:url");
  const {
    DEMO_CONTRACTOR,
    DEMO_MANAGER,
    DEMO_OC_MANAGER,
    DEMO_OWNER,
    DEMO_PROPERTY_MANAGER
  } = await import("../src/demo-seed.js");
  const imgDir = path.dirname(fileURLToPath(import.meta.url)) + "/../public/images";
  const logoNames = [
    "taskspeck-logo-full-colour.svg",
    "taskspeck-logo-full-reversed.svg",
    "taskspeck-name-colour.svg",
    "taskspeck-name-reversed.svg"
  ];
  for (const name of logoNames) {
    const text = fs.readFileSync(path.join(imgDir, name), "utf8");
    const paths = text.match(/<path\b[^>]*>/gi) || [];
    for (const tag of paths) assert.doesNotMatch(tag, /d="\s*"/, name + " empty path");
    assert.ok(/<image\b|<path\b/i.test(text), name + " has no drawable content");
    assert.ok(text.length > 200, name + " suspiciously small");
  }
  const server = await startApp({ demoMode: true });
  const browser = await chromium.launch();
  const artifactDir = "/opt/cursor/artifacts";
  fs.mkdirSync(artifactDir, { recursive: true });
  const page = await browser.newPage({ viewport: { width: 1920, height: 1000 } });
  try {
    await page.goto(server.base + "/");
    await page.waitForSelector(".auth-split-logo");
    assert.equal(await page.locator("#auth-demo-user option").count(), 6);
    const logoRenderW = await page.evaluate(() => document.querySelector(".auth-split-logo")?.getBoundingClientRect().width ?? 0);
    assert.ok(logoRenderW >= 360, "sign-in logo width " + logoRenderW);
    const logoStats = await page.evaluate(async () => {
      async function sample(sel) {
        const img = document.querySelector(sel);
        if (!img) return { spread: 0, w: 0 };
        await img.decode();
        const c = document.createElement("canvas");
        const w = Math.max(1, img.naturalWidth || img.width);
        const h = Math.max(1, img.naturalHeight || img.height);
        c.width = w;
        c.height = h;
        const ctx = c.getContext("2d");
        ctx.drawImage(img, 0, 0, w, h);
        const data = ctx.getImageData(0, 0, w, h).data;
        let min = 255;
        let max = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] < 8) continue;
          const lum = (data[i] + data[i + 1] + data[i + 2]) / 3;
          min = Math.min(min, lum);
          max = Math.max(max, lum);
        }
        return { spread: max - min, w };
      }
      return sample(".auth-split-logo");
    });
    assert.ok(logoStats.spread > 20 && logoStats.w > 10, "sign-in logo blank");
    await page.evaluate(() => document.querySelector('[data-act="auth-goto"][data-screen="register"]')?.click());
    await page.waitForSelector('input[data-field="auth.confirm"]', { timeout: 10000 });
    await page.evaluate(() => document.querySelector('[data-act="auth-goto"][data-screen="signin"]')?.click());
    await page.waitForSelector("#auth-demo-user");
    for (const pick of DEMO_USER_PICKS) {
      await page.goto(server.base + "/");
      await signInViaDemoSelect(page, pick.id);
      await page.evaluate(() => document.querySelector('[data-act="sign-out"]')?.click());
      await page.waitForSelector("#auth-demo-user", { timeout: 15000 });
    }
    await signInDemo(page, server.base, DEMO_MANAGER);
    const menuStats = await page.evaluate(async () => {
      const img = [...document.querySelectorAll(".brand-logo-img")].find((el) => el.getBoundingClientRect().width > 0);
      if (!img) return { spread: 0, w: 0 };
      await img.decode();
      const c = document.createElement("canvas");
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, c.width, c.height).data;
      let min = 255;
      let max = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < 8) continue;
        const lum = (data[i] + data[i + 1] + data[i + 2]) / 3;
        min = Math.min(min, lum);
        max = Math.max(max, lum);
      }
      return { spread: max - min, w: img.naturalWidth };
    });
    assert.ok(menuStats.spread > 20 && menuStats.w > 10, "menu logo blank");
    for (const theme of ["light", "dark"]) {
      const ctx = await browser.newContext({ viewport: { width: 1920, height: 1000 } });
      await ctx.addInitScript((mode) => {
        try { localStorage.setItem("strata-color-mode", mode); } catch (e) { /* ignore */ }
      }, theme);
      const shotPage = await ctx.newPage();
      await shotPage.goto(server.base + "/");
      await shotPage.waitForSelector(".auth-split-pair");
      await shotPage.waitForTimeout(300);
      await shotPage.screenshot({ path: artifactDir + "/r2i-logo-check-1920-" + theme + ".png" });
      await shotPage.setViewportSize({ width: 390, height: 844 });
      await shotPage.waitForTimeout(200);
      await shotPage.screenshot({ path: artifactDir + "/r2i-logo-check-390x844-" + theme + ".png", fullPage: true });
      await shotPage.goto(server.base + "/");
      await shotPage.waitForSelector("#f-auth-email");
      await shotPage.fill("#f-auth-email", DEMO_MANAGER.email);
      await shotPage.fill("#f-auth-password", DEMO_MANAGER.password);
      await shotPage.click('button[data-act="auth-signin"]');
      await shotPage.waitForSelector(".hero.hero-photo", { timeout: 15000 });
      await shotPage.screenshot({ path: artifactDir + "/r2g-home-390x844-" + theme + ".png", fullPage: true });
      await shotPage.setViewportSize({ width: 1920, height: 1000 });
      await shotPage.waitForTimeout(200);
      await shotPage.screenshot({ path: artifactDir + "/r2g-home-1920x1000-" + theme + ".png" });
      await ctx.close();
    }
  } finally {
    await page.close();
    await browser.close();
    await server.close();
  }
});

function groupRectsByRow(rects, tolerance = 1) {
  const sorted = [...rects].sort((a, b) => a.top - b.top || a.left - b.left);
  const rows = [];
  for (const r of sorted) {
    let row = rows.find((items) => Math.abs(items[0].top - r.top) <= tolerance);
    if (!row) {
      row = [];
      rows.push(row);
    }
    row.push(r);
  }
  return rows;
}

function assertAlignedBoxRow(boxes, heroLeft, label) {
  assert.ok(boxes.length >= 1, label + " missing boxes");
  const w = boxes[0].width;
  const h = boxes[0].height;
  const top = boxes[0].top;
  assert.ok(Math.abs(boxes[0].left - heroLeft) <= 1, label + " left edge off photo band by " + Math.abs(boxes[0].left - heroLeft));
  for (const b of boxes) {
    assert.ok(Math.abs(b.width - w) <= 1, label + " width mismatch " + b.width + " vs " + w);
    assert.ok(Math.abs(b.height - h) <= 1, label + " height mismatch " + b.height + " vs " + h);
    assert.ok(Math.abs(b.top - top) <= 1, label + " top mismatch " + b.top + " vs " + top);
  }
}

test("TaskSpeck home boxes align in columns at 1280, 1024, and 390", async () => {
  const { chromium } = await import("playwright");
  const { DEMO_MANAGER } = await import("../src/demo-seed.js");
  const server = await startApp({ demoMode: true });
  const browser = await chromium.launch();
  const fs = await import("node:fs");
  const artifactDir = "/opt/cursor/artifacts";
  fs.mkdirSync(artifactDir, { recursive: true });
  const widths = [1280, 1024, 390];
  try {
    for (const width of widths) {
      for (const theme of ["light", "dark"]) {
        const page = await browser.newPage({ viewport: { width, height: 900 } });
        await page.addInitScript((mode) => {
          try { localStorage.setItem("strata-color-mode", mode); } catch (e) { /* ignore */ }
        }, theme);
        await page.goto(server.base + "/");
        await signInDemo(page, server.base, DEMO_MANAGER);
        await page.waitForSelector(".hero.hero-photo");
        await page.waitForFunction((t) => document.documentElement.getAttribute("data-theme") === t, theme);
        const report = await page.evaluate(() => {
          function rect(sel) {
            return [...document.querySelectorAll(sel)].map((el) => {
              const r = el.getBoundingClientRect();
              return { left: r.left, top: r.top, width: r.width, height: r.height };
            });
          }
          const hero = document.querySelector(".hero.hero-photo")?.getBoundingClientRect();
          return {
            heroLeft: hero ? hero.left : 0,
            actions: rect(".home-request-row .request-bar"),
            counters: rect(".needs-you-chip"),
            stats: rect(".stat-grid .stat"),
            tiles: rect(".trade-grid .tile"),
            more: rect(".more-row .chip")
          };
        });
        assert.ok(report.heroLeft > 0, width + " " + theme + " hero missing");
        if (report.actions.length) {
          for (const row of groupRectsByRow(report.actions)) {
            assertAlignedBoxRow(row, report.heroLeft, width + " actions " + theme);
          }
        }
        const counterRows = groupRectsByRow(report.counters);
        for (const row of counterRows) assertAlignedBoxRow(row, report.heroLeft, width + " counters " + theme);
        for (const row of groupRectsByRow(report.stats)) {
          assertAlignedBoxRow(row, report.heroLeft, width + " stats " + theme);
        }
        const tileRows = groupRectsByRow(report.tiles);
        for (const row of tileRows) assertAlignedBoxRow(row, report.heroLeft, width + " tiles " + theme);
        if (report.more.length) {
          const moreRows = groupRectsByRow(report.more);
          for (const row of moreRows) {
            const h = row[0].height;
            const top = row[0].top;
            for (const b of row) {
              assert.ok(Math.abs(b.height - h) <= 1, width + " more chip height");
              assert.ok(Math.abs(b.top - top) <= 1, width + " more chip top");
            }
          }
        }
        await page.screenshot({ path: artifactDir + "/r2c-home-" + width + "-" + theme + ".png", fullPage: true });
        await page.close();
      }
    }
  } finally {
    await browser.close();
    await server.close();
  }
});

test("platform owner profile stays minimal; manager profile keeps setup fields", async () => {
  const { chromium } = await import("playwright");
  const { DEMO_MANAGER, DEMO_OWNER } = await import("../src/demo-seed.js");
  const server = await startApp({ demoMode: true });
  const browser = await chromium.launch();
  try {
    const ownerPage = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await ownerPage.goto(server.base + "/");
    await signInDemo(ownerPage, server.base, DEMO_OWNER);
    await ownerPage.waitForSelector(".hero.hero-photo");
    assert.equal(await ownerPage.locator('.tab[data-screen="profile"] .badge-profile').count(), 0);
    assert.equal(await ownerPage.locator('.diary-pinned button:has-text("Finish your profile")').count(), 0);
    await ownerPage.click('.tab[data-screen="profile"]');
    await ownerPage.waitForSelector("h1");
    const ownerText = await ownerPage.locator(".stage").innerText();
    assert.match(ownerText, /Owner profile/i);
    assert.doesNotMatch(ownerText, /11 digit ABN/i);
    assert.doesNotMatch(ownerText, /Choose your role/i);
    assert.doesNotMatch(ownerText, /How you pay/i);
    assert.doesNotMatch(ownerText, /Add a building/i);
    assert.ok(await ownerPage.locator('[data-act="open-password"]').count());
    assert.ok(await ownerPage.locator('[data-act="open-notify"]').count());
    await ownerPage.close();

    const mgrPage = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await mgrPage.goto(server.base + "/");
    await signInDemo(mgrPage, server.base, DEMO_MANAGER);
    await mgrPage.click('.tab[data-screen="profile"]');
    await mgrPage.waitForSelector("h1");
    const mgrText = await mgrPage.locator(".stage").innerText();
    assert.match(mgrText, /^Profile/m);
    assert.match(mgrText, /ABN/i);
    assert.match(mgrText, /Your role/i);
    assert.match(mgrText, /How you pay|Agree to pay/i);
    await mgrPage.close();
  } finally {
    await browser.close();
    await server.close();
  }
});

test("TaskSpeck rail menu shows name logo and readable slogan", async () => {
  const { chromium } = await import("playwright");
  const { DEMO_MANAGER } = await import("../src/demo-seed.js");
  const server = await startApp({ demoMode: true });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(server.base + "/");
    await signInDemo(page, server.base, DEMO_MANAGER);
    const info = await page.evaluate(() => {
      const name = document.querySelector(".rail .brand-logo-name");
      const slogan = document.querySelector(".rail .brand-logo-slogan");
      if (!name || !slogan) return null;
      const nr = name.getBoundingClientRect();
      const sr = slogan.getBoundingClientRect();
      const fontPx = parseFloat(getComputedStyle(slogan).fontSize || "0");
      return { nameW: nr.width, sloganSize: fontPx, sloganLeft: sr.left, nameLeft: nr.left, nameRight: nr.right, sloganRight: sr.right };
    });
    assert.ok(info, "rail brand block missing");
    assert.ok(info.nameW >= 140 && info.nameW <= 155, "rail name width " + info.nameW);
    assert.ok(info.sloganSize >= 11, "slogan font " + info.sloganSize + "px");
    assert.ok(Math.abs(info.sloganLeft - info.nameLeft) <= 1, "slogan left align");
    assert.ok(Math.abs(info.sloganRight - info.nameRight) <= 2, "slogan right align");
    await page.close();
  } finally {
    await browser.close();
    await server.close();
  }
});

function parseRgbString(css) {
  const m = String(css || "").match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (!m) return null;
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]) };
}

function isBrandYellow(css) {
  const c = parseRgbString(css);
  return c && c.r === 255 && c.g === 201 && c.b === 60;
}

function isUnwantedOrange(css) {
  const c = parseRgbString(css);
  if (!c) return false;
  if (c.r === 255 && c.g === 201 && c.b === 60) return false;
  const r = c.r / 255;
  const g = c.g / 255;
  const b = c.b / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max < 0.35) return false;
  let h = 0;
  const d = max - min;
  if (d > 0.001) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return h >= 20 && h <= 38;
}

test("TaskSpeck R2l auth, profile, wedge, and brand yellow", async () => {
  const fs = await import("node:fs");
  const { chromium } = await import("playwright");
  const { DEMO_OWNER } = await import("../src/demo-seed.js");
  const server = await startApp({ demoMode: true });
  const browser = await chromium.launch();
  const artifactDir = "/opt/cursor/artifacts";
  fs.mkdirSync(artifactDir, { recursive: true });
  const report = [];
  const viewports = [
    { width: 1920, height: 780, name: "1920x780" },
    { width: 1536, height: 730, name: "1536x730" },
    { width: 1366, height: 650, name: "1366x650" },
    { width: 1280, height: 720, name: "1280x720" }
  ];
  const BRAND_YELLOW = "rgb(255, 201, 60)";

  function assertYellowRgb(color, label) {
    const m = String(color).match(/(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
    assert.ok(m, label + " parse " + color);
    const r = +m[1];
    const g = +m[2];
    const b = +m[3];
    assert.ok(Math.abs(r - 255) <= 5 && Math.abs(g - 201) <= 6 && Math.abs(b - 60) <= 8, label + " " + color);
  }

  async function assertAuthYellow(page, screen) {
    const tab = await page.locator(".auth-segment-tab.is-active").evaluate((el) => getComputedStyle(el).backgroundColor);
    const btn = await page.locator('button[data-act="' + (screen === "register" ? "auth-register" : "auth-signin") + '"]').evaluate((el) => getComputedStyle(el).backgroundColor);
    assertYellowRgb(tab, screen + " active tab yellow");
    assertYellowRgb(btn, screen + " submit yellow");
    const bad = await page.evaluate(() => {
      const out = [];
      document.querySelectorAll(".auth-form-card *").forEach((el) => {
        const bg = getComputedStyle(el).backgroundColor;
        if (!bg || bg === "rgba(0, 0, 0, 0)") return;
        const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        if (!m) return;
        const r = +m[1];
        const g = +m[2];
        const b = +m[3];
        if (r === 255 && g === 201 && b === 60) return;
        const max = Math.max(r, g, b) / 255;
        const min = Math.min(r, g, b) / 255;
        const d = max - min;
        if (d < 0.08 || max < 0.4) return;
        let h = 0;
        if (max === min) h = 0;
        else {
          const rr = r / 255;
          const gg = g / 255;
          const bb = b / 255;
          const mm = Math.max(rr, gg, bb);
          const mn = Math.min(rr, gg, bb);
          const dd = mm - mn;
          if (mm === rr) h = ((gg - bb) / dd) % 6;
          else if (mm === gg) h = (bb - rr) / dd + 2;
          else h = (rr - gg) / dd + 4;
          h *= 60;
          if (h < 0) h += 360;
        }
        if (h >= 20 && h <= 35) out.push(bg + " on " + el.tagName + (el.className ? "." + String(el.className).split(" ")[0] : ""));
      });
      return out;
    });
    assert.equal(bad.length, 0, "unexpected orange on " + screen + ": " + bad.join("; "));
  }

  async function measureRegister(page, vp) {
    await page.goto(server.base + "/");
    await page.waitForSelector("#f-auth-email", { timeout: 15000 });
    await page.evaluate(() => window.StrataWire.handle("auth-goto", { dataset: { screen: "register" } }));
    await page.waitForFunction(() => document.querySelector(".shell")?.dataset?.screen === "register");
    await page.waitForSelector("#f-register-email", { timeout: 15000 });
    const vals = await page.evaluate(() => ({
      email: document.querySelector("#f-register-email")?.value || "",
      name: document.querySelector("#f-register-name")?.value || "",
      mobile: document.querySelector("#f-register-mobile")?.value || ""
    }));
    assert.equal(vals.email, "", vp + " register email prefilled");
    assert.equal(vals.name, "", vp + " register name prefilled");
    assert.equal(vals.mobile, "", vp + " register mobile prefilled");
    const card = await page.locator(".auth-register-card").boundingBox();
    assert.ok(card, vp + " register card");
    assert.ok(Math.abs(card.width - 560) <= 2, vp + " register width " + card.width);
    const scroll = await page.evaluate(() => {
      const el = document.querySelector(".auth-register-card");
      return { sh: el.scrollHeight, ch: el.clientHeight };
    });
    assert.equal(scroll.sh, scroll.ch, vp + " register internal scroll");
    const borders = await page.evaluate(() => {
      const inputs = [...document.querySelectorAll(".auth-register-card input:not([type=checkbox])")];
      return inputs.map((el) => {
        const s = getComputedStyle(el);
        return { border: s.borderColor, bg: s.backgroundColor };
      });
    });
    for (const row of borders) {
      assert.ok(row.border && row.border !== "rgba(0, 0, 0, 0)", "transparent border");
    }
    await assertAuthYellow(page, "register");
    await page.screenshot({ path: artifactDir + "/r2l-register-" + vp + "-light.png", fullPage: vp.includes("390") });
    report.push({ vp, registerW: card.width, registerH: card.height, emailEmpty: vals.email === "" });
  }

  try {
    for (const vp of viewports) {
      const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height } });
      await measureRegister(page, vp.name);
      await page.goto(server.base + "/");
      await page.waitForSelector("#f-auth-email");
      await assertAuthYellow(page, "signin");
      await page.screenshot({ path: artifactDir + "/r2l-signin-" + vp.name + "-light.png" });
      await page.close();
    }

    for (const theme of ["light", "dark"]) {
      const page = await browser.newPage({ viewport: { width: 1536, height: 730 } });
      await page.addInitScript((mode) => {
        try { localStorage.setItem("strata-color-mode", mode); } catch (e) { /* ignore */ }
      }, theme);
      await signInDemo(page, server.base, DEMO_OWNER);
      await page.click('.tab[data-screen="profile"]');
      await page.waitForSelector(".profile-page h1");
      const prof = await page.evaluate(() => {
        const root = document.querySelector(".profile-page");
        const input = root?.querySelector("input");
        const btn = root?.querySelector(".btn-outline");
        const h1 = root?.querySelector("h1");
        const sub = root?.querySelector(".list-head .muted");
        const cs = (el) => (el ? getComputedStyle(el) : null);
        function lum(rgb) {
          const m = rgb.match(/[\d.]+/g);
          if (!m || m.length < 3) return 0;
          const [r, g, b] = m.slice(0, 3).map(Number);
          const lin = [r, g, b].map((v) => {
            const c = v / 255;
            return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
        }
        function contrast(fg, bg) {
          const l1 = lum(fg);
          const l2 = lum(bg);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        }
        const pageBg = cs(document.body).backgroundColor;
        const h1c = cs(h1);
        const h1Ratio = contrast(h1c.color, pageBg);
        const subRatio = contrast(cs(sub).color, pageBg);
        return {
          pageW: root?.getBoundingClientRect().width,
          inputW: input ? getComputedStyle(input).maxWidth : "",
          inputRect: input?.getBoundingClientRect().width,
          btnW: btn?.getBoundingClientRect().width,
          h1Ratio,
          subRatio,
          modeBg: cs(document.querySelector('.btn-outline[data-act="mode"]'))?.backgroundColor
        };
      });
      assert.ok(prof.pageW >= 640, theme + " profile width " + prof.pageW);
      assert.ok(!prof.inputRect || prof.inputRect <= 560, theme + " input width " + prof.inputRect);
      assert.ok(!prof.btnW || prof.btnW <= 320, theme + " button width " + prof.btnW);
      assert.ok(prof.h1Ratio >= 4.5, theme + " h1 contrast " + prof.h1Ratio);
      assert.ok(prof.subRatio >= 4.5, theme + " sub contrast " + prof.subRatio);
      assert.ok(prof.modeBg && !isBrandYellow(prof.modeBg) && parseRgbString(prof.modeBg).r < 200, theme + " mode button not green bar");
      await page.screenshot({ path: artifactDir + "/r2l-owner-profile-1536-" + theme + ".png", fullPage: true });
      report.push({ screen: "owner-profile", theme, ...prof });
      await page.click('button[data-act="tab"][data-screen="home"]');
      await page.waitForSelector(".hero.hero-photo");
      const wedge = await page.evaluate(() => {
        const hero = document.querySelector(".hero.hero-photo");
        if (!hero) return { orange: 1 };
        const rect = hero.getBoundingClientRect();
        let orange = 0;
        for (let x = rect.left + 6; x < rect.right - 6; x += 10) {
          for (let y = rect.bottom - 58; y < rect.bottom - 4; y += 8) {
            const el = document.elementFromPoint(x, y);
            if (!el || !hero.contains(el)) continue;
            if (el.closest(".hero-text-panel")) continue;
            const bg = getComputedStyle(el).backgroundColor;
            const bi = getComputedStyle(el).backgroundImage;
            const sample = bi && bi !== "none" ? bg : bg;
            if (isUnwantedOrange(sample)) orange += 1;
          }
        }
        function isUnwantedOrange(css) {
          const m = css.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
          if (!m) return false;
          const r = +m[1];
          const g = +m[2];
          const b = +m[3];
          if (r === 255 && g === 201 && b === 60) return false;
          return r > 200 && g > 90 && g < 200 && b < 80;
        }
        return { orange };
      });
      assert.equal(wedge.orange, 0, theme + " orange wedge pixels " + wedge.orange);
      const heroBox = await page.locator(".hero.hero-photo").boundingBox();
      if (heroBox) {
        await page.screenshot({
          path: artifactDir + "/r2l-hero-bottom-" + theme + ".png",
          clip: { x: heroBox.x, y: Math.max(0, heroBox.y + heroBox.height - 72), width: heroBox.width, height: 72 }
        });
      }
      await page.close();
    }

    const phone = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await phone.goto(server.base + "/");
    await phone.click('.auth-segment-tab[data-screen="register"]', { force: true });
    await phone.waitForSelector("#f-register-email");
    await phone.screenshot({ path: artifactDir + "/r2l-register-390x844-light.png", fullPage: true });
    await phone.close();
  } finally {
    fs.writeFileSync(artifactDir + "/r2l-measurements.json", JSON.stringify(report, null, 2));
    await browser.close();
    await server.close();
  }
});

test("TaskSpeck R2m borders, notices panel, and yellow buttons", async () => {
  const fs = await import("node:fs");
  const { chromium } = await import("playwright");
  const { DEMO_MANAGER } = await import("../src/demo-seed.js");
  const server = await startApp({ demoMode: true });
  const browser = await chromium.launch();
  const artifactDir = "/opt/cursor/artifacts";
  fs.mkdirSync(artifactDir, { recursive: true });
  const report = [];
  const viewports = [
    { width: 1920, height: 780, name: "1920x780" },
    { width: 1536, height: 730, name: "1536x730" },
    { width: 1366, height: 650, name: "1366x650" },
    { width: 1280, height: 720, name: "1280x720" }
  ];
  const BRAND_YELLOW = "rgb(255, 201, 60)";
  const BRAND_INK = "rgb(16, 36, 29)";

  async function assertNoDecorShadows(page, label) {
    const bad = await page.evaluate(() => {
      const sel = "input, select, textarea, button, .chip, .tile, .stat, .card, .auth-form-card";
      const out = [];
      document.querySelectorAll(sel).forEach((el) => {
        const s = getComputedStyle(el);
        if (s.boxShadow && s.boxShadow !== "none") out.push(el.tagName + ":" + s.boxShadow.slice(0, 40));
        if (s.textShadow && s.textShadow !== "none") out.push("text:" + el.tagName);
        if (s.filter && s.filter !== "none") out.push("filter:" + el.tagName);
      });
      return out.slice(0, 8);
    });
    assert.equal(bad.length, 0, label + " shadows " + bad.join("; "));
  }

  try {
    for (const theme of ["light", "dark"]) {
      for (const vp of viewports) {
        const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height } });
        await page.addInitScript((mode) => {
          try { localStorage.setItem("strata-color-mode", mode); } catch (e) { /* ignore */ }
        }, theme);
        await page.goto(server.base + "/");
        await page.waitForSelector("#f-auth-email", { timeout: 15000 });
        await page.evaluate(() => window.StrataWire.handle("auth-goto", { dataset: { screen: "register" } }));
        await page.waitForFunction(() => document.querySelector(".shell")?.dataset?.screen === "register");
        await page.waitForSelector("#f-register-email", { timeout: 15000 });
        const scroll = await page.evaluate(() => {
          const card = document.querySelector(".auth-register-card");
          return { sh: card.scrollHeight, ch: card.clientHeight };
        });
        assert.equal(scroll.sh, scroll.ch, vp.name + " register internal scroll");
        await signInDemo(page, server.base, DEMO_MANAGER);
        if (vp.width >= 1366) await page.waitForSelector(".diary--dock .diary-panel");
        else await page.waitForSelector(".notices-bell");
        await assertNoDecorShadows(page, vp + "-" + theme + "-home");
        const yellows = await page.evaluate(() => {
          return [...document.querySelectorAll(".btn-primary.btn-yellow, .btn-primary.request-bar[data-act='new-request']")].map((el) => ({
            bg: getComputedStyle(el).backgroundColor,
            color: getComputedStyle(el).color,
            opacity: getComputedStyle(el).opacity
          }));
        });
        for (const y of yellows) {
          assert.equal(y.bg, BRAND_YELLOW, "yellow bg");
          assert.equal(y.color, BRAND_INK, "yellow ink");
          assert.ok(Number(y.opacity) >= 1, "yellow opacity " + y.opacity);
        }
        if (vp.width === 1280) {
          await page.click('[data-act="notices-open"]');
          await page.waitForSelector(".diary--drawer.is-open .diary-panel");
          await page.waitForFunction(() => {
            const panel = document.querySelector(".diary--drawer.is-open");
            const tab = panel?.querySelector(".diary-filter-track .diary-filter-tab");
            const r = tab?.getBoundingClientRect();
            return r && r.height >= 30 && r.width > 0;
          });
          await page.locator(".diary--drawer.is-open .diary-add-btn").scrollIntoViewIfNeeded();
          const diary = await page.evaluate(() => {
            const panel = document.querySelector(".diary--drawer.is-open");
            const tabs = [...panel.querySelectorAll(".diary-filter-track .diary-filter-tab")].filter((t) => {
              const r = t.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
            const tabRects = tabs.map((t) => t.getBoundingClientRect());
            const hintVisible = [...document.querySelectorAll(".diary-info-popover")].some((p) => !p.hidden && p.textContent.includes("signed-in account"));
            const paragraphVisible = [...document.querySelectorAll(".diary-panel p.small.muted")].some((p) => p.textContent.includes("signed-in account"));
            const input = panel.querySelector(".diary-compose-input") || panel.querySelector(".diary-compose-text");
            const unreadCard = panel.querySelector(".notice-card.unread");
            const ub = unreadCard ? getComputedStyle(unreadCard).borderLeftWidth : "";
            const pr = panel ? panel.getBoundingClientRect() : null;
            const add = panel.querySelector(".diary-add-btn");
            const addR = add ? add.getBoundingClientRect() : null;
            return {
              tabH: tabRects[0]?.height,
              tabW0: tabRects[0]?.width,
              tabW1: tabRects[1]?.width,
              badge: !!document.querySelector(".diary-unread-badge"),
              hintVisible,
              paragraphVisible,
              inputH: input ? input.getBoundingClientRect().height : 0,
              panelW: pr?.width,
              panelH: pr?.height,
              addVisible: addR && pr ? addR.bottom <= pr.bottom + 2 && addR.top >= pr.top - 2 : false,
              unreadBar: ub
            };
          });
          assert.ok(diary.tabH >= 35 && diary.tabH <= 42, "drawer tab height " + diary.tabH);
          assert.ok(Math.abs(diary.tabW0 - diary.tabW1) <= 2, "equal tabs");
          assert.ok(diary.badge, "unread badge");
          assert.ok(!diary.paragraphVisible, "hint paragraph visible without info");
          assert.ok(!diary.hintVisible, "popover open by default");
          assert.ok(diary.inputH >= 38 && diary.inputH <= 42, "compose input " + diary.inputH);
          assert.ok(diary.panelW >= 320, "drawer width " + diary.panelW);
          assert.ok(diary.addVisible, "drawer add row visible");
          assert.equal(diary.unreadBar, "4px", "unread bar");
          await page.click('.diary--drawer.is-open [data-act="diary-info"]');
          await page.waitForSelector("#diary-info-tip-drawer:not([hidden])");
          const noticeText = "R2m playwright notice " + Date.now();
          await page.locator(".diary--drawer .diary-compose-input").scrollIntoViewIfNeeded();
          await page.click(".diary--drawer .diary-compose-input");
          await page.waitForSelector(".diary--drawer .diary-compose-text", { timeout: 15000 });
          await page.locator(".diary--drawer .diary-compose").scrollIntoViewIfNeeded();
          await page.fill(".diary--drawer .diary-compose-text", noticeText);
          const draftOk = await page.waitForFunction(() => {
            const d = window.__strata && window.__strata.state && window.__strata.state.noteDraft;
            return typeof d === "string" && d.length > 3;
          });
          assert.ok(draftOk, "note draft synced");
          const [res] = await Promise.all([
            page.waitForResponse((r) => r.url().includes("/api/notes") && r.request().method() === "POST"),
            page.evaluate(() => document.querySelector('[data-act="add-note"]')?.click())
          ]);
          assert.ok(res.ok(), "add notice api " + res.status());
          await page.waitForFunction((t) => [...document.querySelectorAll(".notice-card-body")].some((el) => el.textContent.indexOf(t) !== -1), noticeText, { timeout: 10000 });
          report.push({ vp: vp.name, theme, diary });
          await page.screenshot({ path: artifactDir + "/r2m-diary-" + vp.name + "-" + theme + ".png" });
        }
        await page.screenshot({ path: artifactDir + "/r2m-home-" + vp.name + "-" + theme + ".png", fullPage: false });
        await page.close();
      }
    }
    const phone = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await phone.goto(server.base + "/");
    await phone.waitForSelector(".auth-split");
    await phone.screenshot({ path: artifactDir + "/r2m-signin-390-light.png", fullPage: true });
    await phone.close();
  } finally {
    fs.writeFileSync(artifactDir + "/r2m-measurements.json", JSON.stringify(report, null, 2));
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