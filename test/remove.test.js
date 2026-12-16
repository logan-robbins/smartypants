import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { loadDesign, saveDesign, designPath } from "../src/model.js";
import { loadRemovals } from "../src/removals.js";
import { REMOVE_SCHEMA, removalContext, removePrompt, restoreLastRemoval, runRemove } from "../src/remove.js";
import { tempProject } from "./helpers.js";

const node = (id, name, kind, parentId, notes = [], extra = {}) => ({
  id, name, kind, parentId, what: `${name} does its job`, why: `${name} changes on its own`, shape: "service", blurb: `${name} blurb`, tier: "service", zone: "", notes, flags: [], ...extra,
});

/** app > {Intake (a), Tracing (x) > {Span Export (xm), Span Store (xs)}, Server (b), Billing (c)}; a -> x -> b, c -> b. */
function project() {
  const root = tempProject();
  saveDesign(root, {
    version: 1, floor: "module",
    nodes: [
      node("app", "Shop", "system", null),
      node("a", "Intake", "component", "app", ["src/intake.py:1-20"]),
      node("x", "Tracing", "component", "app", ["Wraps every request in a span src/trace.py:1-40", "src/trace_cfg.py:3-9"]),
      node("xm", "Span Export", "module", "x", ["src/export.py:1-30"]),
      node("xs", "Span Store", "module", "x", ["src/spans.py:1-12"]),
      node("b", "Server", "component", "app", ["src/server.py:1-80"]),
      node("c", "Billing", "component", "app", ["src/billing.py:1-50"]),
    ],
    connections: [
      { id: "ax", fromId: "a", toId: "x", kind: "data", label: "requests" },
      { id: "xb", fromId: "x", toId: "b", kind: "data", label: "traced requests" },
      { id: "cb", fromId: "c", toId: "b", kind: "data", label: "invoices" },
    ],
    unmappedFlags: [],
  });
  return root;
}

const answer = (extra = {}) => ({
  job: "Wraps each request in a span on its way to the server",
  ownerId: "b",
  nodes: [{ ...node("b", "Server", "component", "app"), what: "Serves each request and records a span for it", why: "Serving and tracing a request change together", blurb: "Serves and traces requests", notes: [] }],
  removeNodeIds: ["x", "xm", "xs"],
  connections: [{ id: "", fromId: "a", toId: "b", kind: "data", label: "requests to serve and trace" }],
  removeConnectionIds: [],
  ...extra,
});

const fake = (json) => {
  const calls = [];
  return { calls, call: async (request) => { calls.push(request); return { json, usage: { costUsd: 0.01 } }; } };
};

test("A -> X -> B: removing X gives A -> B with the new label, X's links on its owner, and nothing else changes", async () => {
  const root = project();
  const before = loadDesign(root);
  const { call, calls } = fake(answer());
  const { design, record } = await runRemove({ root, nodeId: "x", call });
  assert.equal(calls.length, 1, "one model call per removal");
  assert.equal(calls[0].schema, REMOVE_SCHEMA);
  assert.deepEqual(design.nodes.map((n) => n.id), ["app", "a", "b", "c"]);
  assert.deepEqual(design.connections.map((c) => `${c.fromId}>${c.toId}:${c.label}`).sort(), ["a>b:requests to serve and trace", "c>b:invoices"]);
  const ids = new Set(design.nodes.map((n) => n.id));
  for (const c of design.connections) assert.ok(ids.has(c.fromId) && ids.has(c.toId), `no dangling end on ${c.id}`);
  for (const n of design.nodes) assert.ok(!n.parentId || ids.has(n.parentId), `no orphan ${n.id}`);
  const server = design.nodes.find((n) => n.id === "b");
  assert.equal(server.what, "Serves each request and records a span for it");
  const links = server.notes.join(" ");
  for (const link of ["src/server.py:1-80", "src/trace.py:1-40", "src/trace_cfg.py:3-9", "src/export.py:1-30", "src/spans.py:1-12"]) assert.ok(links.includes(link), `${link} on the owner`);
  // Nothing else changes but the flow numbering, which closes the removed box's gap.
  assert.deepEqual(before.nodes.map((n) => `${n.id}${n.step}`), ["app#0", "a#1", "x#2", "xm#2.1", "xs#2.2", "b#3", "c#4"]);
  assert.deepEqual(design.nodes.map((n) => `${n.id}${n.step}`), ["app#0", "a#1", "b#2", "c#3"]);
  const unnumbered = ({ step, ...rest }) => rest;
  for (const id of ["app", "a", "c"]) assert.deepEqual(unnumbered(design.nodes.find((n) => n.id === id)), unnumbered(before.nodes.find((n) => n.id === id)), `${id} unchanged`);
  assert.deepEqual(design.connections.find((c) => c.id === "cb"), before.connections.find((c) => c.id === "cb"));
  assert.equal(record.ownerName, "Server");
  assert.deepEqual(loadRemovals(root).removed.map((r) => [r.id, r.ownerId]), [["x", "b"]]);
});

