import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createExplainer, explainDir } from "../src/explain.js";
import { inExplainScope, explainScope } from "../src/explain-scope.js";
import { shopProject } from "./helpers.js";

const AUX_MARKERS = ["TEST_MARKER", "FIXTURE_MARKER", "DOCS_MARKER", "README_MARKER", "SCRIPT_MARKER", "BENCH_MARKER"];

/** The ref of the first evidence block for `file` in a prompt, or null. */
function refFor(prompt, file) {
  const match = prompt.match(new RegExp(`\\[(R\\d+)\\] ${file.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}:`));
  return match ? match[1] : null;
}

const whole = (ref) => [{ ref, startLine: 0, endLine: 0 }];
const part = (id, name, links, extra = {}) => ({ id, name, blurb: `${name} for shoppers`, what: `What ${name} does`, why: `Why ${name} exists`, tier: "service", zone: "App cluster", shape: "service", links, ...extra });

/** A stand-in model: answers each level from the refs it was shown, by schema, and records every prompt. */
function fakeModel({ bad = false } = {}) {
  const prompts = [];
  async function call({ kind, prompt, schema }) {
    prompts.push({ kind, prompt });
    const usage = { cost: 0.01, elapsedMs: 5, model: "fake", inputTokens: prompt.length, outputTokens: 10 };
    const cli = refFor(prompt, "src/shop/cli.py");
    if (schema.properties.system) {
      return {
        json: {
          system: { name: "Shop", blurb: "Sells tea and cake", what: "Takes orders and charges for them", why: "So orders are paid for", zone: "App cluster", links: whole(cli) },
          components: [
            part("shopper", "Terminal Shopper", [{ ref: cli, startLine: 7, endLine: 11 }], { tier: "client", shape: "client", zone: "Public internet" }),
            part("order-desk", "Order Desk", [{ ref: cli, startLine: bad ? 400 : 12, endLine: bad ? 401 : 14 }]),
            part("cluster", "Shop Cluster", whole(refFor(prompt, "helm/templates/deployment.yaml")), { tier: "platform" }),
          ],
          connections: [
            { from: "shopper", to: "order-desk", kind: "control", label: "item and quantity" },
            { from: "order-desk", to: "nowhere", kind: "data", label: "dropped" },
          ],
        },
        usage,
      };
    }
    const orders = refFor(prompt, "src/shop/orders.py");
    const payments = refFor(prompt, "src/shop/payments.py");
    if (schema.properties.facts) {
      return { json: { facts: [{ text: "At most 10 of one item per order", links: [{ ref: orders || cli, startLine: 0, endLine: 0 }] }] }, usage };
    }
    assert.ok(schema.properties.parts);
    return {
      json: {
        parts: [
          part("check", "Order Check", whole(orders || cli)),
          ...(payments ? [part("charge", "Card Charge", whole(payments))] : []),
        ],
        connections: [
          ...(payments ? [{ from: "check", to: "charge", kind: "control", label: "order total" }] : []),
          { from: "shopper", to: "check", kind: "control", label: "an order" },
          { from: "check", to: "invented", kind: "data", label: "dropped" },
        ],
      },
      usage: { ...usage, cost: 0.02 },
    };
  }
  return { call, prompts };
}

const node = { id: "order-desk", name: "Order Desk", kind: "component", what: "What Order Desk does" };
const trail = [{ name: "Shop", what: "Takes orders" }, { name: node.name, what: node.what }];
const known = [{ id: "shop", name: "Shop", kind: "system" }, { id: "shopper", name: "Terminal Shopper", kind: "component" }, { id: "order-desk", name: "Order Desk", kind: "component" }];

test("the top level is the system, its components and their connections, with valid links, read from entry points and infra only", async () => {
  const root = shopProject();
  const model = fakeModel();
  const level = await createExplainer(root, { call: model.call, model: "fake", effort: "high" }).top();
  assert.equal(level.kind, "top");
  assert.equal(level.system.name, "Shop");
  assert.deepEqual(level.system.links, [{ file: "src/shop/cli.py", startLine: 1, endLine: 15 }]);
  assert.deepEqual(level.components.map((c) => c.id), ["shopper", "order-desk", "cluster"]);
  assert.deepEqual(level.components[1].links, [{ file: "src/shop/cli.py", startLine: 12, endLine: 14 }]);
  assert.deepEqual(level.components[2].links, [{ file: "helm/templates/deployment.yaml", startLine: 1, endLine: 12 }]);
  assert.deepEqual(level.connections, [{ from: "shopper", to: "order-desk", kind: "control", label: "item and quantity" }], "a connection to no part is dropped");
  assert.deepEqual(level.read.files, ["src/shop/cli.py", "Dockerfile", "helm/Chart.yaml", "helm/templates/deployment.yaml"]);
  assert.equal(model.prompts.length, 1);
  assert.equal(model.prompts[0].kind, "explain-top");
  assert.equal(model.prompts[0].prompt.includes("ORDER_ENGINE_MARKER"), false, "no module behind the entry point reaches the top level");
  assert.equal(level.cached, false);
  assert.equal(level.usage.cost, 0.01);
});

