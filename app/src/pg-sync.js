import { translatePlaceholders } from "./sql.js";
import { POSTGRES_SCHEMA } from "./pg-schema.js";

function statements(sql) {
  const parts = [];
  let current = "";
  let quote = "";
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (quote) {
      current += ch;
      if (ch === quote) {
        if (sql[i + 1] === quote) {
          current += sql[i + 1];
          i += 1;
          continue;
        }
        quote = "";
      }
      continue;
    }
    if (ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ";") {
      if (current.trim()) parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

async function query(client, sql, params = []) {
  const translated = translatePlaceholders(sql);
  return client.query(translated.text, params);
}

async function connect(url) {
  if (String(url).startsWith("pgmem")) {
    const { newDb } = await import("pg-mem");
    const mem = newDb({ noAstCoverageCheck: true });
    const { Client } = mem.adapters.createPg();
    const client = new Client();
    await client.connect();
    return client;
  }
  const pg = await import("pg");
  const client = new pg.default.Client({ connectionString: url });
  await client.connect();
  return client;
}

export async function openPostgres(url, options = {}) {
  const client = options.client || await connect(url);
  if (!options.skipSchema) {
    for (const statement of statements(POSTGRES_SCHEMA)) {
      await client.query(statement);
    }
    await client.query("INSERT INTO schema_migrations (version) VALUES (28) ON CONFLICT DO NOTHING");
  }
  return {
    prepare(sql) {
      return {
        async get(...params) {
          const result = await query(client, sql, params);
          return result.rows[0];
        },
        async all(...params) {
          const result = await query(client, sql, params);
          return result.rows;
        },
        async run(...params) {
          const result = await query(client, sql, params);
          return { changes: result.rowCount || 0 };
        }
      };
    },
    exec(sql) {
      return (async () => {
        for (const statement of statements(sql)) await query(client, statement);
      })();
    },
    async close() {
      if (typeof client.end === "function") await client.end();
    }
  };
}