test("a box with children leaves nothing orphaned: a child that still matters moves to a new parent", async () => {
  const root = project();
  const { call } = fake(answer({
    removeNodeIds: ["x", "xm"],
    nodes: [...answer().nodes, { ...node("xs", "Span Store", "module", "b"), notes: [] }],
  }));
  const { design } = await runRemove({ root, nodeId: "x", call });
  assert.equal(design.nodes.find((n) => n.id === "xs").parentId, "b");
  assert.ok(!design.nodes.some((n) => n.id === "xm"));
  const ids = new Set(design.nodes.map((n) => n.id));
  for (const n of design.nodes) assert.ok(!n.parentId || ids.has(n.parentId), `no orphan ${n.id}`);
  assert.ok(design.nodes.find((n) => n.id === "b").notes.join(" ").includes("src/export.py:1-30"));
  assert.ok(!design.nodes.find((n) => n.id === "b").notes.join(" ").includes("src/spans.py:1-12"), "a moved child keeps its own links");
});

test("a child neither listed nor moved folds up with the box", async () => {
  const root = project();
  const { design } = await runRemove({ root, nodeId: "x", call: fake(answer({ removeNodeIds: ["x"] })).call });
  assert.deepEqual(design.nodes.map((n) => n.id), ["app", "a", "b", "c"]);
  assert.ok(design.nodes.find((n) => n.id === "b").notes.join(" ").includes("src/spans.py:1-12"));
});

const bad = [
  ["moves a child under a box that is folded away", { removeNodeIds: ["x", "xm"], nodes: [...answer().nodes, { ...node("xs", "Span Store", "module", "xm"), notes: [] }] }, /under "xm", which will not be on the diagram/],
  ["moves a module straight under the system", { removeNodeIds: ["x", "xm"], nodes: [...answer().nodes, { ...node("xs", "Span Store", "module", "app"), notes: [] }] }, /a module cannot sit inside a system/],
  ["names an owner off the diagram", { ownerId: "ghost" }, /owner "ghost" is not on the diagram/],
  ["picks an owner that does not touch the box", { ownerId: "c", nodes: [] }, /neither its parent nor/],
  ["draws an arrow to a removed box", { connections: [{ id: "", fromId: "a", toId: "xm", kind: "data", label: "x" }] }, /one end will not be on the diagram/],
  ["rewrites an unrelated box", { nodes: [...answer().nodes, { ...node("c", "Billing", "component", "app"), what: "new", why: "other", notes: [] }] }, /Billing.*does not touch/],
  ["renames a box that is not the owner", { nodes: [{ ...node("a", "Front Door", "component", "app"), notes: [] }] }, /renames "Intake"/],
  ["forgets to remove the box", { removeNodeIds: ["xm"] }, /does not remove it/],
  ["removes an arrow off the diagram", { removeConnectionIds: ["nope"] }, /arrow "nope"/],
];

for (const [what, change, error] of bad) {
  test(`a bad answer applies nothing: it ${what}`, async () => {
    const root = project();
    const file = fs.readFileSync(designPath(root), "utf8");
    await assert.rejects(runRemove({ root, nodeId: "x", call: fake(answer(change)).call }), error);
    assert.equal(fs.readFileSync(designPath(root), "utf8"), file, "design untouched");
    assert.deepEqual(loadRemovals(root).removed, []);
  });
}

test("a new arrow beside an existing one adds to its label; an update by id replaces it", async () => {
  const root = project();
  const design = loadDesign(root);
  saveDesign(root, { ...design, connections: [...design.connections, { id: "ab", fromId: "a", toId: "b", kind: "data", label: "health checks" }] });
  const { design: merged, record } = await runRemove({ root, nodeId: "x", call: fake(answer()).call });
  assert.deepEqual(merged.connections.filter((c) => c.fromId === "a" && c.toId === "b").map((c) => [c.id, c.label]), [["ab", "health checks and requests to serve and trace"]]);
  assert.deepEqual(restoreLastRemoval({ root }).design.connections.find((c) => c.id === "ab").label, "health checks", "undo puts the old label back");
  assert.ok(record.after.connectionIds.includes("ab"));
  const { design: replaced } = await runRemove({ root, nodeId: "x", call: fake(answer({ connections: [{ id: "ab", fromId: "a", toId: "b", kind: "data", label: "requests and health checks" }] })).call });
  assert.equal(replaced.connections.find((c) => c.id === "ab").label, "requests and health checks");
});

