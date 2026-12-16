import assert from "node:assert/strict";
import test from "node:test";
import { runCatchup } from "../src/catchup.js";
import { createExplainer } from "../src/explain.js";
import { loadDesign, saveDesign } from "../src/model.js";
import { recordRemoval } from "../src/removals.js";
import { replaceStale } from "../src/replace-stale.js";
import { notesProject } from "./helpers.js";

const box = (id, name, kind, parentId, notes = [], extra = {}) => ({ id, name, kind, parentId, what: `${name} does its job`, why: `${name} is its own concern`, shape: "service", tier: "service", notes, flags: [], ...extra });
const flow = (id, fromId, toId, label) => ({ id, fromId, toId, kind: "data", label });

test("an old code-drawn part the answer replaced leaves; its insides and arrows move to the part sharing its files", () => {
  const design = {
    nodes: [
      box("app", "App", "system", null, ["src/app.py:1-9"]),
      box("core", "Core", "component", "app", ["src/a.py:1-9", "src/b.py:1-9"]),
      box("engine", "Engine", "component", "app", ["src/a.py:1-40", "src/b.py:3-7"]),
      box("other", "Other", "component", "app", ["src/a.py:1-2"]),
      box("core-step", "Core Step", "module", "core", ["src/a.py:2-4"]),
      box("chat", "Chat Box", "component", "app", []),
      box("lost", "Lost Part", "component", "app", ["src/gone.py:1-3"]),
      box("lost-in", "Lost Inside", "module", "lost", ["src/gone.py:1-2"]),
    ],
    connections: [flow("c1", "chat", "core", "questions"), flow("c2", "chat", "engine", "questions"), flow("c3", "core", "other", "work"), flow("c4", "lost", "engine", "bits"), flow("c5", "core", "engine", "loop")],
  };
  const result = { nodes: [{ id: "app", kind: "system" }, { id: "engine", kind: "component" }, { id: "other", kind: "component" }] };
  const { design: next, dropped } = replaceStale(design, result);
  assert.deepEqual(dropped, [{ id: "core", name: "Core", replacedBy: "Engine" }]);
  assert.deepEqual(next.nodes.map((n) => `${n.id}<${n.parentId}`), ["app<null", "engine<app", "other<app", "core-step<engine", "chat<app", "lost<app", "lost-in<lost"]);
  assert.deepEqual(next.connections.map((c) => `${c.id}:${c.fromId}>${c.toId}`), ["c2:chat>engine", "c3:engine>other", "c4:lost>engine"]);
  assert.equal(replaceStale(next, result).design, next, "nothing stale: the same design");
});

test("a renamed system takes the conversation-built boxes of the old one; its code-drawn parts go", () => {
  const design = { nodes: [box("old", "Old App", "system", null, ["src/app.py:1-9"]), box("app", "App", "system", null, ["src/app.py:1-9"]), box("chat", "Chat Box", "component", "old"), box("coded", "Coded", "component", "old", ["src/x.py:1-2"])], connections: [] };
  const { design: next, dropped } = replaceStale(design, { nodes: [{ id: "app", kind: "system" }] });
  assert.deepEqual(next.nodes.map((n) => `${n.id}<${n.parentId}`), ["app<null", "chat<app"]);
  assert.deepEqual(dropped.map((d) => d.id), ["old", "coded"]);
});

function refFor(prompt, file) {
  const match = prompt.match(new RegExp(`\\[(R\\d+)\\] ${file.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\b`));
  return match ? match[1] : null;
}
const whole = (ref) => [{ ref, startLine: 0, endLine: 0 }];
const part = (id, step, name, links, extra = {}) => ({ id, step, name, blurb: name, what: `What ${name} does`, why: `Why ${name} exists`, tier: "service", zone: "", shape: "service", links, ...extra });

