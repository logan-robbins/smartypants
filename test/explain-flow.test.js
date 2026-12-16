import assert from "node:assert/strict";
import test from "node:test";
import { createExplainer } from "../src/explain.js";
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
    throw new Error(`unexpected ${kind}`);
  }
  return { call, prompts };
}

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