test("a component folds into its parent or another component, never into a module it talks to", async () => {
  const root = project();
  const design = loadDesign(root);
  saveDesign(root, { ...design, nodes: [...design.nodes, node("bm", "Request Handler", "module", "b")], connections: [...design.connections, { id: "xbm", fromId: "x", toId: "bm", kind: "data", label: "spans" }] });
  const file = fs.readFileSync(designPath(root), "utf8");
  await assert.rejects(runRemove({ root, nodeId: "x", call: fake(answer({ ownerId: "bm", nodes: [] })).call }), /"Request Handler" is a module; a component folds into its parent or another component/);
  assert.equal(fs.readFileSync(designPath(root), "utf8"), file);
  const { design: folded } = await runRemove({ root, nodeId: "x", call: fake(answer({ ownerId: "app", nodes: [] })).call });
  assert.ok(folded.nodes.find((n) => n.id === "app").notes.join(" ").includes("src/trace.py:1-40"), "the parent may own it");
});

test("the system box cannot be removed and the call is never made", async () => {
  const root = project();
  const { call, calls } = fake(answer());
  await assert.rejects(runRemove({ root, nodeId: "app", call }), /whole system/);
  await assert.rejects(runRemove({ root, nodeId: "ghost", call }), /no part "ghost"/);
  assert.equal(calls.length, 0);
});

test("undo restores the box, its insides and its arrows exactly, and it is no longer sticky", async () => {
  const root = project();
  const before = loadDesign(root);
  await runRemove({ root, nodeId: "x", call: fake(answer()).call });
  const { design, record } = restoreLastRemoval({ root });
  assert.equal(record.id, "x");
  const sort = (list) => [...list].sort((p, q) => p.id.localeCompare(q.id));
  assert.deepEqual(sort(design.nodes), sort(before.nodes));
  assert.deepEqual(sort(design.connections), sort(before.connections));
  assert.deepEqual(loadRemovals(root).removed, []);
  assert.throws(() => restoreLastRemoval({ root }), /nothing was removed/);
});

test("the prompt carries the box, its neighbours' links, the reasoning steps and earlier removals", () => {
  const root = project();
  const context = removalContext(loadDesign(root), "x");
  const prompt = removePrompt(context, [{ name: "Logging", ownerName: "Server", reason: "Logs are part of serving" }]);
  for (const text of ["Tracing", "src/trace.py:1-40", "src/server.py:1-80", "[ax]", "[xb]", "Span Export", "most natural owner", "Logging, folded into Server"]) assert.ok(prompt.includes(text), text);
  assert.ok(!prompt.includes("src/billing.py"), "an unrelated box's links stay out");
});

test("undo after a removal deep inside the flow puts back every step label exactly, siblings included", async () => {
  const root = project();
  // Remove Server (#3) into Tracing: Billing moves up to #3. Undo appends Server back last,
  // so only the recorded labels can put it before Billing again.
  const answerB = {
    job: "Serves each traced request", ownerId: "x",
    nodes: [{ ...node("x", "Tracing", "component", "app"), what: "Wraps each request in a span and serves it", why: "Tracing and serving change together", blurb: "Traces and serves requests", notes: [] }],
    removeNodeIds: ["b"], connections: [{ id: "", fromId: "c", toId: "x", kind: "data", label: "invoices" }], removeConnectionIds: [],
  };
  const before = loadDesign(root);
  const { design } = await runRemove({ root, nodeId: "b", call: fake(answerB).call });
  assert.deepEqual(design.nodes.map((n) => `${n.id}${n.step}`), ["app#0", "a#1", "x#2", "xm#2.1", "xs#2.2", "c#3"]);
  const restored = restoreLastRemoval({ root }).design;
  assert.deepEqual(restored.nodes.map((n) => `${n.id}${n.step}`).sort(), before.nodes.map((n) => `${n.id}${n.step}`).sort());
  assert.deepEqual(loadRemovals(root).removed, []);
});

test("the prompt shows each box's flow step", () => {
  const prompt = removePrompt(removalContext(loadDesign(project()), "x"), []);
  assert.match(prompt, /x \| Tracing \| component \| step #2/);
});
