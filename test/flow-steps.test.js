import assert from "node:assert/strict";
import test from "node:test";
import { runCatchup } from "../src/catchup.js";
import { runDeeper } from "../src/deeper.js";
import { loadDesign } from "../src/model.js";
import { createExplainer, EXPLAIN_INSTRUCTIONS, FLOW_STEPS, PARTS_SCHEMA, readOpenParts, readTop, TOP_SCHEMA } from "../src/explain.js";
import { partsResult, topResult } from "../src/explain-design.js";
import { notesProject } from "./helpers.js";

function refFor(prompt, file) {
  const match = prompt.match(new RegExp(`\\[(R\\d+)\\] ${file.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\b`));
  return match ? match[1] : null;
}

const whole = (ref) => [{ ref, startLine: 0, endLine: 0 }];
const part = (id, step, name, links, extra = {}) => ({ id, step, name, blurb: name, what: `What ${name} does`, why: `Why ${name} exists`, tier: "service", zone: "", shape: "service", links, ...extra });

/** A stand-in model that answers its parts OUT of step order, so only the steps can put them in order. */
function steppedModel() {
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
            part("store", 3, "Claim Store", whole(refFor(prompt, "src/notes/store/files.py")), { tier: "storage", shape: "store" }),
            part("person", 1, "Terminal User", [{ ref: cli, startLine: 7, endLine: 11 }], { tier: "client", shape: "client" }),
            part("engine", 2, "Note Engine", [...whole(refFor(prompt, "src/notes/engine/ingest.py")), ...whole(refFor(prompt, "src/notes/engine/read.py"))]),
          ],
          connections: [
            { from: "person", to: "engine", kind: "data", label: "note text" },
            { from: "engine", to: "store", kind: "data", label: "extracted claims" },
          ],
        },
        usage,
      };
    }
    return {
      json: {
        parts: [part("finder", 2, "Claim Finder", whole(refFor(prompt, "src/notes/engine/read.py"))), part("intake", 1, "Note Intake", whole(refFor(prompt, "src/notes/engine/ingest.py")))],
        connections: [{ from: "person", to: "intake", kind: "data", label: "note text" }, { from: "intake", to: "finder", kind: "data", label: "stored claims" }],
      },
      usage,
    };
  }
  return { call, prompts };
}

test("the explainer is asked to number every part along the flow, and the schema requires it", () => {
  assert.ok(EXPLAIN_INSTRUCTIONS.includes(FLOW_STEPS));
  assert.match(FLOW_STEPS, /step 1 is the part where data first enters/);
  assert.ok(TOP_SCHEMA.properties.components.items.required.includes("step"));
  assert.ok(PARTS_SCHEMA.properties.parts.items.required.includes("step"));
  assert.equal(PARTS_SCHEMA.properties.parts.items.properties.step.type, "integer");
});

test("a level's parts come back in step order numbered 1..N; a missing or repeated step keeps answer order", () => {
  const evidence = { blocks: [{ ref: "R1", file: "a.py", startLine: 1, endLine: 9, text: "x" }] };
  const p = (id, step) => ({ id, ...(step === undefined ? {} : { step }), name: id, links: whole("R1") });
  const read = readOpenParts({ parts: [p("c", 3), p("none"), p("a", 1), p("b", 3), p("zero", 0)], connections: [] }, evidence);
  assert.deepEqual(read.parts.map((x) => [x.id, x.step]), [["a", 1], ["c", 2], ["b", 3], ["none", 4], ["zero", 5]]);
  const top = readTop({ system: { name: "S", links: whole("R1") }, components: [p("out", 2), p("in", 1)], connections: [] }, evidence);
  const design = topResult({ nodes: [] }, top);
  assert.deepEqual(design.nodes.map((n) => [n.id, n.step]), [["s", "#0"], ["in", "#1"], ["out", "#2"]]);
  const inside = partsResult({ nodes: [] }, { id: "out", kind: "component", parentId: "s", step: "#2" }, read);
  assert.deepEqual(inside.nodes.map((n) => n.step), ["#2.1", "#2.2", "#2.3", "#2.4", "#2.5"]);
  const ofSystem = partsResult({ nodes: [] }, { id: "s", kind: "system", parentId: null, step: "#0" }, read);
  assert.deepEqual(ofSystem.nodes.map((n) => n.step), ["#1", "#2", "#3", "#4", "#5"]);
});

test("catch-up then deeper: design.json carries #N at the top and #N.M inside #N, in the model's step order", async () => {
  const root = notesProject();
  const model = steppedModel();
  const explainer = createExplainer(root, { call: model.call });
  await runCatchup({ root, explainer });
  const top = loadDesign(root);
  assert.deepEqual(top.nodes.map((n) => [n.name, n.step]), [["Notes", "#0"], ["Terminal User", "#1"], ["Note Engine", "#2"], ["Claim Store", "#3"]]);
  const engine = top.nodes.find((n) => n.name === "Note Engine");
  await runDeeper({ root, nodeId: engine.id, explainer });
  const { prompt } = model.prompts.at(-1);
  assert.match(prompt, /"Note Engine", step #2 of the flow above/);
  assert.match(prompt, /shown as #2\.1, #2\.2/);
  assert.match(prompt, /\(component, step #1\): Terminal User/);
  const deep = loadDesign(root);
  const inside = deep.nodes.filter((n) => n.parentId === engine.id).map((n) => [n.name, n.step]).sort((a, b) => a[1].localeCompare(b[1]));
  assert.deepEqual(inside, [["Note Intake", "#2.1"], ["Claim Finder", "#2.2"]]);
  for (const level of new Set(deep.nodes.map((n) => n.parentId))) {
    const labels = deep.nodes.filter((n) => n.parentId === level).map((n) => n.step);
    assert.equal(new Set(labels).size, labels.length, `unique steps under ${level}`);
  }
  // Unchanged code: catch-up again reuses the level and changes nothing.
  const again = await runCatchup({ root, explainer });
  assert.equal(again.changed, false);
});
