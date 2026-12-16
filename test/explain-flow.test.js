import assert from "node:assert/strict";
import test from "node:test";
import { runCatchup } from "../src/catchup.js";
import { runDeeper } from "../src/deeper.js";
import { loadDesign } from "../src/model.js";
import { createExplainer, EXPLAIN_INSTRUCTIONS, MAX_COMPONENTS, TOP_SCHEMA } from "../src/explain.js";
import { noteLinks } from "../src/explain-design.js";
import { notesProject } from "./helpers.js";

/** The ref the evidence gives `file`, as a block ("[R3] file:1-9") or in the package map ("[R3] file"). */
function refFor(prompt, file) {
  const match = prompt.match(new RegExp(`\\[(R\\d+)\\] ${file.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\b`));
  return match ? match[1] : null;
}

const whole = (ref) => [{ ref, startLine: 0, endLine: 0 }];
const part = (id, name, links, extra = {}) => ({ id, name, blurb: name, what: `What ${name} does`, why: `Why ${name} exists`, tier: "service", zone: "", shape: "service", links, ...extra });

/** A stand-in model for the notes fixture that draws the engine package from the package map. */
function notesModel() {
  const prompts = [];
  async function call({ kind, prompt, schema }) {
    prompts.push({ kind, prompt, schema });
    const usage = { cost: 0.01, elapsedMs: 5, model: "fake", inputTokens: prompt.length, outputTokens: 10 };
    if (schema.properties.system) {
      const cli = refFor(prompt, "src/notes/cli.py");
      return {
        json: {
          system: { name: "Notes", blurb: "Keeps notes", what: "Remembers and recalls notes", why: "So notes are found again", zone: "", links: whole(cli) },
          components: [
            part("person", "Terminal User", [{ ref: cli, startLine: 7, endLine: 11 }], { tier: "client", shape: "client" }),
            part("engine", "Note Engine", [...whole(refFor(prompt, "src/notes/engine/ingest.py")), ...whole(refFor(prompt, "src/notes/engine/read.py"))]),
            part("store", "Claim Store", whole(refFor(prompt, "src/notes/store/files.py")), { tier: "storage", shape: "store" }),
          ],
          connections: [
            { from: "person", to: "engine", kind: "data", label: "note text" },
            { from: "engine", to: "store", kind: "data", label: "extracted claims" },
          ],
        },
        usage,
      };
    }
    const ingest = refFor(prompt, "src/notes/engine/ingest.py");
    if (schema.properties.facts) return { json: { facts: [{ text: "Refuses a note longer than 200 characters", links: whole(ingest) }] }, usage };
    const read = refFor(prompt, "src/notes/engine/read.py");
    return {
      json: {
        parts: [part("intake", "Note Intake", whole(ingest)), ...(read ? [part("finder", "Claim Finder", whole(read))] : [])],
        connections: [{ from: "person", to: "intake", kind: "data", label: "note text" }],
      },
      usage,
    };
  }
  return { call, prompts };
}

const FLOW_STEPS = [/where a request or data enters/i, /each step it passes through, in order/i, /what is decided/i, /what is stored, and where/i, /what comes out, and to whom/i];