async function topModel({ prompt }) {
  const cli = refFor(prompt, "src/notes/cli.py");
  return {
    json: {
      system: { name: "Notes", blurb: "Keeps notes", what: "Remembers and recalls notes", why: "So notes are found again", zone: "", links: whole(cli) },
      components: [
        part("person", 1, "Terminal User", [{ ref: cli, startLine: 7, endLine: 11 }], { tier: "client", shape: "client" }),
        part("engine", 2, "Note Engine", [...whole(refFor(prompt, "src/notes/engine/ingest.py")), ...whole(refFor(prompt, "src/notes/engine/read.py"))]),
        part("store", 3, "Claim Store", whole(refFor(prompt, "src/notes/store/files.py")), { tier: "storage", shape: "store" }),
      ],
      connections: [{ from: "person", to: "engine", kind: "data", label: "note text" }, { from: "engine", to: "store", kind: "data", label: "extracted claims" }],
    },
    usage: { cost: 0.01 },
  };
}

function olderDiagram() {
  return {
    version: 1, floor: "module",
    nodes: [
      box("notes", "Notes", "system", null, ["src/notes/cli.py:1-5"]),
      box("user", "Note Taker", "component", "notes", ["src/notes/cli.py:7-11"], { tier: "client", shape: "client" }),
      box("core", "Notes Core", "component", "notes", ["src/notes/engine/ingest.py:1-16"]),
      box("core-intake", "Old Intake", "module", "core", ["src/notes/engine/ingest.py:2-6"]),
      box("files", "Claim Files", "component", "notes", ["src/notes/store/files.py:1-5"], { tier: "storage", shape: "store" }),
      box("sync", "Sync Service", "component", "notes", [], { what: "Copies notes to the phone", why: "The user asked for notes on the go" }),
    ],
    connections: [flow("a", "user", "core", "note text"), flow("b", "core", "files", "claims"), flow("c", "sync", "core", "synced notes")],
    unmappedFlags: [],
  };
}

test("a catch-up on top of an older diagram ends with no duplicates, the drilled-into parts under their replacement and the conversation-built box kept", async () => {
  const root = notesProject();
  saveDesign(root, olderDiagram());
  const { design, state } = await runCatchup({ root, explainer: createExplainer(root, { call: topModel }) });
  const names = design.nodes.map((n) => n.name);
  assert.equal(new Set(names).size, names.length);
  const under = (id) => design.nodes.filter((n) => n.parentId === id).map((n) => `${n.step} ${n.name}`);
  assert.deepEqual([...under("notes")].sort(), ["#1 Terminal User", "#2 Note Engine", "#3 Claim Store", "#4 Sync Service"]);
  const engine = design.nodes.find((n) => n.name === "Note Engine");
  assert.deepEqual(under(engine.id), ["#2.1 Old Intake"]);
  assert.ok(design.connections.some((c) => c.fromId === "sync" && c.toId === engine.id), "the conversation box's arrow follows its replacement");
  assert.deepEqual(state.replaced.map((r) => [r.name, r.replacedBy]), [["Note Taker", "Terminal User"], ["Notes Core", "Note Engine"], ["Claim Files", "Claim Store"]]);
  assert.match(state.message, /replaced 3 old parts/);
  const again = await runCatchup({ root, explainer: createExplainer(root, { call: topModel }) });
  assert.equal(again.changed, false);
  assert.deepEqual(loadDesign(root).nodes.map((n) => n.id), design.nodes.map((n) => n.id));
});

test("a box the user removed stays out after the catch-up that replaces its old version; the steps stay contiguous", async () => {
  const root = notesProject();
  saveDesign(root, olderDiagram());
  recordRemoval(root, { id: "store", kind: "component", name: "Claim Store", ownerId: "engine", reason: "part of the engine" });
  const { design } = await runCatchup({ root, explainer: createExplainer(root, { call: topModel }) });
  const top = design.nodes.filter((n) => n.parentId === "notes");
  assert.ok(!design.nodes.some((n) => n.name === "Claim Store" || n.name === "Claim Files"));
  assert.deepEqual(top.map((n) => n.step).sort(), ["#1", "#2", "#3"]);
  assert.ok(top.some((n) => n.name === "Sync Service"));
});

