import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { canvasModel, loadDesign, saveDesign } from "../src/model.js";
import { buildScene } from "../src/scene.js";
import { tempProject } from "./helpers.js";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** web/app.js's own card renderer (esc .. nodeSvg), run as written. */
function nodeSvg() {
  const source = fs.readFileSync(path.join(packageRoot, "web", "app.js"), "utf8");
  const body = source.slice(source.indexOf("  function esc("), source.indexOf("  function roundedPath("));
  return vm.runInNewContext(`${body}\nnodeSvg;`, {});
}

const component = (id, name, extra = {}) => ({ id, name, kind: "component", parentId: "sys", tier: "service", zone: "App", what: `${name} does it`, why: `${name} is its own job`, ...extra });

/** Four services in one row, stored in an order that is NOT the flow, wired so pull alone would not give the flow. */
function stored() {
  return {
    version: 1, floor: "module",
    nodes: [
      { id: "sys", name: "Shop", kind: "system", parentId: null, what: "Sells things", why: "People buy things" },
      component("ship", "Shipping", { step: "#4" }),
      component("pay", "Payments", { step: "#3" }),
      component("take", "Order Intake", { step: "#1" }),
      component("check", "Stock Check", { step: "#2" }),
      { id: "take-parse", name: "Parse Order", kind: "module", parentId: "take", what: "Reads the order", why: "Orders arrive as text", step: "#1.2" },
      { id: "take-auth", name: "Check Caller", kind: "module", parentId: "take", what: "Checks who sent it", why: "Only customers order", step: "#1.1" },
    ],
    connections: [
      { id: "1", fromId: "ship", toId: "take", kind: "data", label: "shipping status" },
      { id: "2", fromId: "take", toId: "check", kind: "data", label: "order lines" },
      { id: "3", fromId: "check", toId: "pay", kind: "data", label: "priced order" },
      { id: "4", fromId: "pay", toId: "ship", kind: "data", label: "paid order" },
      { id: "5", fromId: "take-auth", toId: "take-parse", kind: "data", label: "known caller" },
    ],
    unmappedFlags: [],
  };
}

test("tiers: boxes in one row read left to right in step order, and so do the parts inside a box", () => {
  const scene = buildScene(canvasModel(stored(), "module"));
  const x = (id) => scene.nodes.find((n) => n.id === id).x;
  const row = ["take", "check", "pay", "ship"];
  for (let i = 1; i < row.length; i++) assert.ok(x(row[i - 1]) < x(row[i]), `${row[i - 1]} left of ${row[i]}: ${row.map(x)}`);
  assert.ok(x("take-auth") < x("take-parse"), "#1.1 left of #1.2");
  assert.equal(scene.nodes.find((n) => n.id === "pay").step, "#3");
});

test("LR: the flow layout places the boxes in step order too", () => {
  const scene = buildScene({ ...canvasModel(stored(), "module"), direction: "LR" });
  const at = (id) => scene.nodes.find((n) => n.id === id);
  assert.ok(at("take").x <= at("check").x && at("check").x < at("pay").x && at("pay").x < at("ship").x, ["take", "check", "pay", "ship"].map((id) => at(id).x).join(","));
});

test("each card carries its step as a small badge in its upper right corner", () => {
  const root = tempProject();
  saveDesign(root, stored());
  const scene = buildScene(canvasModel(loadDesign(root), "module"));
  const render = nodeSvg();
  for (const card of scene.nodes) {
    const svg = render(card, {});
    const badge = svg.match(/<text class="step-badge" x="([\d.]+)" y="([\d.]+)" text-anchor="end">([^<]+)<\/text>/);
    assert.ok(badge, `${card.id} has a badge: ${svg}`);
    assert.equal(badge[3], card.step);
    assert.ok(Number(badge[1]) > card.w - 24 && Number(badge[2]) < 32, `${card.id} badge sits upper right`);
  }
  assert.deepEqual(scene.nodes.map((n) => n.step).sort(), ["#0", "#1", "#1.1", "#1.2", "#2", "#3", "#4"]);
  const plain = render({ ...scene.nodes.find((n) => n.id === "pay"), step: "" }, {});
  assert.equal(plain.includes("step-badge"), false, "no step, no badge");
});

test("tiers: numbered parts inside a box run in step order across tiers, wrapping row by row", () => {
  const design = stored();
  const tiers = ["worker", "service", "database", "worker", "service", "platform", "worker", "service"];
  design.nodes.push(...tiers.map((tier, i) => ({ id: `pay-${i}`, name: `Pay Step ${i}`, kind: "module", parentId: "pay", tier, what: `Pays part ${i}`, why: `Paying has part ${i}`, step: `#3.${8 - i}` })));
  const scene = buildScene(canvasModel(design, "module"));
  const inside = scene.nodes.filter((n) => n.parentId === "pay").sort((a, b) => Number(a.step.split(".")[1]) - Number(b.step.split(".")[1]));
  for (let i = 1; i < inside.length; i++) {
    const [a, b] = [inside[i - 1], inside[i]];
    assert.ok(a.y < b.y || (a.y === b.y && a.x < b.x), `${a.step} before ${b.step} (reading order): ${a.x},${a.y} ${b.x},${b.y}`);
  }
});