test("every level is asked to trace the flow from in to out before it draws", async () => {
  for (const step of FLOW_STEPS) assert.match(EXPLAIN_INSTRUCTIONS, step);
  assert.match(EXPLAIN_INSTRUCTIONS, /never claim that something is absent/i);
  assert.match(TOP_SCHEMA.properties.components.description, new RegExp(`4 to ${MAX_COMPONENTS} components`));
  assert.match(TOP_SCHEMA.properties.components.description, /internal packages that carry its logic, from the package map: tier service/);
  assert.match(TOP_SCHEMA.properties.connections.items.properties.label.description, /What moves along this step/);
  const model = notesModel();
  const explainer = createExplainer(notesProject(), { call: model.call });
  await explainer.top();
  const component = { id: "engine", name: "Note Engine", kind: "component", what: "Keeps and finds notes" };
  await explainer.open({ node: component, trail: [{ name: "Notes" }, { name: component.name }], links: [{ file: "src/notes/engine/ingest.py", startLine: 1, endLine: 16 }], known: [{ id: "person", name: "Terminal User", kind: "component" }] });
  const module = { id: "ingest", name: "Note Intake", kind: "module", what: "Splits a note into claims" };
  await explainer.open({ node: module, trail: [{ name: "Notes" }, { name: component.name }, { name: module.name }], links: [{ file: "src/notes/engine/ingest.py", startLine: 10, endLine: 15 }] });
  assert.deepEqual(model.prompts.map((p) => p.kind), ["explain-top", "explain-parts", "explain-detail"]);
  const [top, parts, detail] = model.prompts.map((p) => p.prompt);
  assert.match(top, /First trace each path from in to out/);
  assert.match(top, /internal packages that carry the logic: each package where real work happens on a path is a component with tier service/);
  assert.match(parts, /First trace how work moves through it, from in to out/);
  assert.match(parts, /a write or ingest, then a background job, then a read/);
  assert.match(detail, /First follow the data through it, from in to out/);
});

test("catch-up draws the internal package as a top-level service component linked to its files", async () => {
  const root = notesProject();
  const { design } = await runCatchup({ root, explainer: createExplainer(root, { call: notesModel().call }) });
  const system = design.nodes.find((n) => n.kind === "system");
  const engine = design.nodes.find((n) => n.name === "Note Engine");
  assert.equal(engine.kind, "component");
  assert.equal(engine.tier, "service");
  assert.equal(engine.parentId, system.id, "a package sits beside the process that runs it, under the system");
  assert.deepEqual(noteLinks(engine.notes).map((l) => l.file), ["src/notes/engine/ingest.py", "src/notes/engine/read.py"]);
  const labels = design.connections.map((c) => c.label).sort();
  assert.deepEqual(labels, ["extracted claims", "note text"]);
});

test("going deeper on the package component draws its modules from every file of the package", async () => {
  const root = notesProject();
  const model = notesModel();
  const explainer = createExplainer(root, { call: model.call });
  await runCatchup({ root, explainer });
  const engine = loadDesign(root).nodes.find((n) => n.name === "Note Engine");
  const { design } = await runDeeper({ root, nodeId: engine.id, explainer });
  const { prompt } = model.prompts.at(-1);
  assert.match(prompt, /package engine\/ file src\/notes\/engine\/__init__\.py/);
  assert.match(prompt, /Inside package engine\//);
  assert.match(prompt, /def recall\(query\):/);
  const modules = design.nodes.filter((n) => n.parentId === engine.id);
  assert.deepEqual(modules.map((n) => [n.name, n.kind, noteLinks(n.notes).map((l) => l.file)]), [["Note Intake", "module", ["src/notes/engine/ingest.py"]], ["Claim Finder", "module", ["src/notes/engine/read.py"]]]);
  assert.equal(design.connections.some((c) => c.label === "note text" && c.toId === modules[0].id), true);
});

test("the top prompt holds the package map's names and edges and no code behind the entry point", async () => {
  const model = notesModel();
  await createExplainer(notesProject(), { call: model.call }).top();
  const { prompt } = model.prompts[0];
  assert.match(prompt, /package engine\//);
  assert.match(prompt, /package store\//);
  assert.match(prompt, /module settings\.py/);
  assert.match(prompt, /uses: store\/ \(call \d+, import \d+/);
  assert.match(prompt, /used by: cli\.py/);
  assert.match(prompt, /names: [^\n]*remember/);
  assert.equal(prompt.includes("def main(argv=None):"), true, "the entry point is shown as code");
  for (const marker of ["INGEST_ENGINE_MARKER", "STORE_FILE_MARKER", "def extract_claims", "def recall", "MAX_NOTE = 200", "test_remember"]) assert.equal(prompt.includes(marker), false, marker);
});
