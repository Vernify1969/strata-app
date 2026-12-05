import test from "node:test";
import assert from "node:assert/strict";
import {
  DEMO_CONTRACTOR,
  DEMO_MANAGER,
  DEMO_OC_MANAGER,
  DEMO_OWNER,
  DEMO_PROPERTY_MANAGER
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