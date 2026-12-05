import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { DEMO_OWNER, DEMO_MANAGER } from "../src/demo-seed.js";
import { cleanDesignTheme } from "../src/payments.js";
import { client, startApp } from "./helpers.js";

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
    assert.match(tokens, /--rail-active-bg:\s*#e1eee7/i);
    assert.match(tokens, /--accent-bar:\s*#0b6b4f/i);
    const page = await (await fetch(server.base + "/")).text();
    assert.doesNotMatch(page, /fonts\.googleapis\.com/);
    assert.match(page, /Roboto/);
    assert.match(page, /design-tokens\.css/);
    assert.match(page, /data-look="taskspeck"/);
    assert.match(page, /TaskSpeck/);
    assert.match(page, /height: 360px/);
    assert.match(page, /height: 220px/);
    assert.match(page, /Try a look/);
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