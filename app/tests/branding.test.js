import test from "node:test";
import assert from "node:assert/strict";
import { APP_NAME, APP_SUBTITLE } from "../src/branding.js";
import { startApp } from "./helpers.js";

test("branding lives in one settings module and is exposed to clients", async () => {
  assert.equal(APP_NAME, "TaskSpeck Strata");
  assert.equal(APP_SUBTITLE, "Maintenance Management");
  const server = await startApp();
  try {
    const health = await (await fetch(server.base + "/api/health")).json();
    assert.equal(health.appName, APP_NAME);
    assert.equal(health.appSubtitle, APP_SUBTITLE);
    const brandingJs = await (await fetch(server.base + "/branding.js")).text();
    assert.match(brandingJs, new RegExp(APP_NAME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    const sw = await (await fetch(server.base + "/sw.js")).text();
    assert.match(sw, new RegExp(APP_NAME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.doesNotMatch(sw, /__APP_NAME__/);
  } finally {
    await server.close();
  }
});