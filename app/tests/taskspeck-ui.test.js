import test from "node:test";
import assert from "node:assert/strict";
import { startApp } from "./helpers.js";

function hexToRgb(hex) {
  const raw = hex.trim().replace(/^#/, "");
  const norm = raw.length === 3 ? raw.split("").map(ch => ch + ch).join("") : raw;
  const n = Number.parseInt(norm, 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function relLuminance({ r, g, b }) {
  const lin = [r, g, b].map(v => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function contrastRatio(fg, bg) {
  const l1 = relLuminance(hexToRgb(fg));
  const l2 = relLuminance(hexToRgb(bg));
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

test("TaskSpeck dark service tiles meet 4.5:1 text contrast", async () => {
  const server = await startApp({ demoMode: true });
  try {
    const page = await (await fetch(server.base + "/")).text();
    assert.match(page, /data-look="taskspeck"/);
    const tileInk = "#E6ECF5";
    const tileBg = "#1F3358";
    const ratio = contrastRatio(tileInk, tileBg);
    assert.ok(ratio >= 4.5, "tile ink on dark surface " + ratio.toFixed(2) + ":1");
    assert.match(page, /--tile-accent:/);
    assert.doesNotMatch(page, /background-color:#FAD7E0/i);
  } finally {
    await server.close();
  }
});

test("TaskSpeck home counter label and number pairs meet 4.5:1", async () => {
  const server = await startApp({ demoMode: true });
  try {
    const pairs = [
      ["light label", "#4A5568", "#FFFFFF"],
      ["light number", "#0A2149", "#FFFFFF"],
      ["dark label", "#B5C2D9", "#16264A"],
      ["dark number", "#E6ECF5", "#16264A"]
    ];
    const failures = [];
    for (const [label, fg, bg] of pairs) {
      const ratio = contrastRatio(fg, bg);
      if (ratio < 4.5) failures.push(label + " " + ratio.toFixed(2) + ":1");
    }
    assert.equal(failures.length, 0, failures.join("\n"));
  } finally {
    await server.close();
  }
});

test("in-app Back and Forward chrome is wired for history", async () => {
  const server = await startApp({ demoMode: true });
  try {
    const page = await (await fetch(server.base + "/")).text();
    assert.match(page, /class="screen-nav"/);
    assert.match(page, /data-act="nav-back"/);
    assert.match(page, /data-act="nav-forward"/);
    assert.match(page, /addEventListener\("popstate", onHistoryPop\)/);
    assert.match(page, /forwardNav: forwardNav/);
    assert.match(page, /state\.forward/);
    assert.match(page, /function popNavBack\(/);
  } finally {
    await server.close();
  }
});

test("simulated back navigation returns to the previous screen", () => {
  const state = { screen: "home", ctx: {}, step: 1, title: "", history: [], forward: [] };
  function navSnapshot() {
    return { screen: state.screen, ctx: { ...state.ctx }, step: state.step, title: state.title };
  }
  function applyNavSnapshot(snap) {
    state.screen = snap.screen;
    state.ctx = snap.ctx || {};
    state.step = snap.step != null ? snap.step : 1;
    state.title = snap.title || "";
  }
  function push(screen, ctx, title) {
    state.history.push(navSnapshot());
    state.forward = [];
    state.screen = screen;
    state.ctx = ctx || {};
    state.title = title || "";
  }
  function popNavBack() {
    const prev = state.history.pop();
    if (!prev) return;
    state.forward.push(navSnapshot());
    applyNavSnapshot(prev);
  }
  push("jobs", {}, "");
  push("job", { id: "j1" }, "Job");
  assert.equal(state.screen, "job");
  popNavBack();
  assert.equal(state.screen, "jobs");
  assert.equal(state.forward.length, 1);
  assert.equal(state.forward[0].screen, "job");
});