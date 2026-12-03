import test from "node:test";
import assert from "node:assert/strict";
import { client, lastLink, startApp } from "./helpers.js";
import { buildingAssetCode } from "../src/assets.js";

async function signIn(api, server, details) {
  assert.equal((await api("POST", "/api/register", details)).status, 201);
  const { link } = lastLink(server.config.outboxPath);
  await api("GET", link.slice(link.indexOf("/api/")));
  assert.equal((await api("POST", "/api/login", { email: details.email, password: details.password })).status, 200);
}

test("building asset codes are derived predictably", () => {
  assert.equal(buildingAssetCode("Harbour View Apartments", ""), "HARVIE");
  assert.equal(buildingAssetCode("Chapel Shop", "CD"), "CD");
});

test("locations and assets stay scoped; jobs work without an asset", async () => {
  const server = await startApp({ owner: { email: "owner@18d.example", password: "HarbourOwner9", name: "Nick Owner" } });
  const alex = client(server.base);
  const pat = client(server.base);
  const owner = client(server.base);
  try {
    assert.equal((await owner("POST", "/api/login", { email: "owner@18d.example", password: "HarbourOwner9" })).status, 200);
    assert.equal((await owner("PATCH", "/api/owner/settings", { assetsEnabledProperty: false })).status, 200);

    await signIn(alex, server, {
      kind: "manager", role: "building_manager", name: "Alex", email: "alex@18d.example",
      mobile: "0418220184", password: "Harbour1", confirm: "Harbour1", agree: true
    });
    await alex("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "bank", businessName: "Harbour OC" });
    const created = await alex("POST", "/api/buildings", {
      name: "Tower One", streetNumber: "1", street: "Collins Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 1"
    });
    const buildingId = created.json.building.id;
    const loc = await alex("POST", "/api/buildings/" + buildingId + "/locations", { name: "Plant room" });
    assert.equal(loc.status, 201);
    const locationId = loc.json.location.id;

    const asset = await alex("POST", "/api/buildings/" + buildingId + "/assets", { name: "Pump A", locationId });
    assert.equal(asset.status, 201);
    assert.match(asset.json.asset.assetNumber, /-/);
    const assetId = asset.json.asset.id;

    const asset2 = await alex("POST", "/api/buildings/" + buildingId + "/assets", { name: "Pump B", assetNumber: "TOWER-0099" });
    assert.equal(asset2.status, 201);
    assert.equal(asset2.json.asset.assetNumber, "TOWER-0099");

    const duplicate = await alex("POST", "/api/buildings/" + buildingId + "/assets", { name: "Pump C", assetNumber: "TOWER-0099" });
    assert.equal(duplicate.status, 400);

    await signIn(pat, server, {
      kind: "manager", role: "property_manager", name: "Pat", email: "pat@18d.example",
      mobile: "0418333000", password: "Harbour1", confirm: "Harbour1", agree: true
    });
    assert.equal((await pat("GET", "/api/buildings/" + buildingId + "/assets")).status, 404);
    assert.equal((await pat("GET", "/api/assets/" + assetId)).status, 403);

    const noAsset = await alex("POST", "/api/jobs", {
      buildingId, title: "General repair", area: "Lobby", tradeId: "plumbing", locationId
    });
    assert.equal(noAsset.status, 201);

    const withAsset = await alex("POST", "/api/jobs", {
      buildingId, title: "Pump service", area: "Plant room", tradeId: "plumbing", locationId, assetId
    });
    assert.equal(withAsset.status, 201);
    const quick = await alex("POST", "/api/jobs", {
      buildingId, title: "New chiller", area: "Roof", tradeId: "electrical", assetName: "Rooftop chiller"
    });
    assert.equal(quick.status, 201);

    const history = await alex("GET", "/api/assets/" + assetId + "/history");
    assert.equal(history.status, 200);
    assert.ok(history.json.history.length >= 1);

    assert.equal(withAsset.json.job.assetId, assetId);
    const mgrView = await alex("GET", "/api/jobs/" + withAsset.json.job.id);
    assert.equal(mgrView.json.job.assetId, assetId);
    assert.equal(mgrView.json.job.asset?.name, "Pump A");

    await alex("PATCH", "/api/buildings/" + buildingId + "/locations/" + locationId, { archived: true });
    const archived = await alex("GET", "/api/buildings/" + buildingId + "/locations");
    assert.equal(archived.json.locations.some(row => row.id === locationId && row.archived), true);
  } finally {
    await server.close();
  }
});