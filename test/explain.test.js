import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createExplainer, explainDir } from "../src/explain.js";
import { inExplainScope, explainScope } from "../src/explain-scope.js";
import { shopProject } from "./helpers.js";

const AUX_MARKERS = ["TEST_MARKER", "FIXTURE_MARKER", "DOCS_MARKER", "README_MARKER", "SCRIPT_MARKER", "BENCH_MARKER"];

/** The ref of the first evidence block for `file` in a prompt. */
function refFor(prompt, file) {
  const match = prompt.match(new RegExp(`\\[(R\\d+)\\] ${file.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}:`));
  if (!match) throw new Error(`no block for ${file} in the prompt`);
  return match[1];
}

/** A stand-in model: answers each level from the refs it was shown, and records every prompt. */
function fakeModel({ bad = false } = {}) {
  const prompts = [];
  async function call({ kind, prompt, schema }) {
    prompts.push({ kind, prompt });
    if (kind === "explain-top") {
      const cli = refFor(prompt, "src/shop/cli.py");
      return {
        json: {
          name: "Shop",
          oneLine: "Takes orders for tea and cake and charges for them.",
          audience: [{ who: "Shoppers", how: "Type an order in a terminal", links: [{ ref: cli, startLine: 0, endLine: 0 }] }, { who: "Operators", how: "Run it as two copies in a cluster", links: [{ ref: refFor(prompt, "helm/templates/deployment.yaml"), startLine: 6, endLine: 6 }] }],
          capabilities: [{ id: "place-order", title: "An order gets placed and paid", plain: "Someone asks for an item; the shop checks it, charges, and keeps a record.", why: "So nobody is charged for something the shop cannot sell.", links: [{ ref: cli, startLine: bad ? 400 : 7, endLine: bad ? 401 : 14 }] }],
        },
        usage: { cost: 0.01, elapsedMs: 5, model: "fake", inputTokens: prompt.length, outputTokens: 10 },
      };
    }
    assert.ok(schema.properties.steps);
    const orders = /\] src\/shop\/orders\.py:9-17/.test(prompt) ? refFor(prompt, "src/shop/orders.py") : null;
    const payments = /\] src\/shop\/payments\.py:7-10/.test(prompt) ? refFor(prompt, "src/shop/payments.py") : null;
    return {
      json: {
        title: "Placing an order",
        summary: "The order is checked, charged, then recorded.",
        steps: [
          { id: "check", title: "Check the order", comesIn: "An item and a quantity", happens: "The shop makes sure it sells the item.", decides: "Refuse unknown items or too many", goesOut: "A total", keptIn: "", rules: ["Only tea and cake are sold"], limits: ["At most 10 of one item"], why: "Nobody pays for what cannot be delivered.", deeper: true, links: [{ ref: orders || "R1", startLine: 0, endLine: 0 }] },
          ...(payments ? [{ id: "charge", title: "Charge the card", comesIn: "A total", happens: "The card provider is charged.", decides: "", goesOut: "A payment reference", keptIn: "", rules: [], limits: ["A fee of 1 is added"], why: "The fee covers the provider.", deeper: false, links: [{ ref: payments, startLine: 0, endLine: 0 }] }] : []),
        ],
      },
      usage: { cost: 0.02, elapsedMs: 5, model: "fake", inputTokens: prompt.length, outputTokens: 10 },
    };
  }
  return { call, prompts };
}

