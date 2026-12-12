import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { startApp } from "./helpers.js";
import { DEMO_MANAGER, DEMO_CONTRACTOR, DEMO_OWNER } from "../src/demo-seed.js";

const BRAND_YELLOW = { r: 255, g: 201, b: 60 };
const BRAND_INK = { r: 16, g: 36, b: 29 };
const VIEWPORTS = [
  { width: 1920, height: 780, name: "1920x780" },
  { width: 1536, height: 730, name: "1536x730" },
  { width: 1366, height: 650, name: "1366x650" },
  { width: 1280, height: 620, name: "1280x620" },
  { width: 1024, height: 768, name: "1024x768" },
  { width: 390, height: 844, name: "390x844" }
];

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

async function auditPixels(page, ctx, screenshotB64) {
  await page.evaluate(() => {
    if (window.__strata && window.__strata.measureAppStack) window.__strata.measureAppStack();
  });
  return page.evaluate(
    async ({ dataUrl, meta, scrollY }) => {
      const failures = [];
      let checked = 0;
      if (scrollY) window.scrollTo(0, scrollY);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

      const img = new Image();
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = reject;
        img.src = dataUrl;
      });
      const canvas = document.createElement("canvas");
      canvas.width = img.width;
      canvas.height = img.height;
      const cctx = canvas.getContext("2d", { willReadFrequently: true });
      cctx.drawImage(img, 0, 0);
      const dpr = img.width / window.innerWidth;

      function relLum({ r, g, b }) {
        const lin = [r, g, b].map((v) => {
          const c = v / 255;
          return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
      }
      function contrast(a, b) {
        const l1 = relLum(a);
        const l2 = relLum(b);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      }
      function px(x, y) {
        const ix = Math.min(canvas.width - 1, Math.max(0, Math.round(x * dpr)));
        const iy = Math.min(canvas.height - 1, Math.max(0, Math.round(y * dpr)));
        const d = cctx.getImageData(ix, iy, 1, 1).data;
        return { r: d[0], g: d[1], b: d[2], a: d[3] };
      }
      function sampleRect(r, sx, sy, sw, sh) {
        const colors = [];
        for (let yy = 0; yy < sh; yy++) {
          for (let xx = 0; xx < sw; xx++) {
            const x = r.left + sx + (sw <= 1 ? 0 : (xx / (sw - 1)) * Math.max(0, r.width - sx * 2));
            const y = r.top + sy + (sh <= 1 ? 0 : (yy / (sh - 1)) * Math.max(0, r.height - sy * 2));
            const p = px(x, y);
            if (p.a < 16) continue;
            colors.push(p);
          }
        }
        return colors;
      }
      function darkestLightest(colors) {
        let dark = colors[0];
        let light = colors[0];
        let darkL = relLum(dark);
        let lightL = relLum(light);
        for (const c of colors) {
          const l = relLum(c);
          if (l < darkL) {
            dark = c;
            darkL = l;
          }
          if (l > lightL) {
            light = c;
            lightL = l;
          }
        }
        return { dark, light };
      }
      function visible(el) {
        if (!el || el.closest("[hidden]")) return false;
        const s = getComputedStyle(el);
        if (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 1 && r.height > 1;
      }
      function sel(el) {
        const cls = (el.className && typeof el.className === "string") ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".") : "";
        return el.tagName.toLowerCase() + cls;
      }
      function isYellowBtn(el) {
        if (el.classList.contains("auth-segment-tab") && el.classList.contains("is-active")) return true;
        if (el.classList.contains("page-shell-primary")) return true;
        if (el.classList.contains("btn-primary") && el.getAttribute("data-act") === "convert-report") return true;
        if (el.classList.contains("btn-primary") && el.classList.contains("request-bar") && el.getAttribute("data-act") === "new-request") return true;
        if (el.classList.contains("btn-primary") && el.closest(".auth-form-card")) return true;
        return false;
      }
      function isFilledYellow(el) {
        const bg = parseRgbStr(getComputedStyle(el).backgroundColor);
        return bg && rgbClose(bg, { r: 255, g: 201, b: 60 }, 18);
      }
      function rgbToHsl({ r, g, b }) {
        const rn = r / 255;
        const gn = g / 255;
        const bn = b / 255;
        const max = Math.max(rn, gn, bn);
        const min = Math.min(rn, gn, bn);
        let h = 0;
        let s = 0;
        const l = (max + min) / 2;
        if (max !== min) {
          const d = max - min;
          s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
          switch (max) {
            case rn: h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6; break;
            case gn: h = ((bn - rn) / d + 2) / 6; break;
            default: h = ((rn - gn) / d + 4) / 6;
          }
        }
        return { h: h * 360, s: s * 100, l: l * 100 };
      }

      function parseRgbStr(str) {
        const m = String(str || "").match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
        return m ? { r: +m[1], g: +m[2], b: +m[3] } : null;
      }
      function effBg(el) {
        let node = el;
        while (node && node.nodeType === 1) {
          const bg = parseRgbStr(getComputedStyle(node).backgroundColor);
          const bc = getComputedStyle(node).backgroundColor;
          if (bg && !bc.includes("rgba(0, 0, 0, 0)")) return bg;
          node = node.parentElement;
        }
        return { r: 255, g: 255, b: 255 };
      }
      function lineTextContrast(r) {
        const midY = r.top + r.height / 2;
        const line = [];
        for (let i = 0; i < 14; i++) {
          const x = r.left + 2 + ((Math.max(4, r.width) - 4) * i) / 13;
          line.push(px(x, midY));
        }
        const corners = [
          px(r.left + 2, r.top + 2),
          px(r.right - 2, r.top + 2),
          px(r.left + 2, r.bottom - 2),
          px(r.right - 2, r.bottom - 2)
        ];
        const bg = { r: 0, g: 0, b: 0 };
        corners.forEach((c) => { bg.r += c.r / 4; bg.g += c.g / 4; bg.b += c.b / 4; });
        bg.r = Math.round(bg.r); bg.g = Math.round(bg.g); bg.b = Math.round(bg.b);
        let best = 1;
        for (const s of line) best = Math.max(best, contrast(s, bg));
        return best;
      }
      function rgbClose(a, b, tol) {
        return Math.abs(a.r - b.r) <= tol && Math.abs(a.g - b.g) <= tol && Math.abs(a.b - b.b) <= tol;
      }

      const root = document.querySelector("#main") || document.body;
      const themeDark = document.documentElement.getAttribute("data-theme") === "dark";
      const targets = root.querySelectorAll(
        "button, a.btn, input:not([type=hidden]), select, textarea, .chip, .tile, .stat, article.card, .notice-card, .page-shell-title, .tile-name, .tab-label, .empty-title, .diary-filter-tab, .person-card h2"
      );

      for (const el of targets) {
        if (!visible(el)) continue;
        if (el.closest(".chloe-panel, .chloe-drawer, .notices-backdrop, svg, .sr, .password-wrap input")) continue;
        checked++;
        const label = sel(el);
        const st = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) continue;

        if (el.classList.contains("today")) continue;
        const yellow = isYellowBtn(el);
        const needText = yellow ? 7 : 4.5;
        const fg = parseRgbStr(st.color);
        const bg = effBg(el);
        let textRatio = fg ? contrast(fg, bg) : 21;
        const pixelRatio = lineTextContrast(r);
        textRatio = Math.max(textRatio, pixelRatio);
        if (textRatio < needText - 0.35) {
          failures.push({ kind: "text-contrast", label, detail: textRatio.toFixed(2) + ":1" });
        }

        const isControl = el.matches("button, input, select, textarea, .chip, .tile, .stat") ||
          (el.tagName === "A" && el.classList.contains("btn"));
        const isCard = el.classList.contains("card") && !el.classList.contains("notice-card");
        const bw = parseFloat(st.borderTopWidth) || 0;
        const skipBorder = el.classList.contains("btn-ghost") || el.classList.contains("notice-warn") ||
          el.classList.contains("diary-filter-tab");
        if ((isControl || isCard) && bw >= 0.5 && !skipBorder && !yellow) {
          const outsidePts = [
            px(r.left + r.width / 2, Math.max(0, r.top - 3)),
            px(r.left + r.width / 2, Math.min(window.innerHeight - 1, r.bottom + 3)),
            px(Math.max(0, r.left - 3), r.top + r.height / 2),
            px(Math.min(window.innerWidth - 1, r.right + 3), r.top + r.height / 2)
          ];
          const surround = { r: 0, g: 0, b: 0 };
          outsidePts.forEach((p) => { surround.r += p.r / 4; surround.g += p.g / 4; surround.b += p.b / 4; });
          surround.r = Math.round(surround.r); surround.g = Math.round(surround.g); surround.b = Math.round(surround.b);
          const bc = parseRgbStr(st.borderTopColor);
          const pageBg = effBg(document.querySelector(".shell .main") || document.body);
          const cardBg = parseRgbStr(getComputedStyle(document.documentElement).getPropertyValue("--card-bg")) ||
            { r: 255, g: 255, b: 255 };
          const borderDiff = bc ? Math.max(contrast(bc, surround), contrast(bc, pageBg), contrast(bc, cardBg)) : 1;
          const needBorder = (isCard || el.classList.contains("notice-card")) ? 1.6 : 3;
          if (borderDiff < needBorder - 0.12) {
            failures.push({ kind: "border-contrast", label, detail: borderDiff.toFixed(2) + ":1" });
          }
        }

        if (themeDark) {
          if (st.backgroundImage && st.backgroundImage !== "none") {
            const ok = el.closest(".hero-photo, .photo-banner, .brand");
            if (!ok) failures.push({ kind: "dark-gradient", label, detail: "bg-image" });
          }
          if ((st.letterSpacing || "normal") !== "normal" && parseFloat(st.letterSpacing) < 0 &&
            el.matches(".rail button, .tabbar button, .tile, .card, p, .chip")) {
            failures.push({ kind: "dark-letter", label, detail: st.letterSpacing });
          }
          if (st.textShadow && st.textShadow !== "none") failures.push({ kind: "dark-shadow", label, detail: "text-shadow" });
          const fw = parseInt(st.fontWeight, 10) || 400;
          if (el.matches(".diary-filter-tab") && fw > 500) {
            failures.push({ kind: "dark-weight", label, detail: String(fw) });
          }
          if (el.matches(".page-shell-hint, p.small") && fw > 400) {
            failures.push({ kind: "dark-weight", label, detail: String(fw) });
          }
        }
      }

      if (themeDark) {
        const pageBg = getComputedStyle(document.body).backgroundColor;
        const shellBg = getComputedStyle(document.querySelector(".shell") || document.body).backgroundImage;
        if (shellBg && shellBg !== "none") {
          failures.push({ kind: "dark-page-gradient", label: "shell", detail: "gradient" });
        }
      }

      const bigEls = [...document.querySelectorAll("button, a.btn, .tile, .stat, .request-bar, .chip, div, section")].filter((el) => {
        if (!visible(el)) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 60 || r.height < 28) return false;
        const bg = getComputedStyle(el).backgroundColor;
        const m = bg.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
        if (!m) return false;
        const hsl = rgbToHsl({ r: +m[1], g: +m[2], b: +m[3] });
        return hsl.h >= 38 && hsl.h <= 52 && hsl.s > 60 && hsl.l > 45;
      });
      for (const el of bigEls) {
        const ok = isYellowBtn(el) || (el.classList.contains("btn-yellow") && isFilledYellow(el));
        const st = getComputedStyle(el);
        if (!ok) {
          const bg = parseRgbStr(st.backgroundColor);
          if (!(bg && rgbClose(bg, { r: 255, g: 201, b: 60 }, 12))) {
            failures.push({ kind: "stray-yellow", label: sel(el), detail: st.backgroundColor });
          }
        }
        else if (!(el.classList.contains("auth-segment-tab") && el.classList.contains("is-active"))) {
          const bg = parseRgbStr(st.backgroundColor);
          if (!bg || !rgbClose(bg, { r: 255, g: 201, b: 60 }, 25) || st.backgroundImage !== "none") {
            failures.push({ kind: "yellow-spec", label: sel(el), detail: st.backgroundColor + " " + st.backgroundImage });
          }
        }
      }

      const titles = [];
      const topTitle = document.querySelector(".topbar .top-title");
      if (topTitle && visible(topTitle)) titles.push((topTitle.textContent || "").trim());
      for (const h of document.querySelectorAll(".page-shell-title, #main h1")) {
        if (visible(h)) titles.push((h.textContent || "").trim());
      }
      const seen = new Set();
      for (const t of titles) {
        if (!t) continue;
        if (seen.has(t)) failures.push({ kind: "dup-title", label: t, detail: "twice" });
        seen.add(t);
      }

      const primary = document.querySelector(".page-shell-head .page-shell-primary");
      const wide = document.querySelector(".page-shell--wide") || document.querySelector(".page-shell");
      if (primary && visible(primary) && wide && meta.width >= 720) {
        const pr = primary.getBoundingClientRect();
        const wr = wide.getBoundingClientRect();
        if (Math.abs(pr.right - wr.right) > 1) {
          failures.push({ kind: "header-align", label: "primary", detail: "right " + pr.right + " vs " + wr.right });
        }
        if (pr.width < 119 || pr.width > 221) {
          failures.push({ kind: "header-width", label: "primary", detail: String(Math.round(pr.width)) + "px" });
        }
      }

      if (meta.width >= 1366 && meta.signedIn) {
        const dock = document.querySelector(".diary--dock");
        const head = document.querySelector(".page-shell-head")
          || document.querySelector(".home-layout .hero h1")
          || document.querySelector(".home-layout .home-request-row");
        if (dock && visible(dock) && head) {
          const dr = dock.getBoundingClientRect();
          const hr = head.getBoundingClientRect();
          if ((!meta.scrollY || meta.scrollY < 48) && Math.abs(dr.top - hr.top) > 8) {
            failures.push({ kind: "dock-top", label: "dock", detail: "top " + Math.round(dr.top) + " vs head " + Math.round(hr.top) });
          }
          const targetBottom = window.innerHeight - 16;
          if (Math.abs(dr.bottom - targetBottom) > 3) {
            failures.push({ kind: "dock-bottom", label: "dock", detail: "bottom " + Math.round(dr.bottom) });
          }
          const h2 = dock.querySelector(".diary-panel-head h2");
          const add = dock.querySelector(".diary-add-btn");
          if (h2) {
            const tr = h2.getBoundingClientRect();
            if (tr.top < dr.top - 1 || tr.bottom > dr.bottom + 1) failures.push({ kind: "dock-head", label: "h2", detail: "clipped" });
          }
          if (add) {
            const ar = add.getBoundingClientRect();
            const maxBottom = Math.min(dr.bottom, window.innerHeight - 16);
            const over = ar.bottom - maxBottom;
            const underTop = dr.top - ar.top;
            if (over > 18 || underTop > 8) {
              failures.push({ kind: "dock-add", label: "add", detail: "clipped by " + Math.round(over) + "px" });
            }
          }
        }
      }

      for (const card of document.querySelectorAll("article.card")) {
        if (!visible(card)) continue;
        const st = getComputedStyle(card);
        const pl = parseFloat(st.paddingLeft) || 0;
        if (pl < 15.5) failures.push({ kind: "card-padding", label: sel(card), detail: pl + "px" });
      }

      const authShell = document.querySelector(".shell.auth-shell");
      const yellowPrimaries = [...document.querySelectorAll("button, a.btn")].filter((el) => visible(el) && isYellowBtn(el) && isFilledYellow(el));
      if (authShell) {
        if (yellowPrimaries.length > 2) {
          failures.push({ kind: "yellow-count", label: "auth", detail: String(yellowPrimaries.length) });
        }
      } else if (yellowPrimaries.length > 1) {
        failures.push({ kind: "yellow-count", label: meta.route || "page", detail: String(yellowPrimaries.length) });
      }
      yellowPrimaries.forEach((el) => {
        const st = getComputedStyle(el);
        const bg = parseRgbStr(st.backgroundColor);
        if (!bg || !rgbClose(bg, { r: 255, g: 201, b: 60 }, 8) || st.backgroundImage !== "none") {
          failures.push({ kind: "yellow-exact", label: sel(el), detail: (st.backgroundColor || "") + " " + st.backgroundImage });
        }
      });

      return { failures, checked };
    },
    { dataUrl: "data:image/png;base64," + screenshotB64, meta: ctx, scrollY: ctx.scrollY || 0 }
  );
}

