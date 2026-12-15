/**
 * runDeeper with the explainer swapped for a fake: what it is handed (links from
 * notes, the trail, the parts a connection may reach) and what lands on the
 * canvas. No network, no model.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runDeeper } from "../src/deeper.js";
import { loadDesign, saveDesign } from "../src/model.js";

const node = (id, kind, parentId, name, notes) => ({ id, kind, grain: kind, parentId, name, blurb: name, what: `${name} does its job`, why: `${name} stands alone`, tier: "service", zone: "", shape: "service", notes, flags: [] });
function canvas() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sp-deeper-"));
  saveDesign(root, { version: 1, floor: "module", level: "component", seeded: true, unmappedFlags: [], connections: [], nodes: [
    node("shop", "system", null, "Shop", ["cli.py:1-15"]),
    node("orders", "component", "shop", "Order Desk", ["cli.py:12-14"]),
    node("payments", "component", "shop", "Payments", ["payments.py:7-10"]),
    node("bare", "component", "shop", "Bare Part", []),
  ] });
  return root;
}
const link = (file, startLine, endLine) => ({ file, startLine, endLine });

test("a component opens into modules under it, its connections bound to drawn parts", async () => {
  const root = canvas();
  const seen = [];
  const explainer = { open: async (input) => {
    seen.push(input);
    return { parts: [
      { id: "check", name: "Order Check", blurb: "Checks", what: "Refuses unknown items", why: "No unsellable orders", tier: "service", zone: "", shape: "service", links: [link("orders.py", 9, 17)] },
    ], connections: [{ from: "check", to: "payments", kind: "control", label: "charge" }] };
  } };
  const result = await runDeeper({ root, nodeId: "orders", explainer });
  assert.equal(result.changed, true);
  assert.deepEqual(seen[0].links, [link("cli.py", 12, 14)]);
  assert.deepEqual(seen[0].trail, [{ name: "Shop", what: "Shop does its job" }, { name: "Order Desk", what: "Order Desk does its job" }]);
  assert.deepEqual(seen[0].known.map((k) => k.id), ["shop", "payments", "bare"]);
  const design = loadDesign(root);
  assert.deepEqual(design.nodes.filter((n) => n.parentId === "orders").map((n) => [n.id, n.kind, n.notes]), [["orders-check", "module", ["orders.py:9-17"]]]);
  assert.deepEqual(design.connections.map((c) => [c.fromId, c.toId, c.label]), [["orders-check", "payments", "charge"]]);
  const again = await runDeeper({ root, nodeId: "orders", explainer });
  assert.equal(again.changed, false, "the same answer on the same canvas changes nothing");
});

test("a module gets its facts appended to its notes, links intact", async () => {
  const root = canvas();
  await runDeeper({ root, nodeId: "orders", explainer: { open: async () => ({ parts: [{ id: "check", name: "Order Check", blurb: "Checks", what: "Refuses unknown items", why: "No unsellable orders", tier: "service", zone: "", shape: "service", links: [link("orders.py", 9, 17)] }], connections: [] }) } });
  const facts = { open: async ({ node: opened, links }) => {
    assert.equal(opened.kind, "module");
    assert.deepEqual(links, [link("orders.py", 9, 17)]);
    return { facts: [{ text: "At most 10 per order", links: [link("orders.py", 12, 12)] }] };
  } };
  await runDeeper({ root, nodeId: "orders-check", explainer: facts });
  assert.deepEqual(loadDesign(root).nodes.find((n) => n.id === "orders-check").notes, ["orders.py:9-17", "At most 10 per order (orders.py:12-12)"]);
});

test("a part with no code links, or no such part, is refused before the explainer is called", async () => {
  const root = canvas();
  const never = { open: async () => { throw new Error("must not be called"); } };
  await assert.rejects(runDeeper({ root, nodeId: "bare", explainer: never }), /^Error: Bare Part has no code links; build the diagram from code first$/);
  await assert.rejects(runDeeper({ root, nodeId: "ghost", explainer: never }), /^Error: no part "ghost" on the diagram$/);
});
