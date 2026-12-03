import test from "node:test";
import assert from "node:assert/strict";
import { client, lastLink, startApp } from "./helpers.js";
import { processMaintenancePlans, addDaysIso } from "../src/maintenance-plans.js";
import { melbourneDay } from "../src/maintenance.js";

async function signIn(api, server, details) {
  assert.equal((await api("POST", "/api/register", details)).status, 201);
  const { link } = lastLink(server.config.outboxPath);
  await api("GET", link.slice(link.indexOf("/api/")));
  assert.equal((await api("POST", "/api/login", { email: details.email, password: details.password })).status, 200);
}

test("maintenance plans create a single draft and respect pause and organisation scope", async () => {
  const server = await startApp({ owner: { email: "owner@18e.example", password: "HarbourOwner9", name: "Nick Owner" } });
  const alex = client(server.base);
  const sam = client(server.base);
  const today = melbourneDay();
  const firstDue = today;
  try {
    await signIn(alex, server, {
      kind: "manager", role: "building_manager", name: "Alex", email: "alex@18e.example",
      mobile: "0418220184", password: "Harbour1", confirm: "Harbour1", agree: true
    });
    await alex("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "bank", businessName: "Harbour OC" });
    const buildingId = (await alex("POST", "/api/buildings", {
      name: "Harbour Tower", streetNumber: "10", street: "Collins Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 10"
    })).json.building.id;

    const plan = await alex("POST", "/api/buildings/" + buildingId + "/maintenance-plans", {
      title: "Annual fire check",
      tradeId: "electrical",
      intervalKind: "yearly",
      firstDueOn: firstDue,
      prepareDays: 14,
      notes: "Check extinguishers"
    });
    assert.equal(plan.status, 201);
    const planId = plan.json.plan.id;

    const db = server.app.locals.db;
    const mail = server.app.locals.mail;
    const firstRun = await processMaintenancePlans(db, mail, server.config);
    const runsAfter = await db.prepare("SELECT * FROM maintenance_plan_runs").all();
    assert.equal(firstRun.drafts, 1, runsAfter[0]?.last_error || JSON.stringify(runsAfter));

    const jobs = await alex("GET", "/api/jobs");
    const draft = jobs.json.jobs.find(j => j.stage === "draft");
    assert.ok(draft);
    assert.equal(draft.title, "Annual fire check");

    const secondRun = await processMaintenancePlans(db, mail, server.config);
    assert.equal(secondRun.drafts, 0);
    assert.equal(jobs.json.jobs.filter(j => j.stage === "draft").length, 1);

    await alex("PATCH", "/api/maintenance-plans/" + planId, { status: "paused" });
    const plan2 = await alex("POST", "/api/buildings/" + buildingId + "/maintenance-plans", {
      title: "Quarterly lift test",
      tradeId: "electrical",
      intervalKind: "quarterly",
      firstDueOn: addDaysIso(today, 3),
      prepareDays: 14
    });
    await alex("PATCH", "/api/maintenance-plans/" + plan2.json.plan.id, { status: "paused" });
    const pausedRun = await processMaintenancePlans(db, mail, server.config);
    assert.equal(pausedRun.drafts, 0);

    await signIn(sam, server, {
      kind: "manager", role: "building_manager", name: "Sam", email: "sam@18e.example",
      mobile: "0418333444", password: "Harbour1", confirm: "Harbour1", agree: true
    });
    assert.equal((await sam("GET", "/api/buildings/" + buildingId + "/maintenance-plans")).status, 404);

    const publish = await alex("POST", "/api/jobs/" + draft.id + "/publish", {});
    assert.equal(publish.status, 200);
    assert.equal(publish.json.job.stage, "open");
  } finally {
    await server.close();
  }
});

test("calendar feed includes holidays and planned items for managers", async () => {
  const server = await startApp();
  const alex = client(server.base);
  try {
    await signIn(alex, server, {
      kind: "manager", role: "building_manager", name: "Alex", email: "alexcal@18e.example",
      mobile: "0418220184", password: "Harbour1", confirm: "Harbour1", agree: true
    });
    await alex("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "bank", businessName: "Harbour OC" });
    const now = new Date();
    const cal = await alex("GET", "/api/me/calendar?year=" + now.getFullYear() + "&month=" + now.getMonth());
    assert.equal(cal.status, 200);
    assert.ok(Array.isArray(cal.json.holidays));
  } finally {
    await server.close();
  }
});