const tied = (staleName, children, freshA = "Alpha", freshB = "Beta") => ({
  nodes: [
    box("app", "App", "system", null, ["src/app.py:1-9"]),
    box("old", staleName, "component", "app", ["src/shared.py:10-20"]),
    ...children.map((c) => box(c, `Inside ${c}`, "module", "old", ["src/shared.py:12-14"])),
    box("a", freshA, "component", "app", ["src/shared.py:1-5"]),
    box("b", freshB, "component", "app", ["src/shared.py:30-40"]),
  ],
  connections: [flow("c1", "old", "a", "work")],
});
const tiedResult = { nodes: [{ id: "app", kind: "system" }, { id: "a", kind: "component" }, { id: "b", kind: "component" }] };

test("a file-count tie goes to the new part whose lines overlap the old part's; the children move there", () => {
  const design = tied("Old", ["m1", "m2"]);
  design.nodes.find((n) => n.id === "b").notes = ["src/shared.py:15-40"];
  const { design: next, dropped } = replaceStale(design, tiedResult);
  assert.deepEqual(dropped, [{ id: "old", name: "Old", replacedBy: "Beta" }]);
  assert.deepEqual(next.nodes.filter((n) => n.kind === "module").map((n) => `${n.id}<${n.parentId}`), ["m1<b", "m2<b"]);
  assert.deepEqual(next.connections.map((c) => `${c.fromId}>${c.toId}`), ["b>a"]);
});

test("with no line overlap the tie goes to the more similar name, then the step closest to the old one", () => {
  assert.equal(replaceStale(tied("Beta Store", ["m1"]), tiedResult).dropped[0].replacedBy, "Beta");
  const design = tied("Old", ["m1"]);
  design.nodes.find((n) => n.id === "old").step = "#5";
  design.nodes.find((n) => n.id === "a").step = "#2";
  design.nodes.find((n) => n.id === "b").step = "#6";
  assert.equal(replaceStale(design, tiedResult).dropped[0].replacedBy, "Beta");
});

test("a tie nothing breaks keeps the old part and the parts drilled into under it", () => {
  const design = tied("Old", ["m1", "m2"]);
  const { design: next, dropped } = replaceStale(design, tiedResult);
  assert.deepEqual(dropped, []);
  assert.equal(next, design);
  assert.deepEqual(next.nodes.filter((n) => n.parentId === "old").map((n) => n.id), ["m1", "m2"]);
});

test("a tie nothing breaks drops an old part with nothing inside, with its arrows", () => {
  const { design: next, dropped } = replaceStale(tied("Old", []), tiedResult);
  assert.deepEqual(dropped, [{ id: "old", name: "Old", replacedBy: null }]);
  assert.deepEqual(next.nodes.map((n) => n.id), ["app", "a", "b"]);
  assert.deepEqual(next.connections, []);
});

test("an old part sharing no files with any new part stays with the parts drilled into under it, and goes when it has none", () => {
  const unmatched = (children) => ({
    nodes: [
      box("app", "App", "system", null, ["src/app.py:1-9"]),
      box("old", "Old", "component", "app", ["src/gone.py:1-9"]),
      ...children.map((c) => box(c, `Inside ${c}`, "module", "old", ["src/gone.py:2-4"])),
      box("a", "Alpha", "component", "app", ["src/alpha.py:1-5"]),
    ],
    connections: [flow("c1", "old", "a", "work")],
  });
  const result = { nodes: [{ id: "app", kind: "system" }, { id: "a", kind: "component" }] };
  const kept = unmatched(["m1"]);
  assert.deepEqual(replaceStale(kept, result), { design: kept, dropped: [] });
  const { design: next, dropped } = replaceStale(unmatched([]), result);
  assert.deepEqual(dropped, [{ id: "old", name: "Old", replacedBy: null }]);
  assert.deepEqual(next.nodes.map((n) => n.id), ["app", "a"]);
  assert.deepEqual(next.connections, []);
});