test("parts the reader removed are named in the prompt and key the level; none keeps the cached level", async () => {
  const root = shopProject();
  const model = fakeModel();
  const explainer = () => createExplainer(root, { call: model.call, model: "fake", effort: "high" });
  const plain = await explainer().top();
  assert.equal(model.prompts[0].prompt.includes("Removed by the reader"), false);
  assert.equal((await explainer().top({ removed: [] })).key, plain.key, "no removal: the same cached level");
  assert.equal(model.prompts.length, 1);
  const removed = [{ name: "Shop Cluster", ownerName: "Order Desk", reason: "Runs the order desk" }];
  const level = await explainer().top({ removed });
  assert.notEqual(level.key, plain.key);
  assert.equal(model.prompts.length, 2);
  assert.match(model.prompts[1].prompt, /never draw them or an equivalent part again[^]*- Shop Cluster: folded into Order Desk \(Runs the order desk\)/);
  await explainer().open({ node, trail, links: [{ file: "src/shop/cli.py", startLine: 12, endLine: 14 }], known, removed });
  assert.match(model.prompts[2].prompt, /- Shop Cluster: folded into Order Desk/);
});

test("opening a component makes one call that follows its code, keeps connections to known parts, and caches by content", async () => {
  const root = shopProject();
  const model = fakeModel();
  const explainer = createExplainer(root, { call: model.call, model: "fake", effort: "high" });
  const links = [{ file: "src/shop/cli.py", startLine: 12, endLine: 14 }];
  const level = await explainer.open({ node, trail, links, known });
  assert.equal(level.kind, "parts");
  assert.deepEqual(level.parts.map((p) => p.id), ["check"]);
  assert.deepEqual(level.parts[0].links, [{ file: "src/shop/orders.py", startLine: 9, endLine: 17, symbol: "place_order" }]);
  assert.deepEqual(level.connections.map((c) => `${c.from}>${c.to}`), ["shopper>check"], "a connection to an unknown id is dropped");
  assert.equal(model.prompts[0].kind, "explain-parts");
  assert.equal(model.prompts[0].prompt.includes("ORDER_ENGINE_MARKER"), true, "the module behind the entry point is read once its part is opened");
  assert.equal(model.prompts[0].prompt.includes("PAYMENT_MARKER"), false, "one hop only: what that module calls waits for its own open");
  assert.match(model.prompts[0].prompt, /- shopper \(component\): Terminal Shopper/);

  const again = await createExplainer(root, { call: model.call, model: "fake", effort: "high" }).open({ node, trail, links, known });
  assert.equal(model.prompts.length, 1, "a repeat open is free");
  assert.equal(again.cached, true);

  fs.appendFileSync(path.join(root, "src/shop/payments.py"), "\n# an edit outside every span the level read changes nothing\n");
  await createExplainer(root, { call: model.call, model: "fake", effort: "high" }).open({ node, trail, links, known });
  assert.equal(model.prompts.length, 1);
  const orders = path.join(root, "src/shop/orders.py");
  fs.writeFileSync(orders, fs.readFileSync(orders, "utf8").replace("unknown item", "we do not sell"));
  await createExplainer(root, { call: model.call, model: "fake", effort: "high" }).open({ node, trail, links, known });
  assert.equal(model.prompts.length, 2, "an edit to the code the level read regenerates it");

  const scope = explainScope(root);
  for (const { prompt } of model.prompts) for (const marker of AUX_MARKERS) assert.equal(prompt.includes(marker), false, marker);
  for (const file of fs.readdirSync(explainDir(root))) {
    const cached = JSON.parse(fs.readFileSync(path.join(explainDir(root), file), "utf8"));
    for (const link of cached.parts.flatMap((p) => p.links)) assert.equal(inExplainScope(scope, link.file), true, link.file);
  }
});

test("opening a module gives deep-dive facts with links, since a module has no parts", async () => {
  const root = shopProject();
  const model = fakeModel();
  const module = { id: "order-desk-check", name: "Order Check", kind: "module", what: "Checks orders" };
  const level = await createExplainer(root, { call: model.call }).open({ node: module, trail: [...trail, { name: module.name, what: module.what }], links: [{ file: "src/shop/orders.py", startLine: 9, endLine: 17 }], known });
  assert.equal(level.kind, "detail");
  assert.equal(model.prompts[0].kind, "explain-detail");
  assert.equal(model.prompts[0].prompt.includes("PAYMENT_MARKER"), true, "the module's open reaches what it calls");
  assert.deepEqual(level.facts, [{ text: "At most 10 of one item per order", links: [{ file: "src/shop/orders.py", startLine: 9, endLine: 17, symbol: "place_order" }] }]);
});

test("a link outside the evidence fails the level and caches nothing", async () => {
  const root = shopProject();
  await assert.rejects(createExplainer(root, { call: fakeModel({ bad: true }).call }).top(), /cites R1 lines 400-401, outside src\/shop\/cli\.py:1-15/);
  assert.equal(fs.existsSync(explainDir(root)), false);
});

test("a node with no code links cannot be opened", async () => {
  const root = shopProject();
  await assert.rejects(createExplainer(root, { call: fakeModel().call }).open({ node, trail, links: [], known }), /needs at least one source link/);
});
