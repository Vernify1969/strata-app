import test from "node:test";
import assert from "node:assert/strict";
import { hashPassword } from "../src/passwords.js";
import { client, lastLink, startApp } from "./helpers.js";

const managerBody = {
  kind: "manager",
  role: "building_manager",
  name: "Alex Nguyen",
  email: "alex@harbour.example",
  mobile: "0418220184",
  password: "Harbour1",
  confirm: "Harbour1",
  agree: true
};

async function verified(api, server, details = managerBody) {
  assert.equal((await api("POST", "/api/register", details)).status, 201);
  const { link } = lastLink(server.config.outboxPath);
  await api("GET", link.slice(link.indexOf("/api/")));
  assert.equal((await api("POST", "/api/login", { email: details.email, password: details.password })).status, 200);
  return details;
}

test("a legacy plaintext password hash cannot sign in", async () => {
  const server = await startApp();
  const api = client(server.base);
  try {
    const details = await verified(api, server);
    server.app.locals.db.prepare("UPDATE users SET password_hash = ? WHERE email = ?").run("plaintext-wrong", details.email);
    const bad = await api("POST", "/api/login", { email: details.email, password: details.password });
    assert.equal(bad.status, 401);
    server.app.locals.db.prepare("UPDATE users SET password_hash = ? WHERE email = ?").run(await hashPassword(details.password), details.email);
    const good = await api("POST", "/api/login", { email: details.email, password: details.password });
    assert.equal(good.status, 200);
  } finally {
    await server.close();
  }
});

test("changing the password signs out every other session", async () => {
  const server = await startApp();
  const phone = client(server.base);
  const pc = client(server.base);
  try {
    const details = await verified(pc, server);
    assert.equal((await phone("POST", "/api/login", { email: details.email, password: details.password, keep: true })).status, 200);
    assert.equal((await pc("POST", "/api/login", { email: details.email, password: details.password, keep: true })).status, 200);
    assert.equal(server.app.locals.db.prepare("SELECT COUNT(*) AS n FROM sessions").get().n, 3);
  const changed = await pc("POST", "/api/change-password", { current: details.password, password: "Harbour9", confirm: "Harbour9" });
    assert.equal(changed.status, 200);
    assert.match(changed.json.message, /other device/i);
    assert.equal((await phone("GET", "/api/me")).status, 401);
    assert.equal((await pc("GET", "/api/me")).status, 200);
    assert.equal(server.app.locals.db.prepare("SELECT COUNT(*) AS n FROM sessions").get().n, 1);
  } finally {
    await server.close();
  }
});