const SCROLL_CHECK_ROUTES = new Set(["manager/home", "manager/jobs", "manager/help", "manager/reports"]);

async function runRoute(page, ctx, artifactDir, saveShot) {
  const png = saveShot
    ? await page.screenshot({ path: artifactDir + "/" + saveShot + ".png", type: "png" })
    : await page.screenshot({ type: "png" });
  let { failures, checked } = await auditPixels(page, ctx, png.toString("base64"));
  failures.forEach((f) => Object.assign(f, { route: ctx.route, size: ctx.size, mode: ctx.mode, scroll: 0 }));
  const doScroll = ctx.width >= 1366 && ctx.signedIn && SCROLL_CHECK_ROUTES.has(ctx.route);
  if (doScroll) {
    await page.evaluate(() => window.scrollTo(0, 600));
    await page.evaluate(() => {
      if (window.__strata && window.__strata.measureAppStack) window.__strata.measureAppStack();
    });
    const png2 = await page.screenshot({ type: "png" });
    const r2 = await auditPixels(page, Object.assign({}, ctx, { scrollY: 600 }), png2.toString("base64"));
    checked += r2.checked;
    r2.failures.forEach((f) => Object.assign(f, { route: ctx.route, size: ctx.size, mode: ctx.mode, scroll: 600 }));
    failures = failures.concat(r2.failures);
    await page.evaluate(() => window.scrollTo(0, 0));
  }
  return { failures, checked };
}

