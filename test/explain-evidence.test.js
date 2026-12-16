import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { entryFiles, evidenceHash, nodeEvidence, renderEvidence, resolveLinks, topEvidence } from "../src/explain-evidence.js";
import { packageMap } from "../src/explain-packages.js";
import { loadExplainSource } from "../src/explain-scope.js";
import { notesProject, shopProject } from "./helpers.js";

const AUX_MARKERS = ["TEST_MARKER", "FIXTURE_MARKER", "DOCS_MARKER", "README_MARKER", "SCRIPT_MARKER", "BENCH_MARKER"];

test("the snapshot holds source and infra only", () => {
  const { snapshot } = loadExplainSource(shopProject());
  assert.deepEqual([...snapshot.files.keys()].sort(), ["Dockerfile", "helm/Chart.yaml", "helm/templates/deployment.yaml", "src/shop/__init__.py", "src/shop/cli.py", "src/shop/orders.py", "src/shop/payments.py"]);
});

test("the top level reads entry points and infra, never a module behind an entry point", () => {
  const { scope, snapshot, semantic } = loadExplainSource(shopProject());
  assert.deepEqual(entryFiles(snapshot, semantic), ["src/shop/cli.py"]);
  const evidence = topEvidence(snapshot, semantic, scope);
  assert.deepEqual(evidence.blocks.filter((b) => b.text != null).map((b) => b.file), ["src/shop/cli.py", "Dockerfile", "helm/Chart.yaml", "helm/templates/deployment.yaml"]);
  assert.deepEqual(evidence.blocks.filter((b) => b.listed).map((b) => [b.file, b.text]), [["src/shop/orders.py", null], ["src/shop/payments.py", null]], "the modules behind it are citable by location only");
  const text = renderEvidence(evidence);
  assert.equal(text.includes("def main(argv=None):"), true);
  assert.equal(text.includes("ORDER_ENGINE_MARKER"), false, "orders.py sits behind the entry point");
  assert.equal(text.includes("PAYMENT_MARKER"), false);
  for (const marker of AUX_MARKERS) assert.equal(text.includes(marker), false, marker);
});

