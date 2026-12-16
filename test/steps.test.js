import assert from "node:assert/strict";
import test from "node:test";
import { childStep, isStep, numberSteps, stepPath } from "../src/steps.js";

const node = (id, parentId, step) => ({ id, parentId, kind: parentId ? "component" : "system", ...(step ? { step } : {}) });
const steps = (design) => Object.fromEntries(design.nodes.map((n) => [n.id, n.step]));

test("labels read #N and #N.M, and a child label nests under its parent's", () => {
  assert.equal(isStep("#3"), true);
  assert.equal(isStep("#3.2"), true);
  assert.equal(isStep("3.2"), false);
  assert.equal(isStep("#3."), false);
  assert.deepEqual(stepPath("#3.12"), [3, 12]);
  assert.equal(stepPath("nope"), null);
  assert.equal(childStep(null, 4), "#4");
  assert.equal(childStep("#4", 2), "#4.2");
});

test("the system is #0, its components #1..#k in label order, their modules #N.1..#N.k", () => {
  const design = {
    nodes: [
      node("sys", null),
      node("store", "sys", "#3"),
      node("api", "sys", "#1"),
      node("engine", "sys", "#2"),
      node("write", "engine", "#9.2"),
      node("read", "engine", "#9.1"),
    ],
  };
  assert.deepEqual(steps(numberSteps(design)), { sys: "#0", api: "#1", engine: "#2", store: "#3", read: "#2.1", write: "#2.2" });
});

test("a gap left by a removed box closes, so every level stays contiguous", () => {
  const design = { nodes: [node("sys", null, "#0"), node("a", "sys", "#1"), node("c", "sys", "#3"), node("d", "sys", "#4"), node("c1", "c", "#3.1")] };
  assert.deepEqual(steps(numberSteps(design)), { sys: "#0", a: "#1", c: "#2", d: "#3", c1: "#2.1" });
});

test("unlabelled boxes follow the labelled ones in design order; ties keep design order", () => {
  const design = { nodes: [node("sys", null), node("x", "sys"), node("b", "sys", "#2"), node("a", "sys", "#2"), node("y", "sys")] };
  assert.deepEqual(steps(numberSteps(design)), { sys: "#0", b: "#1", a: "#2", x: "#3", y: "#4" });
});

test("a box moved to a new parent takes that parent's prefix and joins its numbering", () => {
  const design = { nodes: [node("sys", null, "#0"), node("p", "sys", "#1"), node("q", "sys", "#2"), node("p1", "p", "#1.1"), node("moved", "p", "#2.1")] };
  assert.deepEqual(steps(numberSteps(design)), { sys: "#0", p: "#1", q: "#2", p1: "#1.1", moved: "#1.2" });
});

test("an already numbered design comes back as the same object", () => {
  const design = numberSteps({ nodes: [node("sys", null), node("a", "sys"), node("a1", "a")] });
  assert.equal(numberSteps(design), design);
  assert.deepEqual(numberSteps({ nodes: [] }), { nodes: [] });
});
