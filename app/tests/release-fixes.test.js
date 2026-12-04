import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEMO_OWNER, ownerSetupProblem } from "../src/demo-seed.js";
import { catchUpMaintenance } from "../src/maintenance.js";
import { saveObject, readObject } from "../src/storage.js";
import { client, lastLink, startApp } from "./helpers.js";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function manager(extra = {}) {
  return {
    kind: "manager",
    role: "building_manager",
    name: "Alex Nguyen",
    email: "alex@harbour.example",
    mobile: "0418220184",
    password: "Harbour1",
    confirm: "Harbour1",
    agree: true,
    ...extra
  };
}

async function signIn(api, server, details = manager()) {
  assert.equal((await api("POST", "/api/register", details)).status, 201);
  const { link } = lastLink(server.config.outboxPath);
  assert.equal((await api("GET", link.slice(link.indexOf("/api/")))).status, 302);
  assert.equal((await api("POST", "/api/login", { email: details.email, password: details.password })).status, 200);
}

test("the buildings API sends tiersConfirmed and the page uses it", async () => {
  const server = await startApp();
  const api = client(server.base);
  try {
    await signIn(api, server);
    await api("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "card", businessName: "Harbour View OC" });
    const created = await api("POST", "/api/buildings", {
      name: "Harbour View", streetNumber: "42", street: "Collins Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 1"
    });
    assert.equal(created.json.building.tiersConfirmed, false);
    const saved = await api("PATCH", "/api/buildings/" + created.json.building.id, {
      tier1: 999, tier2: 4999, tier3: 30000, q1: 1, q2: 2, q3: 3
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.building.tiersConfirmed, true);
    assert.equal(saved.json.building.tier1, 999);
    const list = await api("GET", "/api/buildings");
    assert.equal(list.json.buildings[0].tiersConfirmed, true);
    const page = await (await fetch(server.base + "/")).text();
    assert.match(page, /b\.tiersConfirmed/);
    const wire = await (await fetch(server.base + "/wire.js")).text();
    assert.match(wire, /tiersConfirmed: !!item\.tiersConfirmed/);
    assert.match(wire, /building\.tiersConfirmed = !!res\.json\.building\.tiersConfirmed/);
  } finally {
    await server.close();
  }
});

test("sign-in and the other main forms submit when Enter is pressed", async () => {
  const server = await startApp();
  try {
    const page = await (await fetch(server.base + "/")).text();
    assert.match(page, /data-form="signin"/);
    assert.match(page, /type="submit" data-act="auth-signin"/);
    assert.match(page, /data-form="register"/);
    assert.match(page, /type="submit" data-act="auth-register"/);
    assert.match(page, /data-form="forgot"/);
    assert.match(page, /data-form="reset"/);
    assert.match(page, /data-form="password"/);
    assert.match(page, /data-form="notice"/);
    assert.match(page, /data-form="offer"/);
    assert.match(page, /data-form="building"/);
    assert.match(page, /addEventListener\("submit"/);
  } finally {
    await server.close();
  }
});

test("unknown files and unknown API routes are 404, and app routes stay on the page", async () => {
  const server = await startApp();
  try {
    const robots = await fetch(server.base + "/robots.txt");
    const robotText = await robots.text();
    assert.equal(robots.status, 200);
    assert.match(robots.headers.get("content-type") || "", /text\/plain/);
    assert.match(robotText, /User-agent: \*/);
    assert.doesNotMatch(robotText, /<!DOCTYPE html>/i);
    const missing = await fetch(server.base + "/not-a-page.txt");
    assert.equal(missing.status, 404);
    assert.doesNotMatch(await missing.text(), /<!DOCTYPE html>/i);
    const api = await fetch(server.base + "/api/does-not-exist");
    assert.equal(api.status, 404);
    assert.match((await api.json()).error, /not available/);
    const post = await fetch(server.base + "/api/no-such-route", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(post.status, 404);
    const appRoute = await fetch(server.base + "/buildings");
    assert.equal(appRoute.status, 200);
    assert.match(await appRoute.text(), /Plus Jakarta Sans/);
  } finally {
    await server.close();
  }
});

test("invoice and evidence uploads accept more than 1 MB", async () => {
  const server = await startApp();
  try {
    const big = "a".repeat(1_200_000);
    const headers = { "content-type": "application/json", "x-requested-with": "StrataApp" };
    const login = await fetch(server.base + "/api/login", {
      method: "POST", headers, body: JSON.stringify({ email: "a@b.co", password: big })
    });
    assert.equal(login.status, 413);
    const evidence = await fetch(server.base + "/api/jobs/job-1/evidence", {
      method: "POST", headers, body: JSON.stringify({ stage: "before", kind: "photo", data: big })
    });
    assert.notEqual(evidence.status, 413);
    const invoice = await fetch(server.base + "/api/jobs/job-1/invoice-file", {
      method: "POST", headers, body: JSON.stringify({ number: "INV-1", amount: 10, data: big })
    });
    assert.notEqual(invoice.status, 413);
  } finally {
    await server.close();
  }
});

test("the daily check catches up missed days, and the cron endpoint is guarded", async () => {
  const open = await startApp();
  try {
    const refused = await fetch(open.base + "/api/cron/run", { method: "POST", headers: { authorization: "Bearer guess" } });
    assert.equal(refused.status, 401);
    assert.equal(JSON.stringify(await refused.json()).includes("guess"), false);
  } finally {
    await open.close();
  }

  const server = await startApp({ cronSecret: "cron-test-secret" });
  const api = client(server.base);
  try {
    const missing = await fetch(server.base + "/api/cron/run", { method: "POST" });
    assert.equal(missing.status, 401);
    const wrong = await fetch(server.base + "/api/cron/run", {
      method: "POST", headers: { "x-cron-secret": "nope" }
    });
    assert.equal(wrong.status, 401);
    await signIn(api, server);
    await api("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "card", businessName: "Harbour View OC" });
    const building = await api("POST", "/api/buildings", {
      name: "Harbour View", streetNumber: "42", street: "Collins Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 1"
    });
    assert.equal((await api("PATCH", "/api/buildings/" + building.json.building.id, {
      tier1: 999, tier2: 4999, tier3: 30000, q1: 1, q2: 2, q3: 3
    })).status, 200);
    const job = await api("POST", "/api/jobs", {
      buildingId: building.json.building.id, title: "Tap", area: "Kitchen", tradeId: "plumbing"
    });
    assert.equal((await api("PATCH", "/api/me/report-schedule", { schedule: "monthly" })).status, 200);
    const db = server.app.locals.db;
    const jobRow = db.prepare("SELECT created_by FROM jobs WHERE id = ?").get(job.json.job.id);
    db.prepare(`UPDATE jobs SET stage = 'review0', review_ends_at = '2026-11-15T00:00:00.000Z',
      awarded_quote_id = 'fixture-quote', contractor_user_id = ?, approved_cents = 10000 WHERE id = ?`).run(jobRow.created_by, job.json.job.id);
    db.prepare("UPDATE platform_settings SET maintenance_ran_on = '2026-11-30' WHERE id = 'main'").run();
    const caught = await catchUpMaintenance(db, server.app.locals.mail, server.config, new Date("2026-12-02T03:00:00.000Z"));
    assert.deepEqual(caught.days, ["2026-12-01", "2026-12-02"]);
    assert.equal(caught.results[0].reports, 1);
    assert.equal(caught.results[1].reports, 0);
    assert.equal(db.prepare("SELECT stage FROM jobs WHERE id = ?").get(job.json.job.id).stage, "released");
    const ran = await fetch(server.base + "/api/cron/run", {
      method: "POST",
      headers: { authorization: "Bearer cron-test-secret" }
    });
    const body = await ran.json();
    assert.equal(ran.status, 200);
    assert.equal(body.ok, true);
    assert.equal(JSON.stringify(body).includes("cron-test-secret"), false);
    assert.ok(body.days.includes(db.prepare("SELECT maintenance_ran_on AS day FROM platform_settings WHERE id = 'main'").get().day));
  } finally {
    await server.close();
  }
});

test("a failed sign-in locks that email on that network only", async () => {
  const server = await startApp();
  const home = client(server.base, { "x-forwarded-for": "203.0.113.10" });
  const stranger = client(server.base, { "x-forwarded-for": "203.0.113.44" });
  const sameNetwork = client(server.base, { "x-forwarded-for": "203.0.113.44" });
  try {
    await signIn(home, server);
    for (let i = 0; i < 5; i += 1) {
      const wrong = await stranger("POST", "/api/login", { email: "alex@harbour.example", password: "nope1234" });
      assert.equal([401, 429].includes(wrong.status), true);
    }
    const lockedThere = await stranger("POST", "/api/login", { email: "alex@harbour.example", password: "Harbour1" });
    assert.equal(lockedThere.status, 429);
    const stillOpen = await home("POST", "/api/login", { email: "alex@harbour.example", password: "Harbour1" });
    assert.equal(stillOpen.status, 200);
    const otherEmail = await sameNetwork("POST", "/api/login", { email: "nobody@harbour.example", password: "Harbour1" });
    assert.equal(otherEmail.status, 401);
    for (let i = 0; i < 20; i += 1) {
      await sameNetwork("POST", "/api/login", { email: "spray" + i + "@harbour.example", password: "nope1234" });
    }
    const network = await sameNetwork("POST", "/api/login", { email: "fresh@harbour.example", password: "nope1234" });
    assert.equal(network.status, 429);
    assert.match(network.json.error, /this network/);
    const elsewhere = await home("POST", "/api/login", { email: "alex@harbour.example", password: "Harbour1" });
    assert.equal(elsewhere.status, 200);
  } finally {
    await server.close();
  }
});

test("the published demo owner exists only in demo mode", async () => {
  assert.match(ownerSetupProblem({ demoMode: false, owner: { email: "", password: "" } }), /OWNER_EMAIL/);
  assert.match(ownerSetupProblem({ demoMode: false, owner: { email: "a@b.co", password: DEMO_OWNER.password } }), /published demo/);
  assert.equal(ownerSetupProblem({ demoMode: true, owner: { email: "", password: "" } }), "");
  assert.equal(ownerSetupProblem({ demoMode: false, owner: { email: "owner@real.example", password: "HarbourOwner9" } }).includes(DEMO_OWNER.password), false);

  const demo = await startApp({ demoMode: true });
  try {
    const signed = await client(demo.base)("POST", "/api/login", { email: DEMO_OWNER.email, password: DEMO_OWNER.password });
    assert.equal(signed.status, 200);
  } finally {
    await demo.close();
  }

  await assert.rejects(() => startApp({
    owner: { email: DEMO_OWNER.email, password: DEMO_OWNER.password, name: "Nick Owner" }
  }), /published demo/);

  const plain = await startApp();
  try {
    assert.equal(plain.app.locals.db.prepare("SELECT id FROM users WHERE email = ?").get(DEMO_OWNER.email), undefined);
  } finally {
    await plain.close();
  }

  const real = await startApp({ owner: { email: "owner@real.example", password: "HarbourOwner9", name: "Nina Owner" } });
  try {
    const signed = await client(real.base)("POST", "/api/login", { email: "owner@real.example", password: "HarbourOwner9" });
    assert.equal(signed.status, 200);
    assert.equal(signed.json.user.role, "platform_owner");
  } finally {
    await real.close();
  }
});

test("a server without demo mode does not boot on the published owner", async () => {
  const missing = await runServer({ DEMO_MODE: "0", OWNER_EMAIL: "", OWNER_PASSWORD: "" });
  assert.equal(missing.code, 1);
  assert.match(missing.output, /OWNER_EMAIL/);
  assert.equal(missing.output.includes(DEMO_OWNER.password), false);
  const published = await runServer({
    DEMO_MODE: "0",
    OWNER_EMAIL: DEMO_OWNER.email,
    OWNER_PASSWORD: DEMO_OWNER.password
  });
  assert.equal(published.code, 1);
  assert.match(published.output, /published demo/);
  assert.equal(published.output.includes(DEMO_OWNER.password), false);
});

test("the storage adapter stores and reads through a mock", async () => {
  const store = new Map();
  const seen = [];
  const config = {
    root: "/tmp/strata-storage-test",
    databasePath: "/tmp/strata-storage-test/strata.db",
    storageClient: {
      async put(key, bytes, type) {
        seen.push({ key, type, bytes: Buffer.from(bytes) });
        store.set(key, Buffer.from(bytes));
      },
      async get(key) {
        return store.get(key) || null;
      }
    }
  };
  const saved = await saveObject(config, "photo", "invoice-1", Buffer.from("invoice-bytes"), "application/pdf");
  assert.equal(saved.where, "s3");
  assert.equal(saved.key, "photo/invoice-1");
  assert.equal(seen[0].type, "application/pdf");
  const back = await readObject(config, "photo", "invoice-1");
  assert.equal(Buffer.from(back).toString(), "invoice-bytes");
  const localDir = fs.mkdtempSync(path.join("/tmp", "strata-local-"));
  const local = await saveObject({
    root: localDir,
    databasePath: path.join(localDir, "strata.db"),
    documentsPath: path.join(localDir, "documents"),
    s3: {}
  }, "document", "licence.pdf", Buffer.from("%PDF"), "application/pdf");
  assert.equal(local.where, "local");
  assert.equal((await readObject({
    root: localDir,
    databasePath: path.join(localDir, "strata.db"),
    documentsPath: path.join(localDir, "documents"),
    s3: {}
  }, "document", "licence.pdf")).toString(), "%PDF");
});

function runServer(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/server.js"], {
      cwd: appRoot,
      env: { ...process.env, PORT: "0", ...env },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ code: null, output });
    }, 4000);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}
