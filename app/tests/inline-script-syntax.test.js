import test from "node:test";
import assert from "node:assert/strict";
import { Script } from "node:vm";
import { startApp, client } from "./helpers.js";

function inlineScripts(html) {
  const blocks = [];
  const re = /<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = re.exec(html))) {
    const attrs = match[1] || "";
    if (/\bsrc\s*=/i.test(attrs)) continue;
    blocks.push(match[2]);
  }
  return blocks;
}

function assertValidJs(code, label) {
  try {
    new Script(code);
  } catch (err) {
    assert.fail(`${label}: ${err.message}`);
  }
}

const PAGES = [
  { path: "/", name: "home (index)" },
  { path: "/owner-approve", name: "owner approval" },
  { path: "/admin", name: "admin console" }
];

test("every inline script on served HTML pages is valid JavaScript", async () => {
  const server = await startApp({ serverTimers: false });
  const api = client(server.base);
  try {
    for (const page of PAGES) {
      const res = await api("GET", page.path);
      assert.equal(res.status, 200, page.path);
      const blocks = inlineScripts(res.text);
      assert.ok(blocks.length > 0, `${page.name} should include at least one inline script`);
      blocks.forEach((code, index) => assertValidJs(code, `${page.name} inline script #${index + 1}`));
    }
  } finally {
    await server.close();
  }
});