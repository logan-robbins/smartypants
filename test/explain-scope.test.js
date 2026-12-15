import assert from "node:assert/strict";
import test from "node:test";
import { explainScope, inExplainScope, isAuxiliary } from "../src/explain-scope.js";
import { shopProject } from "./helpers.js";

test("auxiliary files are tests, fixtures, docs, scripts, benchmarks and examples", () => {
  for (const file of ["tests/test_a.py", "src/a_test.go", "docs/x.py", "scripts/seed.py", "benchmarks/b.py", "examples/e.py", "README.md", "src/notes.txt", "tools/gen.py"]) {
    assert.equal(isAuxiliary(file), true, file);
  }
  for (const file of ["src/shop/orders.py", "Dockerfile", "helm/templates/deployment.yaml"]) {
    assert.equal(isAuxiliary(file), false, file);
  }
});

test("the explainer reads source inside include and infrastructure anywhere, nothing else", () => {
  const root = shopProject();
  const scope = explainScope(root);
  assert.deepEqual(scope.source, ["src/shop/__init__.py", "src/shop/cli.py", "src/shop/orders.py", "src/shop/payments.py"]);
  assert.deepEqual(scope.infra, ["Dockerfile", "helm/Chart.yaml", "helm/templates/deployment.yaml"]);
  assert.deepEqual(scope.manifests, ["pyproject.toml"]);
  for (const file of ["tests/test_orders.py", "tests/fixtures/values.yaml", "docs/guide.md", "README.md", "scripts/seed.py", "benchmarks/bench_orders.py", "pyproject.toml"]) {
    assert.equal(inExplainScope(scope, file), false, file);
  }
});
