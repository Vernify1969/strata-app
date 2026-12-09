import test from "node:test";
import assert from "node:assert/strict";
import { startApp } from "./helpers.js";

test("the server serves the existing front end and the account script", async () => {
  const server = await startApp();
  try {
    const page = await fetch(server.base + "/");
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.match(html, /roboto-400\.woff2/);
    assert.match(html, /var\(--font-sans\)/);
    assert.match(html, /design-tokens\.css/);
    assert.match(html, /New request/);
    assert.match(html, /Notices and updates/);
    assert.match(html, /Finish your profile/);
    assert.match(html, /Jobs need you/);
    assert.match(html, /diary-pinned/);
    assert.match(html, /Notices and updates on this job/);
    assert.match(html, /Filter notices/);
    assert.match(html, /This job/);
    assert.match(html, /notice-filter/);
    assert.doesNotMatch(html, /<div class="dash">/);
    assert.match(html, /src="\/wire\.js"/);
    assert.match(html, /class="tab sign-out-tab" type="button" data-act="sign-out"/);
    assert.match(html, /tab-label">Sign out</);
    assert.match(html, /Choose a demo user/);
    assert.match(html, /Select a user/);
    assert.match(html, /auth-demo-user/);
    assert.match(html, /auth-segment/);
    assert.match(html, /auth-page-footer/);
    assert.match(html, /DEMO ONLY, REMOVE BEFORE LAUNCH/);
    assert.match(html, /Mina Costa \(Building manager\)/);
    assert.match(html, /Sam Okonkwo \(Contractor\)/);
    assert.match(html, /src="\/branding\.js"/);
    assert.match(html, /function appName\(\)/);
    assert.match(html, /\.shell\.auth-shell/);
    assert.match(html, /data-form="signin"/);
    assert.match(html, /class="stack auth-card"/);
    assert.match(html, /auth-split/);
    assert.match(html, /auth-form-card/);
    assert.match(html, /password-toggle/);
    assert.match(html, /list-head/);
    assert.match(html, /data-act="mode"/);
    assert.match(html, /emergency-bar/);
    assert.doesNotMatch(html, /data-act="theme" aria-label="Look/);
    assert.doesNotMatch(html, /See the map/);
    const pageRes = await fetch(server.base + "/branding.js");
    assert.match(await pageRes.text(), /TaskSpeck Strata/);
    const wire = await fetch(server.base + "/wire.js");
    assert.equal(wire.status, 200);
    assert.match(await wire.text(), /\/api\/register/);
  } finally {
    await server.close();
  }
});
