import test from "node:test";
import assert from "node:assert/strict";
import { clampJobInsuranceMillions, jobInsuranceFromParts } from "../src/job-insurance.js";
import { client, dayOffset, lastLink, startApp } from "./helpers.js";

test("job insurance floor is the platform minimum, then building or job can raise it", () => {
  const job = { payload: JSON.stringify({}) };
  const building = { min_insurance_millions: null };
  assert.equal(jobInsuranceFromParts(5, job, building), 5);

  assert.equal(jobInsuranceFromParts(5, { payload: JSON.stringify({ insurance: 20 }) }, building), 20);
  assert.equal(jobInsuranceFromParts(5, { payload: JSON.stringify({ insurance: 3 }) }, building), 5);
  assert.equal(jobInsuranceFromParts(10, { payload: JSON.stringify({ insurance: 8 }) }, building), 10);
  assert.equal(jobInsuranceFromParts(5, job, { min_insurance_millions: 15 }), 15);
  assert.equal(jobInsuranceFromParts(5, { payload: JSON.stringify({ insurance: 20 }) }, { min_insurance_millions: 15 }), 20);
});

test("posted jobs store at least the platform minimum insurance requirement", async () => {
  const server = await startApp({
    securityGate: true,
    owner: { email: "owner@taskspeck.example", password: "HarbourOwner9", name: "Nick Owner" }
  });
  const manager = client(server.base);
  const managerBody = {
    kind: "manager", role: "building_manager", name: "Alex Nguyen", email: "alex@harbour.example",
    mobile: "0418220184", password: "Harbour1", confirm: "Harbour1", agree: true
  };
  try {
    assert.equal((await manager("POST", "/api/register", managerBody)).status, 201);
    const { link } = lastLink(server.config.outboxPath);
    await manager("GET", link.slice(link.indexOf("/api/")));
    assert.equal((await manager("POST", "/api/login", { email: managerBody.email, password: managerBody.password })).status, 200);
    await manager("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "card", businessName: "Harbour View OC" });
    const building = await manager("POST", "/api/buildings", {
      name: "Harbour View", streetNumber: "42", street: "Collins Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 1"
    });
    const defaultJob = await manager("POST", "/api/jobs", {
      buildingId: building.json.building.id, title: "Tap", area: "Bath", tradeId: "plumbing"
    });
    assert.equal(defaultJob.json.job.insuranceMillions, 5);

    const low = await manager("POST", "/api/jobs", {
      buildingId: building.json.building.id, title: "Low", area: "Bath", tradeId: "plumbing", insurance: 2
    });
    assert.equal(low.json.job.insuranceMillions, 5);

    const high = await manager("POST", "/api/jobs", {
      buildingId: building.json.building.id, title: "High", area: "Bath", tradeId: "plumbing", insurance: 20
    });
    assert.equal(high.json.job.insuranceMillions, 20);
  } finally {
    await server.close();
  }
});

test("health exposes the platform minimum cover for the app", async () => {
  const server = await startApp();
  try {
    const res = await fetch(server.base + "/api/health");
    const json = await res.json();
    assert.equal(json.minCoverMillions, 5);
  } finally {
    await server.close();
  }
});