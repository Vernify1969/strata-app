import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { client, lastLink, startApp } from "./helpers.js";
import { ASSET_PHOTO_MAX_BYTES, buildingAssetCode } from "../src/assets.js";
import { EVIDENCE_MAX_BYTES } from "../src/evidence-media.js";

const TINY_JPEG = "data:image/jpeg;base64," + Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");

function hugeJpegDataUrl() {
  const body = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(EVIDENCE_MAX_BYTES + 1, 0xab), Buffer.from([0xff, 0xd9])]);
  return "data:image/jpeg;base64," + body.toString("base64");
}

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

test("equipment photos use secure storage with an 8 MB limit; contractors only on their own job", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strata-18d-photo-"));
  const server = await startApp({ root: dir, databasePath: path.join(dir, "strata.db"), outboxPath: path.join(dir, "outbox.jsonl") });
  const alex = client(server.base);
  const sam = client(server.base);
  const pat = client(server.base);
  try {
    await signIn(alex, server, {
      kind: "manager", role: "building_manager", name: "Alex", email: "alex18dphoto@18d.example",
      mobile: "0418220184", password: "Harbour1", confirm: "Harbour1", agree: true
    });
    await alex("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "bank", businessName: "Harbour OC" });
    const building = (await alex("POST", "/api/buildings", {
      name: "Tower Two", streetNumber: "2", street: "Collins Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 2"
    })).json.building;
    assert.equal((await alex("PATCH", "/api/buildings/" + building.id, { tier1: 999, tier2: 4999, tier3: 30000, q1: 1, q2: 2, q3: 3 })).status, 200);
    const assetId = (await alex("POST", "/api/buildings/" + building.id + "/assets", { name: "Lift motor" })).json.asset.id;

    const updated = await alex("PATCH", "/api/assets/" + assetId, {
      make: "Otis", model: "Gen3", serialNumber: "SN-44", warrantyExpiresOn: "2028-06-01"
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.json.asset.make, "Otis");
    assert.equal(updated.json.asset.warrantyExpiresOn, "2028-06-01");

    const oversize = await alex("POST", "/api/assets/" + assetId + "/photos", { data: hugeJpegDataUrl() });
    assert.ok(oversize.status === 400 || oversize.status === 413, "oversize upload rejected");
    assert.equal(ASSET_PHOTO_MAX_BYTES, EVIDENCE_MAX_BYTES);

    const uploaded = await alex("POST", "/api/assets/" + assetId + "/photos", { data: TINY_JPEG, filename: "motor.jpg" });
    assert.equal(uploaded.status, 201);
    const detail = await alex("GET", "/api/assets/" + assetId);
    assert.equal(detail.json.photos.length, 1);
    const photoId = detail.json.photos[0].id;

    const posted = await alex("POST", "/api/jobs", {
      buildingId: building.id, title: "Lift service", area: "Lift well", tradeId: "electrical", assetId
    });
    const jobId = posted.json.job.id;

    await signIn(sam, server, {
      kind: "contractor", name: "Sam", businessName: "Sam Electric", email: "sam18dphoto@18d.example",
      mobile: "0400222333", password: "Pipes123", confirm: "Pipes123", agree: true
    });
    await sam("PATCH", "/api/me/work", { trades: ["electrical"], basePostcode: "3000" });
    const quote = await sam("POST", "/api/jobs/" + jobId + "/quotes", {
      price: 420, scope: ["Service motor"], date: "2026-12-10", time: "10:00", depositType: "none"
    });
    assert.equal((await alex("POST", "/api/jobs/" + jobId + "/approve", { quoteId: quote.json.quoteId })).status, 200);

    await signIn(pat, server, {
      kind: "contractor", name: "Pat", businessName: "Pat Electric", email: "pat18dphoto@18d.example",
      mobile: "0400333444", password: "Pipes123", confirm: "Pipes123", agree: true
    });
    await pat("PATCH", "/api/me/work", { trades: ["electrical"], basePostcode: "3000" });

    assert.equal((await sam("GET", "/api/assets/" + assetId)).status, 404);
    assert.equal((await pat("GET", "/api/assets/" + assetId)).status, 404);

    const list = await sam("GET", "/api/jobs/" + jobId + "/equipment-photos");
    assert.equal(list.status, 200);
    assert.equal(list.json.photos.length, 1);

    const file = await sam("GET", "/api/jobs/" + jobId + "/equipment-photos/" + photoId);
    assert.equal(file.status, 200);

    assert.equal((await pat("GET", "/api/jobs/" + jobId + "/equipment-photos")).status, 404);

    const jobView = await sam("GET", "/api/jobs/" + jobId);
    assert.equal(jobView.json.job.equipmentPhotos.length, 1);

    const stored = fs.readFileSync(path.join(dir, "photos", "assets", assetId, photoId + ".jpg"));
    assert.ok(stored.length > 0);
  } finally {
    await server.close();
  }
});