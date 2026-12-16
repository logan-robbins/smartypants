import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { applyDrift } from "../src/drift.js";
import { applyDesign, emptyDesign, saveDesign } from "../src/model.js";
import { ledgerResult, weeklyDrift } from "./fixture.js";
import { fakeExplainClaude, shopProject, tempProject } from "./helpers.js";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function startServer(root, env = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(packageRoot, "bin/smartypants-serve.mjs")], {
    env: { ...process.env, ...env, SMARTPANTS_ROOT: root, SMARTPANTS_PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("server did not start")), 5000);
    child.stdout.on("data", (chunk) => {
      if (String(chunk).includes("Smartypants canvas")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited ${code}`));
    });
  });
  return { port, child };
}

test("the canvas server returns the persisted design and the page", async () => {
  const root = tempProject({ flavor: "claude", depth: "module" });
  const design = applyDrift(applyDesign(emptyDesign(), ledgerResult, "module").design, weeklyDrift).design;
  saveDesign(root, design);
  const { port, child } = await startServer(root);
  try {
    const page = await fetch(`http://127.0.0.1:${port}/`);
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.equal(html.includes("scene.cjs"), true);
    assert.equal(html.includes("app.js"), true);
    assert.equal(html.includes('location.protocol !== "file:"'), true);
    assert.equal(html.includes("node bin/smartypants-serve.mjs"), true);
    const modelResponse = await fetch(`http://127.0.0.1:${port}/design.json`);
    const model = await modelResponse.json();
    assert.equal(model.floor, "module");
    const capture = model.nodes.find((node) => node.id === "capture");
    assert.equal(capture.what, "Records a purchase the moment someone pays");
    assert.equal(capture.flags[0].difference, weeklyDrift.difference);
    assert.equal(model.nodes.some((node) => node.kind === "module"), true);
    const moved = await fetch(`http://127.0.0.1:${port}/positions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "capture", x: 320, y: 640 }),
    });
    assert.equal(moved.status, 200);
    const after = await (await fetch(`http://127.0.0.1:${port}/design.json`)).json();
    const card = after.nodes.find((node) => node.id === "capture");
    assert.equal(card.x, 320);
    assert.equal(card.y, 640);
    const stayed = after.nodes.find((node) => node.id === "ledger");
    assert.equal(stayed.x, undefined);
    const released = await fetch(`http://127.0.0.1:${port}/positions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ moves: [{ id: "capture", unset: true }, { id: "ledger", x: 10, y: 20 }] }),
    });
    assert.equal(released.status, 200);
    const undone = await (await fetch(`http://127.0.0.1:${port}/design.json`)).json();
    assert.equal(undone.nodes.find((node) => node.id === "capture").x, undefined);
    assert.equal(undone.nodes.find((node) => node.id === "capture").y, undefined);
    assert.equal(undone.nodes.find((node) => node.id === "ledger").x, 10);
  } finally {
    child.kill("SIGTERM");
  }
});

test("the canvas buttons: POST /catchup draws the top level, POST /deeper draws a part's children, both with code links in notes", async () => {
  const root = shopProject();
  fs.writeFileSync(path.join(root, "smartypants.config.json"), JSON.stringify({ flavor: "claude", depth: "module", include: ["src/shop"] }));
  const fake = fakeExplainClaude();
  const { port, child } = await startServer(root, { SMARTYPANTS_CLAUDE_BIN: fake.bin });
  const base = `http://127.0.0.1:${port}`;
  const settled = async () => {
    for (let i = 0; i < 200; i++) {
      const model = await (await fetch(`${base}/design.json`)).json();
      if (!model.busy) return model;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("the canvas stayed busy");
  };
  try {
    assert.equal((await fetch(`${base}/catchup`, { method: "POST" })).status, 202);
    const top = await settled();
    assert.equal(top.catchup.state, "done");
    assert.match(top.catchup.message, /^Drew Shop and 3 parts from \d+ entry and infrastructure files$/);
    assert.deepEqual(top.nodes.map((n) => [n.id, n.kind, n.parentId || null]), [["shop", "system", null], ["terminal", "component", "shop"], ["orders", "component", "shop"], ["deploy", "component", "shop"]]);
    const orders = top.nodes.find((n) => n.id === "orders");
    assert.deepEqual([orders.what, orders.why, orders.notes], ["Order Desk does its one job", "Order Desk changes on its own", ["src/shop/cli.py:12-14"]]);

    const deeper = await fetch(`${base}/deeper`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: "orders" }) });
    assert.equal(deeper.status, 202);
    const opened = await settled();
    assert.deepEqual(opened.nodes.filter((n) => n.parentId === "orders").map((n) => [n.id, n.kind, n.notes]), [["orders-check", "module", ["src/shop/orders.py:9-17"]], ["orders-ledger", "module", ["src/shop/orders.py:9-17"]]]);
    assert.ok(opened.connections.some((c) => c.fromId === "orders-check" && c.toId === "orders-ledger"));
    assert.equal(fake.calls().length, 2, "one call for the top level, one for the first open");
  } finally {
    child.kill("SIGTERM");
  }
});