test("a contractor cannot start a payment on another organisation's job", async () => {
  const server = await startApp({ securityGate: true });
  const alex = client(server.base);
  const sam = client(server.base);
  const plumber = client(server.base);
  try {
    await verified(alex, server);
    await alex("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "bank", businessName: "Harbour OC" });
    const building = await alex("POST", "/api/buildings", {
      name: "Harbour View", streetNumber: "42", street: "Collins Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 1"
    });
    await alex("PATCH", "/api/buildings/" + building.json.building.id, { tier1: 999, tier2: 4999, tier3: 30000, q1: 1, q2: 2, q3: 3 });
    const job = await alex("POST", "/api/jobs", { buildingId: building.json.building.id, title: "Tap", area: "Kitchen", tradeId: "plumbing" });
    await verified(sam, server, { ...managerBody, email: "other@harbour.example", name: "Other Org" });
    assert.equal((await plumber("POST", "/api/register", {
      kind: "contractor", name: "Sam Plumber", businessName: "Sam Plumbing", email: "sam@plumbing.example",
      mobile: "0400222333", password: "Pipes123", confirm: "Pipes123", agree: true
    })).status, 201);
    const link = lastLink(server.config.outboxPath).link;
    await plumber("GET", link.slice(link.indexOf("/api/")));
    assert.equal((await plumber("POST", "/api/login", { email: "sam@plumbing.example", password: "Pipes123" })).status, 200);
    const pay = await plumber("POST", "/api/jobs/" + job.json.job.id + "/payments", { idempotencyKey: "break-in-1" });
    assert.ok([403, 404].includes(pay.status));
    const peek = await sam("GET", "/api/jobs/" + job.json.job.id);
    assert.equal(peek.status, 404);
  } finally {
    await server.close();
  }
});

test("an oversize evidence upload is refused", async () => {
  const server = await startApp();
  const alex = client(server.base);
  const plumber = client(server.base);
  try {
    await verified(alex, server);
    await alex("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "bank", businessName: "Harbour OC" });
    const building = await alex("POST", "/api/buildings", {
      name: "Harbour View", streetNumber: "42", street: "Collins Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 1"
    });
    await alex("PATCH", "/api/buildings/" + building.json.building.id, { tier1: 999, tier2: 4999, tier3: 30000, q1: 1, q2: 2, q3: 3, captureM: 150 });
    const job = await alex("POST", "/api/jobs", { buildingId: building.json.building.id, title: "Tap", area: "Kitchen", tradeId: "plumbing" });
    assert.equal((await plumber("POST", "/api/register", {
      kind: "contractor", name: "Sam Plumber", businessName: "Sam Plumbing", email: "sam@plumbing.example",
      mobile: "0400222333", password: "Pipes123", confirm: "Pipes123", agree: true
    })).status, 201);
    const link = lastLink(server.config.outboxPath).link;
    await plumber("GET", link.slice(link.indexOf("/api/")));
    await plumber("POST", "/api/login", { email: "sam@plumbing.example", password: "Pipes123" });
    await plumber("PATCH", "/api/me/work", { trades: ["plumbing"], basePostcode: "3000" });
    const quote = await plumber("POST", "/api/jobs/" + job.json.job.id + "/quotes", {
      price: 400, scope: ["Replace the washer"], date: "2026-12-10", time: "09:00", depositType: "none"
    });
    assert.equal((await alex("POST", "/api/jobs/" + job.json.job.id + "/approve", { quoteId: quote.json.quoteId })).status, 200);
    const coords = server.app.locals.db.prepare("SELECT lat, lng FROM buildings WHERE id = ?").get(building.json.building.id);
    await plumber("POST", "/api/jobs/" + job.json.job.id + "/arrival", { status: "arrived", lat: coords.lat, lng: coords.lng });
    await plumber("POST", "/api/jobs/" + job.json.job.id + "/safety", { answers: ["yes", "yes", "yes", "yes", "yes"] });
    await plumber("POST", "/api/jobs/" + job.json.job.id + "/start", {});
    const big = "data:image/png;base64," + "A".repeat(12 * 1024 * 1024);
    const huge = await plumber("POST", "/api/jobs/" + job.json.job.id + "/evidence", { stage: "before", kind: "photo", lat: coords.lat, lng: coords.lng, data: big });
    assert.ok([400, 413].includes(huge.status));
    if (huge.json) assert.match(String(huge.json.error || ""), /too large|too big|not accepted/i);
  } finally {
    await server.close();
  }
});

test("register and forgot-password are rate limited from one address", async () => {
  const server = await startApp();
  const api = client(server.base);
  try {
    for (let n = 0; n < 20; n += 1) {
      await api("POST", "/api/register", { ...managerBody, email: `person${n}@harbour.example` });
    }
    const blocked = await api("POST", "/api/register", { ...managerBody, email: "blocked@harbour.example" });
    assert.equal(blocked.status, 429);
    for (let n = 0; n < 10; n += 1) {
      await api("POST", "/api/forgot-password", { email: `who${n}@harbour.example` });
    }
    const forgot = await api("POST", "/api/forgot-password", { email: "last@harbour.example" });
    assert.equal(forgot.status, 429);
  } finally {
    await server.close();
  }
});

test("health and cron responses never echo configured secrets", async () => {
  const server = await startApp({ cronSecret: "cron-test-secret-9f3a" });
  try {
    const health = await (await fetch(server.base + "/api/health")).json();
    const blob = JSON.stringify(health);
    assert.equal(blob.includes("cron-test"), false);
    assert.equal(blob.includes("password"), false);
    const open = await fetch(server.base + "/api/cron/run", { method: "POST" });
    assert.equal(open.status, 401);
    const wrong = await fetch(server.base + "/api/cron/run", {
      method: "POST",
      headers: { authorization: "Bearer wrong" }
    });
    assert.equal(wrong.status, 401);
    const body = await wrong.text();
    assert.equal(body.includes("cron-test"), false);
    const ok = await fetch(server.base + "/api/cron/run", {
      method: "POST",
      headers: { authorization: "Bearer cron-test-secret-9f3a" }
    });
    assert.equal(ok.status, 200);
  } finally {
    await server.close();
  }
});