import fs from "node:fs";
import { chromium } from "playwright";
import { startApp } from "../tests/helpers.js";
import { DEMO_MANAGER } from "../src/demo-seed.js";

const ART = "/opt/cursor/artifacts";
const shots = [
  { name: "home", go: async (p) => p.evaluate(() => window.__strata.goTab("home")) },
  { name: "jobs", go: async (p) => p.evaluate(() => window.__strata.goTab("jobs")) },
  { name: "buildings", go: async (p) => p.evaluate(() => window.__strata.goTab("buildings")) },
  { name: "contractors", go: async (p) => p.evaluate(() => window.__strata.goTab("contractors")) },
  { name: "reports", go: async (p) => { await p.evaluate(() => window.__strata.goTab("home")); await p.click('[data-act="open-reports"]'); } },
  { name: "help", go: async (p) => p.evaluate(() => window.__strata.pushNav("help", {}, "Help")) },
  { name: "profile", go: async (p) => p.evaluate(() => window.__strata.goTab("profile")) },
  { name: "signin", auth: true, go: async (p) => { await p.goto(p.url().split("#")[0]); await p.click('.auth-segment-tab[data-screen="signin"]'); } },
  { name: "register", auth: true, go: async (p) => { await p.goto(p.url().split("#")[0]); await p.click('.auth-segment-tab[data-screen="register"]'); } }
];

async function signIn(page, base) {
  await page.goto(base + "/");
  await page.fill("#f-auth-email", DEMO_MANAGER.email);
  await page.fill("#f-auth-password", DEMO_MANAGER.password);
  await page.click('button[data-act="auth-signin"]');
  await page.waitForSelector(".shell:not(.auth-shell)");
}

const server = await startApp({ demoMode: true });
const browser = await chromium.launch();
fs.mkdirSync(ART, { recursive: true });

for (const theme of ["light", "dark"]) {
  for (const vp of [{ w: 1366, h: 650, tag: "1366x650" }, { w: 390, h: 844, tag: "390x844" }]) {
  for (const s of shots) {
    const page = await browser.newPage({ viewport: { width: vp.w, height: vp.h } });
    await page.addInitScript((mode) => { try { localStorage.setItem("strata-color-mode", mode); } catch (e) {} }, theme);
    if (s.auth) {
      await page.goto(server.base + "/");
    } else {
      await signIn(page, server.base);
    }
    await s.go(page);
    await page.waitForTimeout(400);
    await page.evaluate(() => { if (window.__strata?.measureAppStack) window.__strata.measureAppStack(); });
    await page.screenshot({ path: `${ART}/r2o-${s.name}-${vp.tag}-${theme}.png` });
    await page.close();
  }
  }
}

const drawerPage = await browser.newPage({ viewport: { width: 1280, height: 620 } });
await signIn(drawerPage, server.base);
await drawerPage.click('[data-act="notices-open"]', { force: true });
await drawerPage.waitForSelector(".diary--drawer.is-open");
await drawerPage.screenshot({ path: `${ART}/r2o-drawer-1280x620-light.png` });
await drawerPage.close();

const drawerMob = await browser.newPage({ viewport: { width: 390, height: 844 } });
await drawerMob.addInitScript(() => { try { localStorage.setItem("strata-color-mode", "light"); } catch (e) {} });
await signIn(drawerMob, server.base);
await drawerMob.click('[data-act="notices-open"]', { force: true });
await drawerMob.waitForSelector(".diary--drawer.is-open");
await drawerMob.screenshot({ path: `${ART}/r2o-drawer-390x844-light.png` });
await drawerMob.close();

await browser.close();
await server.close();
console.log("screenshots saved to", ART);