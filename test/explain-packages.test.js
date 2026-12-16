import assert from "node:assert/strict";
import test from "node:test";
import { entryFiles } from "../src/explain-evidence.js";
import { fileEdges, packageFiles, packageMap, packageRoots, renderFileEdges, renderPackageMap } from "../src/explain-packages.js";
import { loadExplainSource } from "../src/explain-scope.js";
import { notesProject, shopProject } from "./helpers.js";

function notesMap() {
  const { scope, snapshot, semantic } = loadExplainSource(notesProject());
  return packageMap(snapshot, semantic, scope, entryFiles(snapshot, semantic));
}

test("roots are the include paths, past directories that only wrap one other", () => {
  assert.deepEqual(packageRoots({ include: ["src/notes"], source: ["src/notes/cli.py", "src/notes/engine/read.py"] }), ["src/notes"]);
  assert.deepEqual(packageRoots({ include: ["src"], source: ["src/notes/__init__.py", "src/notes/cli.py"] }), ["src/notes"]);
  assert.deepEqual(packageRoots({ include: null, source: ["src/a/x.py", "src/b/y.py"] }), ["src"]);
});

test("the package map names first-level packages and modules with sizes, names and edges", () => {
  const map = notesMap();
  assert.deepEqual(map.map((p) => p.name), ["cli.py", "engine/", "settings.py", "store/"]);
  const engine = map.find((p) => p.name === "engine/");
  assert.deepEqual(engine.files, ["src/notes/engine/__init__.py", "src/notes/engine/ingest.py", "src/notes/engine/read.py"]);
  assert.equal(engine.definitions, 3);
  assert.deepEqual([...engine.public].sort(), ["extract_claims", "recall", "remember"]);
  assert.deepEqual(engine.uses.map((u) => u.name), ["store/", "settings.py"]);
  assert.equal(engine.uses[0].kinds.import >= 1 && engine.uses[0].kinds.call >= 1, true, JSON.stringify(engine.uses));
  assert.deepEqual(engine.usedBy.map((u) => u.name), ["cli.py"]);
  assert.deepEqual(map.find((p) => p.name === "cli.py").entries, ["src/notes/cli.py"]);
  assert.deepEqual(map.find((p) => p.name === "store/").usedBy.map((u) => u.name), ["engine/"]);
});

test("the rendered map carries names, edges and file refs, never code", () => {
  const map = notesMap();
  const text = renderPackageMap(map, (file) => (file === "src/notes/engine/ingest.py" ? "R7" : null));
  assert.match(text, /- package engine\/: 3 files, 3 functions and classes/);
  assert.match(text, /uses: store\/ \(call \d+, import \d+/);
  assert.match(text, /used by: cli\.py/);
  assert.match(text, /\[R7\] src\/notes\/engine\/ingest\.py/);
  assert.equal(text.includes("INGEST_ENGINE_MARKER"), false);
  assert.equal(text.includes("STORE_FILE_MARKER"), false);
  assert.equal(text.includes("def "), false);
  assert.equal(text.includes("tests/"), false, "tests never reach the map");
});

test("a package file names its siblings; a first-level module names none", () => {
  const map = notesMap();
  assert.deepEqual(packageFiles(map, "src/notes/engine/ingest.py"), ["src/notes/engine/__init__.py", "src/notes/engine/read.py"]);
  assert.deepEqual(packageFiles(map, "src/notes/cli.py"), []);
  assert.deepEqual(packageFiles(map, "Dockerfile"), []);
});

test("a package's inner edges say which file uses which", () => {
  const { scope, snapshot, semantic } = loadExplainSource(notesProject());
  const map = packageMap(snapshot, semantic, scope, entryFiles(snapshot, semantic));
  const engine = map.find((p) => p.name === "engine/");
  const rows = fileEdges(semantic, engine.files);
  assert.deepEqual(rows.map((r) => `${r.from} -> ${r.to}`).sort(), ["src/notes/engine/__init__.py -> src/notes/engine/ingest.py", "src/notes/engine/__init__.py -> src/notes/engine/read.py"]);
  const text = renderFileEdges(engine, rows);
  assert.match(text, /^Inside package engine\/ \(3 files\)/);
  assert.match(text, /- engine\/__init__\.py uses engine\/ingest\.py \(.*import 1/);
  assert.equal(text.includes("def "), false);
});

test("a flat package maps each module on its own", () => {
  const { scope, snapshot, semantic } = loadExplainSource(shopProject());
  const map = packageMap(snapshot, semantic, scope, entryFiles(snapshot, semantic));
  assert.deepEqual(map.map((p) => p.name), ["cli.py", "orders.py", "payments.py"]);
  assert.deepEqual(map.find((p) => p.name === "orders.py").uses.map((u) => u.name), ["payments.py"]);
});