test("the top level maps the packages behind the entry point by name and edge, never by code", () => {
  const { scope, snapshot, semantic } = loadExplainSource(notesProject());
  const evidence = topEvidence(snapshot, semantic, scope);
  assert.deepEqual([...new Set(evidence.blocks.filter((b) => b.text != null).map((b) => b.file))], ["src/notes/cli.py", "Dockerfile"]);
  const text = renderEvidence(evidence);
  assert.match(text, /- package engine\/: 3 files/);
  assert.match(text, /- package store\/: 2 files/);
  assert.match(text, /engine\/[^\n]*\n(?:  [^\n]*\n)*  uses: store\/ \(call \d+, import \d+/);
  assert.match(text, /used by: cli\.py/);
  const ingest = evidence.blocks.find((b) => b.file === "src/notes/engine/ingest.py");
  assert.equal(ingest.text, null);
  assert.match(text, new RegExp(`\\[${ingest.ref}\\] src/notes/engine/ingest\\.py`), "a package file is citable by its ref");
  assert.equal(text.includes(`[${ingest.ref}] src/notes/engine/ingest.py:1-`), false, "listed files have no block of their own");
  for (const marker of ["INGEST_ENGINE_MARKER", "STORE_FILE_MARKER", "def extract_claims", "MAX_NOTE = 200"]) assert.equal(text.includes(marker), false, marker);
  assert.deepEqual(resolveLinks(evidence, [{ ref: ingest.ref, startLine: 0, endLine: 0 }]), [{ file: "src/notes/engine/ingest.py", startLine: 1, endLine: 16 }]);
});

test("a component linked to a package file opens the whole package before anything outside it", () => {
  const { scope, snapshot, semantic } = loadExplainSource(notesProject());
  const packages = packageMap(snapshot, semantic, scope, entryFiles(snapshot, semantic));
  const evidence = nodeEvidence(snapshot, semantic, [{ file: "src/notes/engine/ingest.py", startLine: 1, endLine: 16 }], { packages });
  const own = ["src/notes/engine/__init__.py", "src/notes/engine/ingest.py", "src/notes/engine/read.py"];
  assert.deepEqual(evidence.blocks.slice(0, 3).map((b) => b.file), own, "the package's own files come first");
  assert.equal(evidence.blocks.slice(3).some((b) => own.includes(b.file)), false);
  assert.match(evidence.blocks[1].label, /^package engine\/ file src\/notes\/engine\/ingest\.py \(its opening lines; defines extract_claims, remember\)$/);
  assert.equal(evidence.blocks.slice(3).some((b) => b.file === "src/notes/store/files.py"), true, "then what the package calls outside itself");
  const text = renderEvidence(evidence);
  assert.match(text, /def recall\(query\):/, "an unlinked file of the package is read");
  assert.match(text, /Inside package engine\/ \(3 files\)/);
  assert.match(text, /- engine\/__init__\.py uses engine\/read\.py/);
  assert.ok(text.indexOf("Inside package engine/") > text.lastIndexOf("[R"), "the file edges follow the blocks");
});

test("a narrow link, or a module's open, never opens the package around it", () => {
  const { scope, snapshot, semantic } = loadExplainSource(notesProject());
  const packages = packageMap(snapshot, semantic, scope, entryFiles(snapshot, semantic));
  const narrow = nodeEvidence(snapshot, semantic, [{ file: "src/notes/engine/ingest.py", startLine: 10, endLine: 15 }], { packages });
  assert.equal(narrow.blocks.some((b) => b.file === "src/notes/engine/read.py"), false);
  assert.equal(narrow.map, undefined);
  const module = nodeEvidence(snapshot, semantic, [{ file: "src/notes/engine/ingest.py", startLine: 1, endLine: 16 }]);
  assert.equal(module.blocks.some((b) => b.file === "src/notes/engine/read.py"), false);
  assert.equal(module.blocks[0].text.includes("INGEST_ENGINE_MARKER"), true, "a module reads its whole file");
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

function toolProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "smartypants-explain-tool-"));
  const files = {
    "smartypants.config.json": JSON.stringify({ flavor: "claude", include: ["src/svc"] }),
    "pyproject.toml": "[project]\nname = \"svc\"\n",
    "src/svc/__init__.py": "",
    "src/svc/app.py": "class App:\n    def tool(self):\n        return lambda f: f\n\n\napp = App()\n",
    "src/svc/server.py": [
      "from svc.app import app",
      "from svc.engine import engine",
      "",
      "INSTRUCTIONS = (",
      "    \"Place an order with the place tool. Check status with lookup_status. \"",
      "    \"Every order is final.\"",
      ")",
      "",
      "",
      "@app.tool()",
      "def svc_place(item):",
      "    return engine.place(item)",
      "",
      "",
      "def lookup_status(order_id):",
      "    return \"STATUS_MARKER\"",
      "",
      "",
      "def order():",
      "    return \"PLAIN_WORD_MARKER\"",
      "",
    ].join("\n"),
    "src/svc/engine.py": [
      "def charge(item):",
      "    return \"CHARGE_MARKER\"",
      "",
      "",
      "class Engine:",
      "    def place(self, item):",
      "        return charge(item)",
      "",
      "",
      "engine = Engine()",
      "",
    ].join("\n"),
  };
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}

test("prose that names a tool reaches its handler, the method it delegates to, and what that calls", () => {
  const { snapshot, semantic } = loadExplainSource(toolProject());
  const evidence = nodeEvidence(snapshot, semantic, [{ file: "src/svc/server.py", startLine: 4, endLine: 7 }]);
  const byLabel = (re) => evidence.blocks.find((b) => re.test(b.label));
  assert.equal(evidence.blocks[0].file, "src/svc/server.py");
  const handler = byLabel(/registered handler for "place"/);
  assert.deepEqual([handler.file, handler.startLine, handler.endLine, handler.symbol], ["src/svc/server.py", 10, 12, "svc_place"]);
  const method = byLabel(/Engine\.place \(the \.place\(\) that handler svc_place delegates to\)/);
  assert.deepEqual([method.file, method.startLine, method.endLine], ["src/svc/engine.py", 6, 7]);
  assert.ok(byLabel(/named "lookup_status"/), "a code-like name resolves to its definition");
  const text = renderEvidence(evidence);
  assert.equal(text.includes("CHARGE_MARKER"), true, "one hop out of the delegated method");
  assert.equal(text.includes("PLAIN_WORD_MARKER"), false, "a plain English word names no plain function");
  assert.deepEqual(resolveLinks(evidence, [{ ref: method.ref, startLine: 0, endLine: 0 }]), [{ file: "src/svc/engine.py", startLine: 6, endLine: 7, symbol: "place" }]);
});

test("a linked tool handler reaches the method it delegates to through an object the index cannot type", () => {
  const { snapshot, semantic } = loadExplainSource(toolProject());
  const evidence = nodeEvidence(snapshot, semantic, [{ file: "src/svc/server.py", startLine: 12, endLine: 12 }]);
  const method = evidence.blocks.find((b) => /Engine\.place \(the \.place\(\) that handler svc_place delegates to\)/.test(b.label));
  assert.deepEqual([method.file, method.startLine, method.endLine], ["src/svc/engine.py", 6, 7]);
  assert.equal(renderEvidence(evidence).includes("CHARGE_MARKER"), true);
});
