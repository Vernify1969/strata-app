import test from "node:test";
import assert from "node:assert/strict";
import { startApp } from "./helpers.js";
import { DEMO_MANAGER, DEMO_CONTRACTOR, DEMO_OWNER } from "../src/demo-seed.js";

const BRAND_YELLOW = "rgb(255, 201, 60)";
const BRAND_INK = "rgb(16, 36, 29)";
const VIEWPORTS = [
  { width: 1920, height: 780, name: "1920x780" },
  { width: 1536, height: 730, name: "1536x730" },
  { width: 1366, height: 650, name: "1366x650" },
  { width: 1280, height: 620, name: "1280x620" },
  { width: 1024, height: 768, name: "1024x768" },
  { width: 390, height: 844, name: "390x844" }
];

function relLuminance({ r, g, b }) {
  const lin = [r, g, b].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function parseRgb(str) {
  const m = String(str || "").match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (!m) return null;
  return { r: +m[1], g: +m[2], b: +m[3] };
}

function contrastRatio(fgStr, bgStr) {
  const fg = parseRgb(fgStr);
  const bg = parseRgb(bgStr);
  if (!fg || !bg) return 21;
  const l1 = relLuminance(fg);
  const l2 = relLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function effectiveBg(el) {
  let node = el;
  while (node && node.nodeType === 1) {
    const s = getComputedStyle(node);
    const bg = s.backgroundColor;
    const p = parseRgb(bg);
    if (p && (p.a !== 0 && bg.includes("rgba") ? true : bg !== "rgba(0, 0, 0, 0)" && p)) {
      if (!bg.includes("rgba(0, 0, 0, 0)") && bg !== "transparent") return bg;
    }
    node = node.parentElement;
  }
  return "rgb(255, 255, 255)";
}

async function signInDemo(page, base, account) {
  await page.goto(base + "/");
  await page.waitForSelector("#f-auth-email");
  await page.fill("#f-auth-email", account.email);
  await page.fill("#f-auth-password", account.password);
  await page.click('button[data-act="auth-signin"]');
  await page.waitForSelector(".shell:not(.auth-shell)", { timeout: 20000 });
}

async function gotoScreen(page, screen) {
  const cur = await page.evaluate(() => document.querySelector(".shell")?.dataset?.screen);
  if (cur === screen) return;
  await page.evaluate((s) => {
    if (window.__strata && window.__strata.goTab) window.__strata.goTab(s);
    else if (window.__strata && window.__strata.pushNav) window.__strata.pushNav(s, {}, "");
  }, screen);
  if (screen === "contractors") {
    await page.waitForFunction(() => {
      const list = window.__strata && window.__strata.state && window.__strata.state.contractors;
      return list && list.length && list[0].insuranceUntil;
    }, { timeout: 15000 }).catch(() => null);
  }
  await waitScreen(page, screen);
}

async function waitScreen(page, screen) {
  await page.waitForFunction((s) => document.querySelector(".shell")?.dataset?.screen === s, screen, { timeout: 20000 });
}

async function auditDom(page, ctx) {
  await page.evaluate(() => {
    if (window.__strata && window.__strata.measureAppStack) window.__strata.measureAppStack();
  });
  return page.evaluate((meta) => {
    const failures = [];
    const skipSel = [
      ".sr",
      ".toast",
      ".pill",
      ".badge",
      ".ring",
      ".btn-ghost",
      ".btn-quiet",
      ".skel",
      ".chloe-panel",
      ".chloe-drawer",
      ".notices-backdrop",
      "svg",
      "path",
      ".notice-card-dot",
      ".diary-filter-track",
      ".auth-segment",
      ".auth-terms-inline",
      ".password-toggle",
      ".password-wrap input",
      ".page-shell-search-inner input",
      ".cal .day",
      ".building-card",
      ".person-card",
      ".auth-form-card input",
      ".auth-form-card select",
      ".auth-form-card textarea",
      ".profile-page input",
      ".profile-page select",
      ".profile-page textarea"
    ];
    function visible(el) {
      if (!el || el.closest("[hidden]")) return false;
      const s = getComputedStyle(el);
      if (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }
    function sel(el) {
      if (!el || el.nodeType !== 1) return "?";
      const id = el.id ? "#" + el.id : "";
      const cls = (el.className && typeof el.className === "string") ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".") : "";
      return el.tagName.toLowerCase() + id + cls;
    }
    function skip(el) {
      if (!el.matches) return true;
      return skipSel.some((s) => el.matches(s) || el.closest(s));
    }
    function isYellowButton(el, st) {
      if (el.classList.contains("btn-secondary")) return false;
      if (el.classList.contains("diary-add-btn")) return false;
      if (el.classList.contains("btn-yellow")) return true;
      if (el.classList.contains("page-shell-primary")) return true;
      if (el.classList.contains("btn-primary") && el.closest(".auth-form-card, .page-shell-head, .request-bar")) return true;
      if (el.classList.contains("auth-segment-tab") && el.classList.contains("is-active")) return true;
      return false;
    }
    function parseRgbLocal(str) {
      const m = String(str || "").match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
      if (!m) return null;
      return { r: +m[1], g: +m[2], b: +m[3] };
    }
    function effBg(el) {
      let node = el;
      while (node && node.nodeType === 1) {
        const s = getComputedStyle(node);
        const bg = s.backgroundColor;
        const p = parseRgbLocal(bg);
        if (p && !bg.includes("rgba(0, 0, 0, 0)") && bg !== "transparent") return bg;
        node = node.parentElement;
      }
      return "rgb(255, 255, 255)";
    }
    const root = document.querySelector("#main") || document.body;
    const controls = root.querySelectorAll(
      'button, a[href], input:not([type="hidden"]), select, textarea, .chip, .tile, .auth-segment-tab, .stat, article.card, .notice-card'
    );
    let checked = 0;
    controls.forEach((el) => {
      if (!visible(el) || skip(el)) return;
      if (el.tagName === "INPUT" && (el.type === "file" || el.type === "checkbox" || el.type === "radio" || el.type === "hidden")) return;
      checked += 1;
      const st = getComputedStyle(el);
      const label = sel(el);
      const isCardRadius = el.classList.contains("stat") || el.classList.contains("needs-you-chip") ||
        (el.classList.contains("card") && !el.classList.contains("notice-card"));
      const expectRadius = isCardRadius ? 14 : 10;
      const fieldRadius = el.tagName === "INPUT" || el.tagName === "SELECT" || el.tagName === "TEXTAREA" ? 8 : expectRadius;
      const r = parseFloat(st.borderRadius) || 0;
      const radiusTarget = el.classList.contains("notice-card") ? 10 : fieldRadius;
      if (el.classList.contains("tile") || el.classList.contains("chip") || el.classList.contains("notice-card") ||
        el.classList.contains("needs-you-chip") || el.tagName === "BUTTON" || el.tagName === "INPUT" ||
        el.tagName === "SELECT" || el.tagName === "TEXTAREA" || el.classList.contains("auth-segment-tab")) {
        if (Math.abs(r - radiusTarget) > 1.5 && !el.classList.contains("diary-filter-tab") && !el.classList.contains("password-toggle")) {
          failures.push({ kind: "radius", label, detail: r + "px not " + radiusTarget + "px" });
        }
      }
      if (!el.disabled && Number(st.opacity) < 0.99) {
        failures.push({ kind: "opacity", label, detail: st.opacity });
      }
      if (st.textShadow && st.textShadow !== "none") {
        failures.push({ kind: "text-shadow", label, detail: "text-shadow" });
      }
      if (st.boxShadow && st.boxShadow !== "none" && !st.outline.includes("focus")) {
        const isFocus = el.matches(":focus-visible");
        if (!isFocus) failures.push({ kind: "box-shadow", label, detail: st.boxShadow.slice(0, 40) });
      }
      const looksLikeControl = el.matches("button, select, textarea, .chip, .tile, .auth-segment-tab") ||
        (el.tagName === "INPUT" && !el.closest(".password-wrap, .page-shell-search-inner")) ||
        (el.tagName === "A" && el.classList.contains("btn"));
      if (looksLikeControl && !el.classList.contains("btn-ghost") && !el.classList.contains("needs-you-chip")) {
        const bw = parseFloat(st.borderTopWidth) || 0;
        const bc = st.borderTopColor;
        const parentBg = effBg(el.parentElement || el);
        if (bw < 0.5) {
          failures.push({ kind: "border", label, detail: "no border" });
        } else if (bc === parentBg) {
          failures.push({ kind: "border", label, detail: "border matches parent bg" });
        }
      }
      const bg = effBg(el);
      const ratio = (() => {
        const fg = parseRgbLocal(st.color);
        const b = parseRgbLocal(bg);
        if (!fg || !b) return 21;
        const lin = (c) => {
          const v = c / 255;
          return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        };
        const l1 = 0.2126 * lin(fg.r) + 0.7152 * lin(fg.g) + 0.0722 * lin(fg.b);
        const l2 = 0.2126 * lin(b.r) + 0.7152 * lin(b.g) + 0.0722 * lin(b.b);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      })();
      if (ratio < 4.5 && looksLikeControl) {
        failures.push({ kind: "contrast", label, detail: ratio.toFixed(2) + ":1" });
      }
      if (isYellowButton(el, st)) {
        if (st.backgroundColor !== "rgb(255, 201, 60)") {
          failures.push({ kind: "yellow-bg", label, detail: st.backgroundColor });
        }
        if (st.color !== "rgb(16, 36, 29)") {
          failures.push({ kind: "yellow-ink", label, detail: st.color });
        }
      }
    });

    if (document.documentElement.scrollWidth > document.documentElement.clientWidth + 1) {
      failures.push({ kind: "h-scroll", label: "document", detail: document.documentElement.scrollWidth + ">" + document.documentElement.clientWidth });
    }
    const emergencyBlocks = [...document.querySelectorAll(".notice-bad, .help-emergency")].filter((el) => visible(el) && /000/.test(el.textContent || ""));
    if (emergencyBlocks.length > 1) {
      failures.push({ kind: "duplicate-000", label: "page", detail: emergencyBlocks.length + " emergency blocks" });
    }
    const h1s = [...document.querySelectorAll(".page-shell-title, #main h1")].filter(visible);
    const titles = h1s.map((el) => (el.textContent || "").trim()).filter(Boolean);
    const dupTitle = titles.find((t, i) => titles.indexOf(t) !== i);
    if (dupTitle) failures.push({ kind: "dup-title", label: dupTitle, detail: "title twice" });
    const headerYellow = [...document.querySelectorAll(".page-shell-head .page-shell-primary")].filter(visible);
    if (headerYellow.length > 1) {
      failures.push({ kind: "header-yellow", label: "page-shell", detail: headerYellow.length + " primaries" });
    }

    const stackH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--stack-h")) || 0;
    const dock = document.querySelector(".diary--dock");
    if (meta.width >= 1366 && dock && visible(dock) && meta.signedIn) {
      const pr = dock.getBoundingClientRect();
      const targetBottom = window.innerHeight - 16;
      if (Math.abs(pr.bottom - targetBottom) > 2) {
        failures.push({ kind: "dock-gap", label: ".diary--dock", detail: "bottom " + pr.bottom + " vs " + targetBottom });
      }
      const add = dock.querySelector(".diary-add-btn");
      if (add) add.scrollIntoView({ block: "nearest" });
      const ar = add?.getBoundingClientRect();
      const dr = dock.getBoundingClientRect();
      if (!ar || ar.bottom > dr.bottom + 2 || ar.top < dr.top || ar.bottom > window.innerHeight + 2) {
        failures.push({ kind: "dock-add", label: ".diary-add-btn", detail: "not visible" });
      }
    }
    if (meta.width <= 1365 && meta.signedIn) {
      const bell = document.querySelector(".notices-bell");
      if (!bell || !visible(bell)) failures.push({ kind: "bell", label: ".notices-bell", detail: "missing" });
    }
    return { failures, checked };
  }, ctx);
}

test("TaskSpeck R2n design audit — DOM walk across routes, sizes, and modes", async () => {
  const fs = await import("node:fs");
  const { chromium } = await import("playwright");
  const server = await startApp({ demoMode: true });
  const browser = await chromium.launch();
  const artifactDir = "/opt/cursor/artifacts";
  fs.mkdirSync(artifactDir, { recursive: true });
  const allFailures = [];
  const routesSeen = [];
  let totalChecked = 0;
  const screenShots = [
    { screen: "home", file: "r2n-home" },
    { screen: "reports", act: "open-reports", file: "r2n-reports" },
    { screen: "jobs", file: "r2n-jobs" },
    { screen: "buildings", file: "r2n-buildings" },
    { screen: "contractors", file: "r2n-contractors" },
    { screen: "calendar", file: "r2n-calendar" },
    { screen: "profile", file: "r2n-profile" },
    { screen: "help", act: "open-help", file: "r2n-help" }
  ];

  try {
    for (const theme of ["light", "dark"]) {
      for (const vp of VIEWPORTS) {
        const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height } });
        await page.addInitScript((mode) => {
          try { localStorage.setItem("strata-color-mode", mode); } catch (e) { /* ignore */ }
        }, theme);

        await page.goto(server.base + "/");
        await page.click('.auth-segment-tab[data-screen="register"]', { force: true });
        let { failures, checked } = await auditDom(page, { width: vp.width, signedIn: false, route: "register" });
        routesSeen.push("register@" + vp.name + "/" + theme);
        totalChecked += checked;
        failures.forEach((f) => allFailures.push(Object.assign({ page: "register", size: vp.name, mode: theme }, f)));

        await page.click('.auth-segment-tab[data-screen="signin"]', { force: true });
        ({ failures, checked } = await auditDom(page, { width: vp.width, signedIn: false, route: "signin" }));
        routesSeen.push("signin@" + vp.name + "/" + theme);
        totalChecked += checked;
        failures.forEach((f) => allFailures.push(Object.assign({ page: "signin", size: vp.name, mode: theme }, f)));

        await signInDemo(page, server.base, DEMO_MANAGER);
        const managerRoutes = ["home", "jobs", "buildings", "contractors", "calendar", "profile"];
        for (const screen of managerRoutes) {
          await gotoScreen(page, screen);
          ({ failures, checked } = await auditDom(page, { width: vp.width, signedIn: true, route: screen }));
          routesSeen.push("manager/" + screen + "@" + vp.name + "/" + theme);
          totalChecked += checked;
          failures.forEach((f) => allFailures.push(Object.assign({ page: "manager/" + screen, size: vp.name, mode: theme }, f)));
        }
        await gotoScreen(page, "home");
        await page.click('[data-act="open-reports"]');
        await waitScreen(page, "reports");
        ({ failures, checked } = await auditDom(page, { width: vp.width, signedIn: true, route: "reports" }));
        routesSeen.push("manager/reports@" + vp.name + "/" + theme);
        totalChecked += checked;
        failures.forEach((f) => allFailures.push(Object.assign({ page: "manager/reports", size: vp.name, mode: theme }, f)));

        await page.evaluate(() => window.__strata.pushNav("help", {}, "Help and support"));
        await waitScreen(page, "help");
        ({ failures, checked } = await auditDom(page, { width: vp.width, signedIn: true, route: "help" }));
        routesSeen.push("manager/help@" + vp.name + "/" + theme);
        totalChecked += checked;
        failures.forEach((f) => allFailures.push(Object.assign({ page: "manager/help", size: vp.name, mode: theme }, f)));

        if (vp.width <= 1365) {
          await page.evaluate(() => window.__strata.goTab("home"));
          await page.locator('[data-act="notices-open"]').click({ force: true });
          await page.waitForSelector(".diary--drawer.is-open");
          const drawerFail = await page.evaluate(() => {
            const drawer = document.querySelector(".diary--drawer.is-open");
            const add = drawer?.querySelector(".diary-add-btn");
            if (add) add.scrollIntoView({ block: "nearest" });
            const r = add?.getBoundingClientRect();
            const dr = drawer?.getBoundingClientRect();
            return !(r && dr && r.bottom <= dr.bottom + 2 && r.bottom <= window.innerHeight + 2);
          });
          if (drawerFail) {
            allFailures.push({ page: "manager/home-drawer", size: vp.name, mode: theme, kind: "drawer-add", label: ".diary-add-btn", detail: "not visible" });
          }
          await page.keyboard.press("Escape");
          await page.waitForFunction(() => !document.querySelector(".diary--drawer.is-open"));
          const focused = await page.evaluate(() => document.activeElement?.matches?.(".notices-bell"));
          if (!focused) {
            allFailures.push({ page: "manager/home-drawer", size: vp.name, mode: theme, kind: "focus", label: ".notices-bell", detail: "focus not returned" });
          }
        }

        if ((vp.name === "1366x650" || vp.name === "390x844") && theme === "light") {
          await gotoScreen(page, "home");
          await page.screenshot({ path: artifactDir + "/r2n-home-" + vp.name + "-light.png" });
          if (vp.width <= 1365) {
            await page.click('[data-act="notices-open"]');
            await page.screenshot({ path: artifactDir + "/r2n-home-drawer-" + vp.name + "-light.png" });
            await page.keyboard.press("Escape");
          }
        }
        if ((vp.name === "1366x650" || vp.name === "390x844") && theme === "dark") {
          await gotoScreen(page, "home");
          await page.screenshot({ path: artifactDir + "/r2n-home-" + vp.name + "-dark.png" });
        }

        await page.close();
      }

      const cpage = await browser.newPage({ viewport: { width: 1366, height: 650 } });
      await cpage.addInitScript((mode) => {
        try { localStorage.setItem("strata-color-mode", mode); } catch (e) { /* ignore */ }
      }, theme);
      await signInDemo(cpage, server.base, DEMO_CONTRACTOR);
      for (const screen of ["home", "find", "offers", "active", "calendar", "profile"]) {
        await gotoScreen(cpage, screen);
        const { failures, checked } = await auditDom(cpage, { width: 1366, signedIn: true, route: "contractor/" + screen });
        routesSeen.push("contractor/" + screen + "@1366x650/" + theme);
        totalChecked += checked;
        failures.forEach((f) => allFailures.push(Object.assign({ page: "contractor/" + screen, size: "1366x650", mode: theme }, f)));
      }
      await cpage.close();

      const opage = await browser.newPage({ viewport: { width: 1366, height: 650 } });
      await opage.addInitScript((mode) => {
        try { localStorage.setItem("strata-color-mode", mode); } catch (e) { /* ignore */ }
      }, theme);
      await signInDemo(opage, server.base, DEMO_OWNER);
      await gotoScreen(opage, "home");
      const { failures: ofail, checked: ochk } = await auditDom(opage, { width: 1366, signedIn: true, route: "owner/home" });
      routesSeen.push("owner/home@1366x650/" + theme);
      totalChecked += ochk;
      ofail.forEach((f) => allFailures.push(Object.assign({ page: "owner/home", size: "1366x650", mode: theme }, f)));
      await opage.close();
    }

    const reportLines = allFailures.map((f) =>
      [f.page, f.size, f.mode, f.label, f.kind, f.detail].join(" | ")
    );
    fs.writeFileSync(artifactDir + "/r2n-design-audit-failures.txt", reportLines.join("\n") + "\n", "utf8");
    fs.writeFileSync(artifactDir + "/r2n-design-audit-routes.json", JSON.stringify({ routes: routesSeen, elementsChecked: totalChecked, failureCount: allFailures.length }, null, 2));

    if (allFailures.length) {
      console.error("Design audit failures (" + allFailures.length + "):\n" + reportLines.slice(0, 40).join("\n"));
    }
    assert.equal(allFailures.length, 0, allFailures.length + " design issues; first: " + (reportLines[0] || "none"));
    assert.ok(totalChecked > 500, "elements checked " + totalChecked);
  } finally {
    await browser.close();
    await server.close();
  }
});