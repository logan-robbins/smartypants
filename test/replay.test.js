import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { captureSnapshot, createTrace, finishTrace, loadTrace, materializeSnapshot, recordInvocation, verifyTrace } from "../src/replay.js";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "smartypants-replay-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (file, text) => fs.writeFileSync(path.join(root, file), text);
  execFileSync("git", ["init", "-q", root]);
  put("index.js", "// before edit\n");
  execFileSync("git", ["-C", root, "add", "index.js"]);
  put("index.js", 'import "./new.js";\n');
  put("new.js", 'console.log("live");\n');
  put(".env.local", "TOKEN=unused");
  fs.symlinkSync(process.execPath, path.join(root, "foreign"));
  return { root, put };
}

test("source snapshots include working edits and new files, and materialize identically", (t) => {
  const { root } = fixture(t);
  const snapshot = captureSnapshot(root);
  assert.deepEqual([...snapshot.files.keys()], ["index.js", "new.js"]);
  assert.match(snapshot.files.get("index.js"), /import/);
  const copy = materializeSnapshot(snapshot, "app");
  try {
    assert.equal(captureSnapshot(copy.root, [...snapshot.files.keys()]).id, snapshot.id);
    assert.equal(path.basename(copy.root), "app");
  } finally {
    copy.cleanup();
  }
  assert.throws(() => captureSnapshot(root, ["../outside"]));
});

test("trace validation reruns tools, rejects unsupported claims, identifies changed sources", async (t) => {
  const { root, put } = fixture(t);
  const snapshot = captureSnapshot(root);
  const trace = createTrace(snapshot, "deepen");
  recordInvocation(trace, { instructions: "find imports", schema: {}, prompt: "read", usage: { model: "fixture" } }, { find: "new.js" });
  trace.steps.push({ tool: "find", input: "import", output: ["index.js"] });
  trace.claims.push({ id: "calls", status: "supported", evidence: [{ file: "index.js", startLine: 1, endLine: 1 }] });
  const { id, path: stored } = finishTrace(root, trace, snapshot);
  const read = (source, step) => [...source.files].filter(([, body]) => body.includes(step.input)).map(([name]) => name);
  assert.equal((await verifyTrace(root, id, read, () => true)).verified, true);
  assert.equal((await verifyTrace(root, id, read, () => false)).reason, "claim-verification-failed");
  assert.equal((await verifyTrace(root, id, () => [], () => true)).reason, "tool-output-mismatch");
  assert.equal(loadTrace(root, id).steps[0].input.model, "fixture");
  assert.equal(finishTrace(root, trace, snapshot).id, id);
  trace.claims[0].evidence[0].endLine = 999;
  assert.throws(() => finishTrace(root, trace, snapshot), /Invalid source span/);
  put("new.js", "export default 1;\n");
  assert.deepEqual((await verifyTrace(root, id, read)).changed, ["new.js"]);
  fs.appendFileSync(stored, "\n");
  assert.throws(() => loadTrace(root, id), /checksum/);
});

test("CLI replay rebuilds the semantic index and executes an analysis program over original tool results", async (t) => {
  const { root, put } = fixture(t);
  put("package.json", JSON.stringify({ name: "replay-fixture", type: "module", main: "index.js" }));
  const { scanProject } = await import("../src/scan.js");
  const { executeInvestigationTool } = await import("../src/investigation.js");
  const snapshot = captureSnapshot(root);
  const trace = createTrace(snapshot, "deepen");
  trace.projectName = path.basename(root);
  const { semantic } = scanProject(root, { files: [...snapshot.files.keys()] });
  const input = { steps: [
    { tool: "relationships", input: {} },
    { op: "group", from: 0, field: "kind" },
  ] };
  const output = executeInvestigationTool(snapshot, semantic, "script", input);
  assert.ok(output.rows.length > 0);
  trace.steps.push({ tool: "script", input, output });
  const { id } = finishTrace(root, trace, snapshot);
  const cli = new URL("../bin/smartypants.mjs", import.meta.url);
  const replay = () => JSON.parse(execFileSync(process.execPath, [cli.pathname, "replay", id], { cwd: root, env: { ...process.env, SMARTPANTS_ROOT: root } }));
  assert.equal(replay().verified, true);
  put("index.js", "export default 1;\n");
  assert.throws(replay, (err) => err.status === 1 && JSON.parse(err.stdout).reason === "snapshot-changed");
});

test("a custom configured credentials path is excluded before turn-end diffs reach the selector", async (t) => {
  const { root, put } = fixture(t);
  put("smartypants.config.json", JSON.stringify({ flavor: "claude", envFile: "local.settings" }));
  put("local.settings", "UNUSED=private-value");
  const { reviewTurn } = await import("../src/turnend.js");
  const chooser = { async choose(state, questions) {
    assert.equal(JSON.stringify(state).includes("private-value"), false);
    return { via: "test", answers: Object.fromEntries(Object.keys(questions).map((k) => [k, { value: "needs_more_evidence", confidence: 0 }])) };
  } };
  const result = await reviewTurn({ root, design: { nodes: [{ id: "node", name: "Node" }] }, intent: { atoms: [] }, chooser });
  assert.equal(captureSnapshot(root).files.has("local.settings"), false);
  assert.equal(result.verdicts["local.settings"].reason, "source-not-available-for-review");
});
