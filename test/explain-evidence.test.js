import assert from "node:assert/strict";
import test from "node:test";
import { entryFiles, evidenceHash, nodeEvidence, renderEvidence, resolveLinks, topEvidence } from "../src/explain-evidence.js";
import { loadExplainSource } from "../src/explain-scope.js";
import { shopProject } from "./helpers.js";

const AUX_MARKERS = ["TEST_MARKER", "FIXTURE_MARKER", "DOCS_MARKER", "README_MARKER", "SCRIPT_MARKER", "BENCH_MARKER"];

test("the snapshot holds source and infra only", () => {
  const { snapshot } = loadExplainSource(shopProject());
  assert.deepEqual([...snapshot.files.keys()].sort(), ["Dockerfile", "helm/Chart.yaml", "helm/templates/deployment.yaml", "src/shop/__init__.py", "src/shop/cli.py", "src/shop/orders.py", "src/shop/payments.py"]);
});

test("the top level reads entry points and infra, never a module behind an entry point", () => {
  const { scope, snapshot, semantic } = loadExplainSource(shopProject());
  assert.deepEqual(entryFiles(snapshot, semantic), ["src/shop/cli.py"]);
  const evidence = topEvidence(snapshot, semantic, scope);
  assert.deepEqual(evidence.blocks.map((b) => b.file), ["src/shop/cli.py", "Dockerfile", "helm/Chart.yaml", "helm/templates/deployment.yaml"]);
  const text = renderEvidence(evidence);
  assert.equal(text.includes("def main(argv=None):"), true);
  assert.equal(text.includes("ORDER_ENGINE_MARKER"), false, "orders.py sits behind the entry point");
  assert.equal(text.includes("PAYMENT_MARKER"), false);
  for (const marker of AUX_MARKERS) assert.equal(text.includes(marker), false, marker);
});

test("opening a node follows calls and imports out of the code it links to", () => {
  const { snapshot, semantic } = loadExplainSource(shopProject());
  const evidence = nodeEvidence(snapshot, semantic, [{ file: "src/shop/cli.py", startLine: 7, endLine: 14, symbol: "main" }]);
  const text = renderEvidence(evidence);
  assert.equal(evidence.blocks[0].file, "src/shop/cli.py");
  assert.equal(text.includes("ORDER_ENGINE_MARKER"), true, "place_order is called from main");
  assert.equal(text.includes("PAYMENT_MARKER"), false, "charge is two hops away; it is read when place_order is opened");
  const deeper = renderEvidence(nodeEvidence(snapshot, semantic, [{ file: "src/shop/orders.py", startLine: 9, endLine: 17, symbol: "place_order" }]));
  assert.equal(deeper.includes("PAYMENT_MARKER"), true);
  assert.equal(deeper.includes("MAX_QUANTITY = 10"), true, "the limits it references come with it");
  for (const marker of AUX_MARKERS) assert.equal(deeper.includes(marker), false, marker);
});

test("links resolve inside a cited block and fail outside it", () => {
  const { snapshot, semantic } = loadExplainSource(shopProject());
  const evidence = nodeEvidence(snapshot, semantic, [{ file: "src/shop/cli.py", startLine: 7, endLine: 14, symbol: "main" }]);
  const ref = evidence.blocks.find((b) => b.symbol === "place_order").ref;
  assert.deepEqual(resolveLinks(evidence, [{ ref, startLine: 10, endLine: 13 }]), [{ file: "src/shop/orders.py", startLine: 10, endLine: 13, symbol: "place_order" }]);
  assert.deepEqual(resolveLinks(evidence, [{ ref: "R1", startLine: 0, endLine: 0 }]), [{ file: "src/shop/cli.py", startLine: 7, endLine: 14, symbol: "main" }]);
  assert.throws(() => resolveLinks(evidence, [{ ref, startLine: 1, endLine: 30 }]), /outside src\/shop\/orders\.py:9-17/);
  assert.throws(() => resolveLinks(evidence, [{ ref: "R99", startLine: 1, endLine: 2 }]), /unknown ref/);
  assert.throws(() => resolveLinks(evidence, []), /no source links/);
});

test("the evidence hash changes when the code it read changes", () => {
  const root = shopProject();
  const a = loadExplainSource(root);
  const before = evidenceHash(topEvidence(a.snapshot, a.semantic, a.scope));
  assert.equal(evidenceHash(topEvidence(a.snapshot, a.semantic, a.scope)), before);
  const b = loadExplainSource(root);
  b.snapshot.files.set("src/shop/cli.py", `${b.snapshot.files.get("src/shop/cli.py")}\n# edited\n`);
  assert.notEqual(evidenceHash(topEvidence(b.snapshot, b.semantic, b.scope)), before);
});
