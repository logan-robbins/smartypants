import assert from "node:assert/strict";
import test from "node:test";
import { detailResult, linkNote, noteLinks, partsResult, topResult } from "../src/explain-design.js";
import { applyDesign, canvasModel, emptyDesign } from "../src/model.js";

const part = (id, name, links, extra = {}) => ({ id, name, blurb: `${name} for shoppers`, what: `What ${name} does`, why: `Why ${name} exists`, tier: "service", zone: "App cluster", shape: "service", links, ...extra });
const cli = (startLine, endLine) => ({ file: "src/shop/cli.py", startLine, endLine });

const top = {
  system: { name: "Shop", blurb: "Sells tea and cake", what: "Takes orders and charges for them", why: "So orders are paid for", zone: "App cluster", links: [cli(1, 15)] },
  components: [part("shopper", "Terminal Shopper", [cli(7, 11)], { tier: "client", shape: "client" }), part("order-desk", "Order Desk", [cli(12, 14), { file: "Dockerfile", startLine: 1, endLine: 3 }])],
  connections: [{ from: "shopper", to: "order-desk", kind: "control", label: "item and quantity" }],
};

const parts = {
  parts: [part("check", "Order Check", [{ file: "src/shop/orders.py", startLine: 9, endLine: 17 }]), part("ledger", "Order Ledger", [{ file: "src/shop/orders.py", startLine: 6, endLine: 6 }], { shape: "store", tier: "database" })],
  connections: [{ from: "check", to: "ledger", kind: "data", label: "the paid order" }, { from: "shopper", to: "check", kind: "control", label: "an order" }],
};

test("a link note round-trips, bare or as a fact's trailing citation", () => {
  assert.equal(linkNote(cli(7, 11)), "src/shop/cli.py:7-11");
  assert.deepEqual(noteLinks(["src/shop/cli.py:7-11", "At most 10 of one item (src/shop/orders.py:9-17, src/shop/cli.py:7-11)", "LRU", "bad.py:9-3"]), [cli(7, 11), { file: "src/shop/orders.py", startLine: 9, endLine: 17 }]);
});

test("the top level draws the system and its components on the canvas, with their code links in notes", () => {
  const { design, changed } = applyDesign(emptyDesign(), topResult(emptyDesign(), top), "module");
  assert.equal(changed, true);
  const canvas = canvasModel(design, "module");
  assert.deepEqual(canvas.nodes.map((n) => [n.id, n.kind, n.parentId]), [["shop", "system", null], ["shopper", "component", "shop"], ["order-desk", "component", "shop"]]);
  const desk = canvas.nodes.find((n) => n.id === "order-desk");
  assert.deepEqual([desk.name, desk.blurb, desk.what, desk.why, desk.tier, desk.zone, desk.shape], ["Order Desk", "Order Desk for shoppers", "What Order Desk does", "Why Order Desk exists", "service", "App cluster", "service"]);
  assert.deepEqual(desk.notes, ["src/shop/cli.py:12-14", "Dockerfile:1-3"]);
  assert.deepEqual(canvas.connections.map((c) => [c.fromId, c.toId, c.label]), [["shopper", "order-desk", "item and quantity"]]);
  assert.equal(applyDesign(design, topResult(design, top), "module").changed, false, "catching up again on the same answer changes nothing");
});

test("opening a component draws its modules under it, connected to each other and to existing parts", () => {
  const base = applyDesign(emptyDesign(), topResult(emptyDesign(), top), "module").design;
  const desk = base.nodes.find((n) => n.id === "order-desk");
  const { design } = applyDesign(base, partsResult(base, desk, parts), "module");
  const modules = design.nodes.filter((n) => n.kind === "module");
  assert.deepEqual(modules.map((n) => [n.id, n.parentId, n.notes[0]]), [["order-desk-check", "order-desk", "src/shop/orders.py:9-17"], ["order-desk-ledger", "order-desk", "src/shop/orders.py:6-6"]]);
  assert.deepEqual(design.connections.map((c) => `${c.fromId}>${c.toId}`), ["shopper>order-desk", "order-desk-check>order-desk-ledger", "shopper>order-desk-check"]);
  assert.equal(applyDesign(design, partsResult(design, desk, parts), "module").changed, false, "a second open binds to the parts already drawn");
});

test("a system opens into components, and a renamed system keeps its id", () => {
  const base = applyDesign(emptyDesign(), topResult(emptyDesign(), top), "module").design;
  const system = base.nodes.find((n) => n.kind === "system");
  const result = partsResult(base, system, { parts: [part("payments", "Card Payments", [cli(12, 12)])], connections: [] });
  assert.deepEqual(result.nodes.map((n) => [n.id, n.kind, n.parentId]), [["shop-payments", "component", "shop"]]);
  const taken = { ...base, nodes: [...base.nodes, { id: "shop-payments", name: "Something Else", kind: "component", parentId: "shop", what: "x", why: "y" }] };
  assert.equal(partsResult(taken, system, { parts: [part("payments", "Card Payments", [cli(12, 12)])], connections: [] }).nodes[0].id, "shop-payments-2", "a fresh id never takes another node's");
});

test("opening a module adds deep-dive facts with their links to its notes", () => {
  const base = applyDesign(emptyDesign(), topResult(emptyDesign(), top), "module").design;
  const withModules = applyDesign(base, partsResult(base, base.nodes.find((n) => n.id === "order-desk"), parts), "module").design;
  const check = withModules.nodes.find((n) => n.id === "order-desk-check");
  const facts = { facts: [{ text: "At most 10 of one item per order", links: [{ file: "src/shop/orders.py", startLine: 12, endLine: 13 }] }] };
  const { design, changed } = applyDesign(withModules, detailResult(check, facts), "module");
  assert.equal(changed, true);
  const after = design.nodes.find((n) => n.id === "order-desk-check");
  assert.deepEqual(after.notes, ["src/shop/orders.py:9-17", "At most 10 of one item per order (src/shop/orders.py:12-13)"]);
  assert.deepEqual([after.what, after.why, after.parentId], [check.what, check.why, "order-desk"]);
  assert.deepEqual(noteLinks(after.notes).map(linkNote), ["src/shop/orders.py:9-17", "src/shop/orders.py:12-13"]);
});
