import test from "node:test";
import assert from "node:assert/strict";
import { DEMO_MANAGER } from "../src/demo-seed.js";
import { openPostgres } from "../src/pg-sync.js";
import { client, startApp } from "./helpers.js";

test("a postgres query leaves the event loop free", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const db = await openPostgres("pgmem://slow", {
    skipSchema: true,
    client: {
      async query() {
        await gate;
        return { rows: [{ n: 1 }], rowCount: 1 };
      },
      async end() {}
    }
  });
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 10);
  const pending = db.prepare("SELECT 1 AS n").get();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.ok(ticks >= 2, "the query waited without blocking the event loop");
  release();
  assert.equal((await pending).n, 1);
  clearInterval(timer);
  await db.close();
});

test("DATABASE_URL can use Postgres, including an in-memory server", async () => {
  const db = await openPostgres("pgmem://strata");
  const now = new Date().toISOString();
  await db.prepare("INSERT INTO organisations (id, name, world, created_at) VALUES (?, ?, 'common', ?)").run("org-1", "Harbour View", now);
  const row = await db.prepare("SELECT name FROM organisations WHERE id = ?").get("org-1");
  assert.equal(row.name, "Harbour View");
  assert.equal((await db.prepare("SELECT version FROM schema_migrations").get()).version, 30);
  await db.close();

  const server = await startApp({ databaseUrl: "pgmem://app", demoMode: true });
  try {
    const health = await fetch(server.base + "/api/health");
    assert.equal((await health.json()).ok, true);
    const signed = await client(server.base)("POST", "/api/login", {
      email: DEMO_MANAGER.email,
      password: DEMO_MANAGER.password
    });
    assert.equal(signed.status, 200);
    assert.equal(signed.json.user.role, "building_manager");
    const buildings = await client(server.base)("GET", "/api/buildings");
    assert.equal(buildings.status, 401);
  } finally {
    await server.close();
  }
});
