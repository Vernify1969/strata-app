import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { createApp } from "../src/create-app.js";
import { startServerTimers, stopServerTimers } from "../src/maintenance.js";

export async function startApp(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strata-"));
  const config = {
    root: dir,
    port: 0,
    publicBaseUrl: "http://127.0.0.1:9",
    databasePath: path.join(dir, "strata.db"),
    outboxPath: path.join(dir, "outbox.jsonl"),
    devMailbox: true,
    cookieSecure: false,
    smtp: { host: "", port: 587, user: "", password: "", from: (await import("../src/branding.js")).defaultSmtpFrom() },
    owner: { email: "", password: "", name: "" },
    stripeSecretKey: "",
    stripePublishableKey: "",
    stripeWebhookSecret: "",
    contractorDocsOptional: true,
    ...overrides
  };
  const app = await createApp(config);
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const listenBase = `http://127.0.0.1:${port}`;
  if (!overrides.publicBaseUrl) config.publicBaseUrl = listenBase;
  const timers = overrides.serverTimers === false
    ? null
    : startServerTimers({ db: app.locals.db, mail: app.locals.mail, config });
  return {
    base: listenBase,
    config,
    app,
    async close() {
      if (timers) stopServerTimers();
      await new Promise(resolve => server.close(resolve));
    }
  };
}

export function dayOffset(days) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export const TINY_JPEG = "data:image/jpeg;base64," + Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
export const MINIMAL_MP4 = "data:video/mp4;base64," + Buffer.from("000000186674797069736f6d0000020049736f6d69736f32617663316d703431", "hex").toString("base64");

export function client(base, extraHeaders = {}) {
  const jar = new Map();
  return async function api(method, urlPath, body) {
    const headers = { "x-requested-with": "StrataApp", ...extraHeaders };
    if (jar.size) headers.cookie = [...jar.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
    let payload;
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(base + urlPath, { method, headers, body: payload, redirect: "manual" });
    const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    for (const item of setCookies) {
      const pair = item.split(";")[0];
      const eq = pair.indexOf("=");
      if (eq < 1) continue;
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      if (!value || /Max-Age=0/i.test(item)) jar.delete(name);
      else jar.set(name, value);
    }
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, json, text, headers: res.headers };
  };
}

export function lastLink(outboxPath) {
  const lines = fs.readFileSync(outboxPath, "utf8").trim().split("\n");
  const message = JSON.parse(lines[lines.length - 1]);
  const match = message.text.match(/https?:\/\/\S+/);
  return { message, link: match ? match[0] : "" };
}
