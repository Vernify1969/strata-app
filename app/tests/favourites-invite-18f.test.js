import test from "node:test";
import assert from "node:assert/strict";
import { client, lastLink, startApp } from "./helpers.js";

const managerBody = {
  kind: "manager", role: "building_manager", name: "Alex Nguyen", email: "alex@18f.example",
  mobile: "0418220184", password: "Harbour1", confirm: "Harbour1", agree: true
};
const plumberBody = {
  kind: "contractor", name: "Sam Okonkwo", businessName: "Sam Plumbing", email: "sam@18f.example",
  mobile: "0400222333", password: "Pipes123", confirm: "Pipes123", agree: true
};

async function signIn(api, server, details) {
  assert.equal((await api("POST", "/api/register", details)).status, 201);
  const { link } = lastLink(server.config.outboxPath);
  await api("GET", link.slice(link.indexOf("/api/")));
  assert.equal((await api("POST", "/api/login", { email: details.email, password: details.password })).status, 200);
}

async function managerReady(api) {
  await api("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "bank", businessName: "Harbour OC" });
}

test("favourites stay private per organisation and quotes lock invited fee", async () => {
  const server = await startApp({
    securityGate: true,
    owner: { email: "owner@18f.example", password: "HarbourOwner9", name: "Nick Owner" }
  });
  const mgrA = client(server.base);
  const mgrB = client(server.base);
  const plumber = client(server.base);
  const owner = client(server.base);
  try {
    await signIn(mgrA, server, { ...managerBody, email: "mgra@18f.example" });
    await managerReady(mgrA);
    await signIn(mgrB, server, { ...managerBody, email: "mgrb@18f.example" });
    await managerReady(mgrB);
    await signIn(plumber, server, plumberBody);
    await plumber("PATCH", "/api/me/work", { trades: ["plumbing"], basePostcode: "3000" });

    const me = await plumber("GET", "/api/me");
    const plumberId = me.json.user.id;

    const invite = await mgrA("POST", "/api/me/contractor-invitations", {
      name: "Sam Okonkwo",
      email: "sam@18f.example",
      tradeId: "plumbing",
      buildingId: ""
    });
    assert.equal(invite.status, 201);
    const inviteMail = lastLink(server.config.outboxPath);
    const inviteToken = new URL(inviteMail.link).searchParams.get("invite");
    assert.ok(inviteToken);
    const accepted = await plumber("POST", "/api/contractor-invitations/accept", { token: inviteToken });
    assert.equal(accepted.status, 200);

    assert.equal((await owner("POST", "/api/login", { email: "owner@18f.example", password: "HarbourOwner9" })).status, 200);
  await owner("PATCH", "/api/owner/settings", { invitedCommissionPercent: 12 });

    const fav = await mgrA("PUT", "/api/me/contractor-favourites/" + plumberId, {
      favourite: true,
      note: "Reliable on Sundays"
    });
    assert.equal(fav.status, 200);
    const listA = await mgrA("GET", "/api/me/contractor-favourites");
    assert.ok(listA.json.favourites[plumberId]);

    const listB = await mgrB("GET", "/api/me/contractor-favourites");
    assert.equal(Object.keys(listB.json.favourites || {}).length, 0);

    const buildingId = (await mgrA("POST", "/api/buildings", {
      name: "Harbour Tower", streetNumber: "1", street: "Flinders", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 1"
    })).json.building.id;
    await mgrA("PATCH", "/api/buildings/" + buildingId, { tier1: 999, tier2: 4999, tier3: 30000, q1: 1, q2: 2, q3: 3 });

    const job = await mgrA("POST", "/api/jobs", {
      buildingId,
      title: "Tap repair",
      area: "Level 1",
      tradeId: "plumbing",
      instructions: "Leaking tap",
      urgency: "standard",
      notifyFavourites: true
    });
    assert.equal(job.status, 201);

    const quote = await plumber("POST", "/api/jobs/" + job.json.job.id + "/quotes", {
      price: 200,
      scope: ["Replace washer"],
      date: "2099-06-01",
      depositType: "none"
    });
    assert.equal(quote.status, 201);
    assert.equal(quote.json.commissionPercent, 12);

    const approve = await mgrA("POST", "/api/jobs/" + job.json.job.id + "/approve", { quoteId: quote.json.quoteId });
    assert.equal(approve.status, 200);
    assert.equal(approve.json.commissionPercent, 12);

    const dup = await mgrA("POST", "/api/me/contractor-invitations", {
      name: "Sam Okonkwo",
      email: "sam@18f.example",
      tradeId: "plumbing"
    });
    assert.equal(dup.status, 400);
  } finally {
    await server.close();
  }
});