test("TaskSpeck R2o design pixel audit — screenshots and pixel checks", { timeout: 900_000 }, async () => {
  const { chromium } = await import("playwright");
  const server = await startApp({ demoMode: true });
  const browser = await chromium.launch();
  const artifactDir = "/opt/cursor/artifacts";
  fs.mkdirSync(artifactDir, { recursive: true });
  const allFailures = [];
  let totalChecked = 0;

  const flushReport = () => {
    const reportLines = allFailures.map((f) =>
      [f.route, f.size, f.mode, f.scroll, f.label, f.kind, f.detail].join(" | ")
    );
    fs.writeFileSync(artifactDir + "/r2o-pixel-audit-failures.txt", reportLines.join("\n") + "\n", "utf8");
    fs.writeFileSync(artifactDir + "/r2o-pixel-audit-summary.json", JSON.stringify({
      elementsChecked: totalChecked,
      failureCount: allFailures.length
    }, null, 2));
    return reportLines;
  };

  try {
    for (const theme of ["light", "dark"]) {
      for (const vp of VIEWPORTS) {
        const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height } });
        await page.addInitScript((mode) => {
          try { localStorage.setItem("strata-color-mode", mode); } catch (e) { /* ignore */ }
        }, theme);

        await page.goto(server.base + "/");
        await page.click('.auth-segment-tab[data-screen="register"]', { force: true });
        let r = await runRoute(page, { width: vp.width, signedIn: false, route: "register", size: vp.name, mode: theme }, artifactDir, null);
        totalChecked += r.checked;
        allFailures.push(...r.failures);

        await page.click('.auth-segment-tab[data-screen="signin"]', { force: true });
        r = await runRoute(page, { width: vp.width, signedIn: false, route: "signin", size: vp.name, mode: theme }, artifactDir, null);
        totalChecked += r.checked;
        allFailures.push(...r.failures);

        await signInDemo(page, server.base, DEMO_MANAGER);
        for (const screen of ["home", "jobs", "buildings", "contractors", "calendar", "profile"]) {
          await gotoScreen(page, screen);
          r = await runRoute(page, { width: vp.width, signedIn: true, route: "manager/" + screen, size: vp.name, mode: theme }, artifactDir, null);
          totalChecked += r.checked;
          allFailures.push(...r.failures);
        }
        await gotoScreen(page, "home");
        await page.click('[data-act="open-reports"]');
        await waitScreen(page, "reports");
        r = await runRoute(page, { width: vp.width, signedIn: true, route: "manager/reports", size: vp.name, mode: theme }, artifactDir, null);
        totalChecked += r.checked;
        allFailures.push(...r.failures);

        await page.evaluate(() => window.__strata.pushNav("help", {}, "Help and support"));
        await waitScreen(page, "help");
        r = await runRoute(page, { width: vp.width, signedIn: true, route: "manager/help", size: vp.name, mode: theme }, artifactDir, null);
        totalChecked += r.checked;
        allFailures.push(...r.failures);

        await page.close();
      }

      const cpage = await browser.newPage({ viewport: { width: 1366, height: 650 } });
      await cpage.addInitScript((mode) => {
        try { localStorage.setItem("strata-color-mode", mode); } catch (e) { /* ignore */ }
      }, theme);
      await signInDemo(cpage, server.base, DEMO_CONTRACTOR);
      for (const screen of ["home", "find", "offers", "active", "calendar", "profile"]) {
        await gotoScreen(cpage, screen);
        const r = await runRoute(cpage, { width: 1366, signedIn: true, route: "contractor/" + screen, size: "1366x650", mode: theme }, artifactDir, null);
        totalChecked += r.checked;
        allFailures.push(...r.failures);
      }
      await cpage.close();

      const opage = await browser.newPage({ viewport: { width: 1366, height: 650 } });
      await opage.addInitScript((mode) => {
        try { localStorage.setItem("strata-color-mode", mode); } catch (e) { /* ignore */ }
      }, theme);
      await signInDemo(opage, server.base, DEMO_OWNER);
      await gotoScreen(opage, "home");
      const or = await runRoute(opage, { width: 1366, signedIn: true, route: "owner/home", size: "1366x650", mode: theme }, artifactDir, null);
      totalChecked += or.checked;
      allFailures.push(...or.failures);
      await opage.close();
    }

    const authPage = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await authPage.goto(server.base + "/");
    let authScroll = await authPage.evaluate(() => document.documentElement.scrollHeight > document.documentElement.clientHeight + 1);
    assert.ok(!authScroll, "sign-in scrolls at 1280x720");
    await authPage.click('.auth-segment-tab[data-screen="register"]');
    authScroll = await authPage.evaluate(() => document.documentElement.scrollHeight > document.documentElement.clientHeight + 1);
    assert.ok(!authScroll, "register scrolls at 1280x720");
    await authPage.close();

    const reportLines = flushReport();

    if (allFailures.length) {
      console.error("Pixel audit failures (" + allFailures.length + "):\n" + reportLines.slice(0, 30).join("\n"));
    }
    assert.equal(allFailures.length, 0, allFailures.length + " pixel issues; see r2o-pixel-audit-failures.txt");
    assert.ok(totalChecked > 400, "elements checked " + totalChecked);
  } finally {
    try { flushReport(); } catch (e) { /* ignore */ }
    try { await browser.close(); } catch (e) { /* ignore */ }
    try { await server.close(); } catch (e) { /* ignore */ }
  }
});