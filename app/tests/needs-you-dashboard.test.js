import test from "node:test";
import assert from "node:assert/strict";
import { client, dayOffset, lastLink, startApp } from "./helpers.js";

const managerBody = {
  kind: "manager", role: "building_manager", name: "Alex Nguyen", email: "alex@harbour.example",
  mobile: "0418220184", password: "Harbour1", confirm: "Harbour1", agree: true
};
const otherManagerBody = {
  kind: "manager", role: "building_manager", name: "Jordan Hale", email: "jordan@other.example",
  mobile: "0418220199", password: "Harbour1", confirm: "Harbour1", agree: true
};
const plumberBody = {
  kind: "contractor", name: "Sam Okonkwo", businessName: "Sam Plumbing", email: "sam@plumbing.example",
  mobile: "0400222333", password: "Pipes123", confirm: "Pipes123", agree: true
};

async function signIn(api, server, details) {
  assert.equal((await api("POST", "/api/register", details)).status, 201);
  const { link } = lastLink(server.config.outboxPath);
  await api("GET", link.slice(link.indexOf("/api/")));
  assert.equal((await api("POST", "/api/login", { email: details.email, password: details.password })).status, 200);
}

test("needs-you counts quotes waiting and hides other organisations", async () => {
  const server = await startApp({ securityGate: true });
  const manager = client(server.base);
  const other = client(server.base);
  const plumber = client(server.base);
  try {
    await signIn(manager, server, managerBody);
    await manager("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "card", businessName: "Harbour View OC" });
    const building = await manager("POST", "/api/buildings", {
      name: "Harbour View", streetNumber: "42", street: "Collins Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 1"
    });

    await signIn(other, server, otherManagerBody);
    await other("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "card", businessName: "Other OC" });
    await other("POST", "/api/buildings", {
      name: "Other Towers", streetNumber: "1", street: "Main Road", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 2"
    });

    await signIn(plumber, server, plumberBody);
    await plumber("PATCH", "/api/me/work", { trades: ["plumbing"], basePostcode: "3000" });

    const job = await manager("POST", "/api/jobs", { buildingId: building.json.building.id, title: "Leak", area: "Kitchen", tradeId: "plumbing" });
    await plumber("POST", "/api/jobs/" + job.json.job.id + "/quotes", {
      price: 300, scope: ["Washer"], date: dayOffset(4), time: "09:00", depositType: "none"
    });

    const counts = await manager("GET", "/api/needs-you");
    assert.equal(counts.status, 200);
    assert.equal(counts.json.counters.quotesWaiting.count, 1);

    const isolated = await other("GET", "/api/needs-you");
    assert.equal(isolated.json.counters.quotesWaiting.count, 0);
  } finally {
    await server.close();
  }
});

test("contractors see open quote requests they have not answered", async () => {
  const server = await startApp({ securityGate: true });
  const manager = client(server.base);
  const plumber = client(server.base);
  try {
    await signIn(manager, server, managerBody);
    await manager("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "card", businessName: "Harbour View OC" });
    const building = await manager("POST", "/api/buildings", {
      name: "Harbour View", streetNumber: "42", street: "Collins Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 1"
    });
    await manager("POST", "/api/jobs", { buildingId: building.json.building.id, title: "Tap", area: "Bathroom", tradeId: "plumbing" });
    await manager("POST", "/api/jobs", { buildingId: building.json.building.id, title: "Light", area: "Lobby", tradeId: "electrical" });

    await signIn(plumber, server, plumberBody);
    await plumber("PATCH", "/api/me/work", { trades: ["plumbing"], basePostcode: "3000" });
    const dash = await plumber("GET", "/api/needs-you");
    assert.equal(dash.status, 200);
    assert.equal(dash.json.counters.quoteRequests.count, 1);
  } finally {
    await server.close();
  }
});

test("platform owner cannot open needs-you", async () => {
  const server = await startApp({
    securityGate: true,
    owner: { email: "owner@taskspeck.example", password: "HarbourOwner9", name: "Nick Owner" }
  });
  const owner = client(server.base);
  try {
    assert.equal((await owner("POST", "/api/login", { email: "owner@taskspeck.example", password: "HarbourOwner9" })).status, 200);
    const res = await owner("GET", "/api/needs-you");
    assert.equal(res.status, 403);
  } finally {
    await server.close();
  }
});