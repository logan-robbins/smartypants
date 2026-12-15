/**
 * runCatchup with the explainer swapped for a fake: the level lands on the
 * canvas, a reused level costs nothing, and a failed read leaves the diagram as
 * it was. No network, no model.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadCatchup, runCatchup } from "../src/catchup.js";
import { loadDesign, saveDesign, emptyDesign } from "../src/model.js";

const link = (file, startLine, endLine) => ({ file, startLine, endLine });
const level = (cached) => ({
  system: { name: "Shop", blurb: "Online store", what: "Takes orders from shoppers", why: "One boundary for the store", zone: "", links: [link("cli.py", 1, 15)] },
  components: [
    { id: "orders", name: "Order Desk", blurb: "Takes orders", what: "Records each order a shopper places", why: "Orders change on their own schedule", tier: "service", zone: "", shape: "service", links: [link("orders.py", 9, 17)] },
    { id: "payments", name: "Payments", blurb: "Charges cards", what: "Charges the shopper for an order", why: "Card handling is kept apart", tier: "service", zone: "", shape: "service", links: [link("payments.py", 7, 10)] },
  ],
  connections: [{ from: "orders", to: "payments", kind: "control", label: "charge the order" }],
  read: { files: ["cli.py", "deploy/helm/templates/deployment.yaml"] },
  key: "k1", cached, usage: cached ? null : { cost: 0.12 },
});
const tempRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), "sp-catchup-"));

test("catch-up writes the system and its parts with code links, and a reused level costs nothing", async () => {
  const root = tempRoot();
  const first = await runCatchup({ root, explainer: { top: async () => level(false) }, auto: true });
  assert.equal(first.changed, true);
  const design = loadDesign(root);
  assert.equal(design.seeded, true);
  assert.equal(design.level, "component");
  assert.deepEqual(design.nodes.map((n) => [n.id, n.kind, n.parentId, n.notes]), [
    ["shop", "system", null, ["cli.py:1-15"]],
    ["orders", "component", "shop", ["orders.py:9-17"]],
    ["payments", "component", "shop", ["payments.py:7-10"]],
  ]);
  assert.deepEqual(design.connections.map((c) => [c.fromId, c.toId, c.label]), [["orders", "payments", "charge the order"]]);
  assert.deepEqual([first.state.state, first.state.cost, first.state.calls], ["done", 0.12, 1]);
  assert.match(first.state.message, /Drew Shop and 2 parts from 2 entry and infrastructure files$/);

  const again = await runCatchup({ root, explainer: { top: async () => level(true) }, auto: true });
  assert.equal(again.changed, false);
  assert.deepEqual([again.state.cost, again.state.calls, again.state.cached], [0, 0, true]);
  assert.match(again.state.message, /\(unchanged code: reused\)$/);
});

test("a failed read marks catch-up failed with the reason and leaves the diagram untouched", async () => {
  const root = tempRoot();
  const before = { ...emptyDesign(), nodes: [] };
  saveDesign(root, before);
  const snapshot = fs.readFileSync(path.join(root, ".smartypants", "design.json"), "utf8");
  await assert.rejects(
    runCatchup({ root, explainer: { top: async () => { throw new Error("R1 cites lines 400-401, outside cli.py:1-15"); } } }),
    /outside cli\.py:1-15/,
  );
  assert.equal(fs.readFileSync(path.join(root, ".smartypants", "design.json"), "utf8"), snapshot);
  const state = loadCatchup(root);
  assert.equal(state.state, "failed");
  assert.match(state.message, /^Catch-up failed: R1 cites lines 400-401/);
});