test("the top level is a product, its audience and capabilities, with valid links, read from entry points and infra only", async () => {
  const root = shopProject();
  const model = fakeModel();
  const { level, trail } = await createExplainer(root, { call: model.call, model: "fake", effort: "high" }).open([]);
  assert.equal(level.kind, "top");
  assert.equal(level.name, "Shop");
  assert.deepEqual(trail, ["Shop"]);
  assert.deepEqual(level.items.map((i) => i.id), ["place-order"]);
  assert.deepEqual(level.items[0].links, [{ file: "src/shop/cli.py", startLine: 7, endLine: 14 }]);
  assert.deepEqual(level.audience[1].links, [{ file: "helm/templates/deployment.yaml", startLine: 6, endLine: 6 }]);
  assert.deepEqual(level.read.files, ["src/shop/cli.py", "Dockerfile", "helm/Chart.yaml", "helm/templates/deployment.yaml"]);
  assert.equal(model.prompts.length, 1);
  assert.equal(model.prompts[0].prompt.includes("ORDER_ENGINE_MARKER"), false, "no module behind the entry point reaches the up-front pass");
  assert.equal(level.cached, false);
  assert.equal(level.usage.cost, 0.01);
});

test("opening a capability, then a step, makes one call each, follows the code, and caches by content", async () => {
  const root = shopProject();
  const model = fakeModel();
  const explainer = createExplainer(root, { call: model.call, model: "fake", effort: "high" });
  const cap = await explainer.open(["place-order"]);
  assert.deepEqual(cap.trail, ["Shop", "An order gets placed and paid"]);
  assert.equal(cap.level.kind, "walkthrough");
  assert.deepEqual(cap.level.items[0].links, [{ file: "src/shop/orders.py", startLine: 9, endLine: 17, symbol: "place_order" }]);
  assert.deepEqual(cap.level.items[0].limits, ["At most 10 of one item"]);
  assert.equal(model.prompts.length, 2);
  assert.equal(model.prompts[1].prompt.includes("ORDER_ENGINE_MARKER"), true, "the module behind the entry point is read once its capability is opened");

  const step = await explainer.open(["place-order", "check"]);
  assert.equal(model.prompts.length, 3);
  assert.deepEqual(step.level.items.map((i) => i.id), ["check", "charge"]);
  assert.deepEqual(step.level.items[1].links, [{ file: "src/shop/payments.py", startLine: 7, endLine: 10, symbol: "charge" }]);

  const again = await createExplainer(root, { call: model.call, model: "fake", effort: "high" }).open(["place-order", "check"]);
  assert.equal(model.prompts.length, 3, "repeat opens are free");
  assert.equal(again.level.cached, true);

  fs.appendFileSync(path.join(root, "src/shop/payments.py"), "\n# an edit outside every span a level read changes nothing\n");
  await createExplainer(root, { call: model.call, model: "fake", effort: "high" }).open(["place-order", "check"]);
  assert.equal(model.prompts.length, 3);
  const payments = path.join(root, "src/shop/payments.py");
  fs.writeFileSync(payments, fs.readFileSync(payments, "utf8").replace("nothing to charge", "an order must cost something"));
  await createExplainer(root, { call: model.call, model: "fake", effort: "high" }).open(["place-order", "check"]);
  assert.equal(model.prompts.length, 4, "an edit to the code a level read regenerates that level only");
  assert.equal(model.prompts[3].kind, "explain-walkthrough");

  const scope = explainScope(root);
  for (const { prompt } of model.prompts) for (const marker of AUX_MARKERS) assert.equal(prompt.includes(marker), false, marker);
  for (const file of fs.readdirSync(explainDir(root))) {
    const level = JSON.parse(fs.readFileSync(path.join(explainDir(root), file), "utf8"));
    const links = [...level.items.flatMap((i) => i.links), ...(level.audience || []).flatMap((a) => a.links)];
    for (const link of links) assert.equal(inExplainScope(scope, link.file), true, link.file);
  }
});

test("a link outside the evidence fails the level and caches nothing", async () => {
  const root = shopProject();
  await assert.rejects(createExplainer(root, { call: fakeModel({ bad: true }).call }).open([]), /cites R1 lines 400-401, outside src\/shop\/cli\.py:1-15/);
  assert.equal(fs.existsSync(explainDir(root)), false);
});

test("an unknown part fails with its name", async () => {
  const root = shopProject();
  await assert.rejects(createExplainer(root, { call: fakeModel().call }).open(["nope"]), /no part "nope" under the top level/);
});