test("the Remove button: POST /remove folds a box into its owner in one call, POST /restore brings it back with none", async () => {
  const root = shopProject();
  fs.writeFileSync(path.join(root, "smartypants.config.json"), JSON.stringify({ flavor: "claude", depth: "module", include: ["src/shop"] }));
  const fake = fakeExplainClaude();
  const { port, child } = await startServer(root, { SMARTYPANTS_CLAUDE_BIN: fake.bin });
  const base = `http://127.0.0.1:${port}`;
  const post = (route, body) => fetch(`${base}${route}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const settled = async () => {
    for (let i = 0; i < 200; i++) {
      const model = await (await fetch(`${base}/design.json`)).json();
      if (!model.busy) return model;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("the canvas stayed busy");
  };
  try {
    assert.equal((await fetch(`${base}/catchup`, { method: "POST" })).status, 202);
    const top = await settled();
    assert.equal((await post("/remove", {})).status, 400);
    assert.equal((await post("/remove", { id: "terminal" })).status, 202);
    const removed = await settled();
    assert.equal(removed.removal.state, "done", removed.removal.error);
    assert.equal(removed.removal.message, "Removed Terminal Command; its job is now part of Shop");
    assert.deepEqual(removed.nodes.map((n) => n.id), ["shop", "orders", "deploy"]);
    assert.ok(!removed.connections.some((c) => c.fromId === "terminal" || c.toId === "terminal"));
    const shop = removed.nodes.find((n) => n.id === "shop");
    assert.equal(shop.what, "Takes orders typed at the terminal");
    assert.ok(shop.notes.join(" ").includes("src/shop/cli.py:7-11"), "the removed box's code link is on its owner");
    assert.equal(fake.calls().length, 2, "one call for the removal");
    assert.match(fake.calls()[1].input, /Removed box:\nterminal \| Terminal Command/);

    assert.equal((await post("/restore", {})).status, 202);
    const back = await settled();
    assert.equal(back.removal.message, "Brought back Terminal Command");
    assert.deepEqual(back.nodes.map((n) => [n.id, n.what, n.notes]).sort(), top.nodes.map((n) => [n.id, n.what, n.notes]).sort());
    assert.deepEqual(back.connections, top.connections);
    assert.equal(fake.calls().length, 2, "undo makes no call");
  } finally {
    child.kill("SIGTERM");
  }
});

test("a removal is sticky: a later catch-up is told about it and never draws the box again", async () => {
  const root = shopProject();
  fs.writeFileSync(path.join(root, "smartypants.config.json"), JSON.stringify({ flavor: "claude", depth: "module", include: ["src/shop"] }));
  const fake = fakeExplainClaude();
  const { port, child } = await startServer(root, { SMARTYPANTS_CLAUDE_BIN: fake.bin });
  const base = `http://127.0.0.1:${port}`;
  const settled = async () => {
    for (let i = 0; i < 200; i++) {
      const model = await (await fetch(`${base}/design.json`)).json();
      if (!model.busy) return model;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("the canvas stayed busy");
  };
  try {
    await fetch(`${base}/catchup`, { method: "POST" });
    await settled();
    await fetch(`${base}/remove`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: "terminal" }) });
    assert.equal((await settled()).removal.state, "done");
    await fetch(`${base}/catchup`, { method: "POST" });
    const again = await settled();
    assert.equal(again.catchup.state, "done");
    assert.deepEqual(again.nodes.map((n) => n.id), ["shop", "orders", "deploy"], "the fake still answers Terminal Command; it is left out");
    assert.ok(again.connections.every((c) => c.fromId !== "terminal" && c.toId !== "terminal"));
    assert.equal(fake.calls().length, 3, "the removal changes the catch-up key, so the top level is asked again");
    assert.match(fake.calls()[2].input, /- Terminal Command: folded into Shop/);
  } finally {
    child.kill("SIGTERM");
  }
});
