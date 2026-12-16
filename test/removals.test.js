import assert from "node:assert/strict";
import test from "node:test";
import { forgetRemoval, loadRemovals, recordRemoval, restoreRemoval, saveRemovalStatus, withoutRemoved } from "../src/removals.js";
import { tempProject } from "./helpers.js";

const record = { id: "tracing", name: "Tracing and Telemetry", kind: "component", parentId: "app", ownerId: "server", ownerName: "Server", reason: "Spans are part of serving", before: { nodes: [], connections: [] }, after: { nodeIds: [], connectionIds: [] } };

test("removals are remembered per project, forgotten on undo, and carry the canvas status", () => {
  const root = tempProject();
  assert.deepEqual(loadRemovals(root), { removed: [], status: null });
  recordRemoval(root, record);
  saveRemovalStatus(root, { state: "done", id: "tracing", message: "Removed Tracing and Telemetry" });
  const state = loadRemovals(root);
  assert.deepEqual(state.removed.map((r) => [r.id, r.ownerId]), [["tracing", "server"]]);
  assert.equal(state.status.state, "done");
  recordRemoval(root, { ...record, reason: "again" });
  assert.equal(loadRemovals(root).removed.length, 1, "one record per box");
  forgetRemoval(root, "tracing");
  assert.deepEqual(loadRemovals(root).removed, []);
  assert.equal(loadRemovals(root).status.message, "Removed Tracing and Telemetry");
});

test("a later result never re-adds a removed box or what sits inside it, and its arrows go to the owner", () => {
  const result = {
    isDesign: true,
    nodes: [
      { id: "server", name: "Server", kind: "component", parentId: "app" },
      { id: "tracing-2", name: "Tracing And Telemetry", kind: "component", parentId: "app" },
      { id: "tracing-2-spans", name: "Span Export", kind: "module", parentId: "tracing-2" },
      { id: "store", name: "Store", kind: "component", parentId: "app" },
    ],
    connections: [
      { id: "", fromId: "server", toId: "tracing-2", kind: "data", label: "spans" },
      { id: "", fromId: "tracing-2-spans", toId: "store", kind: "data", label: "exported spans" },
      { id: "", fromId: "server", toId: "store", kind: "data", label: "rows" },
    ],
    removeNodeIds: [], removeConnectionIds: [], intent: [],
  };
  const out = withoutRemoved(result, [record]);
  assert.deepEqual(out.nodes.map((n) => n.id), ["server", "store"]);
  assert.deepEqual(out.connections.map((c) => `${c.fromId}>${c.toId}:${c.label}`), ["server>store:exported spans"], "self-loops and duplicate arrows go");
  assert.equal(withoutRemoved(result, []), result);
});

test("undo puts back every node and arrow a removal changed and takes out what it added", () => {
  const before = {
    nodes: [{ id: "a", name: "A", what: "a", why: "b" }, { id: "x", name: "X", what: "x", why: "y" }],
    connections: [{ id: "ax", fromId: "a", toId: "x", kind: "data", label: "in" }],
  };
  const design = {
    version: 1, floor: "module",
    nodes: [{ id: "a", name: "A", what: "a and x", why: "b" }, { id: "b", name: "B", what: "b", why: "c" }],
    connections: [{ id: "ab", fromId: "a", toId: "b", kind: "data", label: "folded" }, { id: "keep", fromId: "b", toId: "a", kind: "data", label: "back" }],
  };
  const restored = restoreRemoval(design, { before, after: { nodeIds: ["a"], connectionIds: ["ab"] } });
  assert.deepEqual(restored.nodes.map((n) => [n.id, n.what]), [["a", "a"], ["b", "b"], ["x", "x"]]);
  assert.deepEqual(restored.connections.map((c) => c.id).sort(), ["ax", "keep"]);
});
