import test from "node:test";
import assert from "node:assert/strict";
import {
  DEMO_CONTRACTOR,
  DEMO_MANAGER,
  DEMO_OC_MANAGER,
  DEMO_OWNER,
  DEMO_PROPERTY_MANAGER,
  seedDemo
} from "../src/demo-seed.js";
import { client, startApp } from "./helpers.js";

const ACCOUNTS = [
  {
    label: "Building manager",
    email: DEMO_MANAGER.email,
    password: DEMO_MANAGER.password,
    role: "building_manager",
    world: "common"
  },
  {
    label: "Owners Corporation manager",
    email: DEMO_OC_MANAGER.email,
    password: DEMO_OC_MANAGER.password,
    role: "oc_manager",
    world: "common"
  },
  {
    label: "Property manager",
    email: DEMO_PROPERTY_MANAGER.email,
    password: DEMO_PROPERTY_MANAGER.password,
    role: "property_manager",
    world: "private"
  },
  {
    label: "Contractor",
    email: DEMO_CONTRACTOR.email,
    password: DEMO_CONTRACTOR.password,
    role: "contractor",
    world: "contractor"
  },
  {
    label: "Platform owner",
    email: DEMO_OWNER.email,
    password: DEMO_OWNER.password,
    role: "platform_owner",
    world: "platform"
  }
];

test("demo accounts on the sign-in page can sign in and land on the right home context", async () => {
  const server = await startApp({
    demoMode: true,
    owner: { email: "admin@example.com", password: "Ownerpass99", name: "Admin" }
  });
  try {
    for (const account of ACCOUNTS) {
      const api = client(server.base);
      const signed = await api("POST", "/api/login", { email: account.email, password: account.password });
      assert.equal(signed.status, 200, account.label + " sign-in failed: " + (signed.json && signed.json.error));
      assert.equal(signed.json.user.role, account.role, account.label + " role");
      const me = await api("GET", "/api/me");
      assert.equal(me.status, 200, account.label + " session");
      assert.equal(me.json.user.world, account.world, account.label + " world");
      assert.equal(me.json.user.role, account.role, account.label + " role on /api/me");
    }
  } finally {
    await server.close();
  }
});

test("demo seed adds Leo when the other demo accounts already exist", async () => {
  const server = await startApp({
    demoMode: true,
    owner: { email: "admin@example.com", password: "Ownerpass99", name: "Admin" }
  });
  try {
    const db = server.app.locals.db;
    const minaBefore = await db.prepare("SELECT password_hash FROM users WHERE email = ?").get(DEMO_MANAGER.email);
    const jobsBefore = (await db.prepare("SELECT COUNT(*) AS c FROM jobs").get()).c;
    const paymentsBefore = (await db.prepare("SELECT COUNT(*) AS c FROM payments").get()).c;
    const userCountBefore = (await db.prepare("SELECT COUNT(*) AS c FROM users").get()).c;

    const leo = await db.prepare("SELECT id, organisation_id FROM users WHERE email = ?").get(DEMO_PROPERTY_MANAGER.email);
    await db.prepare("DELETE FROM building_assignments WHERE user_id = ?").run(leo.id);
    await db.prepare("DELETE FROM users WHERE id = ?").run(leo.id);
    await db.prepare("DELETE FROM buildings WHERE organisation_id = ?").run(leo.organisation_id);
    await db.prepare("DELETE FROM organisations WHERE id = ?").run(leo.organisation_id);

    const seeded = await seedDemo(db);
    assert.equal(seeded.seeded, true);

    const api = client(server.base);
    const signed = await api("POST", "/api/login", {
      email: DEMO_PROPERTY_MANAGER.email,
      password: DEMO_PROPERTY_MANAGER.password
    });
    assert.equal(signed.status, 200, signed.json && signed.json.error);
    assert.equal(signed.json.user.role, "property_manager");

    const rental = await db.prepare(
      "SELECT b.name FROM buildings b JOIN building_assignments ba ON ba.building_id = b.id JOIN users u ON u.id = ba.user_id WHERE u.email = ?"
    ).get(DEMO_PROPERTY_MANAGER.email);
    assert.equal(rental.name, "12 Clarendon Street rental");

    const minaAfter = await db.prepare("SELECT password_hash FROM users WHERE email = ?").get(DEMO_MANAGER.email);
    assert.equal(minaAfter.password_hash, minaBefore.password_hash);
    assert.equal((await db.prepare("SELECT COUNT(*) AS c FROM jobs").get()).c, jobsBefore);
    assert.equal((await db.prepare("SELECT COUNT(*) AS c FROM payments").get()).c, paymentsBefore);
    assert.equal((await db.prepare("SELECT COUNT(*) AS c FROM users").get()).c, userCountBefore);
  } finally {
    await server.close();
  }
});

test("demo seed still runs on Postgres when an owner account is created first", async () => {
  const server = await startApp({
    databaseUrl: "pgmem://demo-login",
    demoMode: true,
    owner: { email: "admin@example.com", password: "Ownerpass99", name: "Admin" }
  });
  try {
    const api = client(server.base);
    const leo = await api("POST", "/api/login", {
      email: DEMO_PROPERTY_MANAGER.email,
      password: DEMO_PROPERTY_MANAGER.password
    });
    assert.equal(leo.status, 200);
    assert.equal(leo.json.user.role, "property_manager");
  } finally {
    await server.close();
  }
});