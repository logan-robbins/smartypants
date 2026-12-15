import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { adapterFor, FLAVOR_IDS } from "../src/flavors/index.js";
import { executeInvestigationTool, investigationRelationships, replayInvestigationStep, runInvestigation, validateInvestigation, verifyInvestigationClaims } from "../src/investigation.js";
import { architectureFingerprint, reconcileCatchup, relationshipSignatures } from "../src/reconciliation.js";
import { createTrace } from "../src/replay.js";

const source = 'import { readSetting } from "./settings.js";\nreadSetting();\n';
const settings = 'export function readSetting() { return process.env.SETTINGS_URL; }\n';
const snapshot = { id: "fixture", files: new Map([["main.js", source], ["settings.js", settings]]) };
const range = (file, startLine, endLine, symbol) => ({ file, startLine, endLine, symbol });
const main = { id: "main", name: "main", kind: "module", file: "main.js", startLine: 1, endLine: 2, unit: ".", reachable: true };
const setting = { id: "setting", name: "readSetting", kind: "function", file: "settings.js", startLine: 1, endLine: 1, unit: ".", reachable: true };
const relationship = { id: "read-config", kind: "env", source: range("settings.js", 1, 1, setting.id), value: "SETTINGS_URL", unit: "." };
const semantic = {
  symbols: [main, setting], entries: [{ id: "entry-main", kind: "launch-command", target: main.id, source: range("main.js", 1, 2, main.id) }],
  edges: [{ id: "call-setting", kind: "call", source: main.id, target: setting.id, evidence: [range("main.js", 2, 2, main.id)] }],
  facts: [relationship], coverage: { unsupported: [], failed: [], omitted: [], unresolved: 0 },
};

test("shared tools return exact spans and directed relationships; no absolute path or shell access", () => {
  const span = executeInvestigationTool(snapshot, semantic, "read", { file: "settings.js", startLine: 1, endLine: 1 });
  assert.match(span.rows[0].text, /process.env.SETTINGS_URL/);
  assert.deepEqual(executeInvestigationTool(snapshot, semantic, "search", { query: "SETTINGS_URL" }).rows.map((r) => r.file), ["settings.js"]);
  assert.deepEqual(executeInvestigationTool(snapshot, semantic, "callers", { symbol: "setting" }).rows.map((r) => r.id), ["call-setting"]);
  assert.deepEqual(executeInvestigationTool(snapshot, semantic, "registrations", {}).rows.map((r) => r.id), ["entry-main"]);
  assert.deepEqual(executeInvestigationTool(snapshot, semantic, "config", {}).rows.map((r) => r.id), ["read-config"]);
  assert.match(executeInvestigationTool(snapshot, semantic, "read", { file: "/etc/passwd", startLine: 1, endLine: 2 }).error, /not in the captured snapshot/);
  assert.match(executeInvestigationTool(snapshot, semantic, "shell", { command: "echo hi" }).error, /unknown investigation tool/);
});

test("generated analysis joins two query results in a bounded subprocess and replays identically", () => {
  const input = { steps: [
    { tool: "relationships", input: { kind: "call" } },
    { tool: "symbol", input: { query: "readSetting" } },
    { op: "join", from: 0, with: 1, leftField: "object", rightField: "id" },
    { op: "project", from: 2, fields: ["left.id", "right.file"] },
  ] };
  const output = executeInvestigationTool(snapshot, semantic, "script", input);
  assert.deepEqual(output.rows, [{ "left.id": "call-setting", "right.file": "settings.js" }]);
  assert.equal(output.partial, false);
  assert.deepEqual(replayInvestigationStep(snapshot, { tool: "script", input }, { semantic }), output);
  assert.match(executeInvestigationTool(snapshot, semantic, "script", { steps: [{ tool: "script", input: {} }] }).error, /recursive/);
  assert.match(executeInvestigationTool(snapshot, semantic, "script", { steps: [{ tool: "symbol", input: { query: "setting" } }, { op: "eval", from: 0, code: "process.env" }] }).error, /unsupported analysis operation/);
});

const claim = { id: "intent:0", status: "supported", subject: "setting", relation: "env", object: "SETTINGS_URL", evidenceIds: ["read-config"], explanation: "The function reads SETTINGS_URL" };
const empty = { isDesign: false, nodes: [], connections: [], removeNodeIds: [], removeConnectionIds: [], corrections: [], intent: [], claims: [], toolCalls: [] };
test("every flavor uses the same observed tool loop and independent verification request", async () => {
  for (const flavor of FLAVOR_IDS) {
    const request = adapterFor(flavor).buildRequest({ config: { flavor }, floor: "module", event: { type: "deeper", text: "setting lookup" }, design: { nodes: [] }, existingCode: true });
    let calls = 0;
    const adapter = { ...adapterFor(flavor), async invoke(invocation) {
      calls++;
      assert.equal(invocation.flavor, flavor);
      assert.equal(invocation.code, false, "native code tools are disabled");
      assert.equal(invocation.investigation, true);
      invocation.usage = { model: `${flavor}-test`, calls: 1 };
      if (invocation.kind === "evidence-verifier") return { verdicts: [{ id: "intent:0", status: "supported", reason: "The source reads SETTINGS_URL" }] };
      if (calls === 1) return { ...empty, toolCalls: [{ tool: "read", input: JSON.stringify({ file: "settings.js", startLine: 1, endLine: 1 }) }] };
      assert.match(invocation.prompt, /process.env.SETTINGS_URL/);
      return { ...empty, intent: ["D settings.url env:SETTINGS_URL"], claims: [claim] };
    } };
    const trace = createTrace(snapshot, "deepen");
    const checked = await runInvestigation({ adapter, request, snapshot, semantic, trace, timeoutMs: 5000 });
    assert.equal(checked.completed, true);
    assert.deepEqual(checked.parsed.intent, ["D settings.url env:SETTINGS_URL"]);
    assert.deepEqual(trace.steps.map((s) => s.tool), ["relationships", "model", "read", "model", "model", "validate"]);
    assert.equal(verifyInvestigationClaims(snapshot, trace, { semantic }), true);
  }
});

test("complete reachability loss retires generated code even when an orphan's bytes are unchanged", () => {
  const system = { id: "sys", kind: "system", name: "System", what: "Runs the CLI", why: "CLI entry" };
  const node = { id: "setting", parentId: "sys", kind: "component", name: "Settings Lookup", what: "Reads the environment", why: "External configuration" };
  const before = { nodes: [system, node], connections: [] };
  const historical = [{ type: "node", id: node.id, fingerprint: architectureFingerprint(node), evidenceIds: [relationship.id], signatures: [relationshipSignatures(semantic).get(relationship.id)], evidence: [{ ...relationship.source, spanHash: createHash("sha256").update(settings.split("\n")[0]).digest("hex") }], evidenceSymbols: [{ id: setting.id, file: setting.file, kind: setting.kind, name: setting.name }] }];
  const current = { ...semantic, symbols: [main, { ...setting, reachable: false }], edges: [], facts: [] };
  const changed = { ...snapshot, files: new Map([["main.js", "console.log('ready');\n"], ["settings.js", settings]]) };
  const input = { before, after: before, historical, complete: true };
  assert.deepEqual(reconcileCatchup(changed, current, input).removedNodeIds, [node.id]);
  assert.deepEqual(reconcileCatchup(changed, current, { ...input, complete: false }).removedNodeIds, []);
  assert.deepEqual(reconcileCatchup(changed, { ...current, symbols: [main] }, input).removedNodeIds, [], "unknown symbol is not proof of lost reachability");
});

test("relationships are derived once per snapshot and semantic index, and are read-only", () => {
  const first = investigationRelationships(snapshot, semantic);
  assert.equal(investigationRelationships(snapshot, semantic), first);
  assert.equal(Object.isFrozen(first) && first.every(Object.isFrozen), true);
  assert.throws(() => { first[0].subject = "tampered"; }, TypeError);
  const otherSemantic = { ...semantic };
  const other = investigationRelationships(snapshot, otherSemantic);
  assert.notEqual(other, first);
  assert.deepEqual(other, first);
  const otherSnapshot = { id: "fixture-2", files: new Map(snapshot.files) };
  assert.notEqual(investigationRelationships(otherSnapshot, semantic), first);
});

test("a section reader proves only from its own section", () => {
  const records = new Map(investigationRelationships(snapshot, semantic).map((r) => [r.id, r]));
  const describe = (scope, id) => {
    const r = records.get(id);
    const parsed = { name: "Main Module", blurb: "Starts the app", what: "Starts the app", why: "One entry point", runs: "inside app", tier: "service", zone: "", exposes: [], calls: [], intent: [],
      claims: [{ id: "unit", status: "supported", subject: r.subject, relation: r.kind, object: r.object, evidenceIds: [id], explanation: "cited" }] };
    const verdicts = [{ id: "unit", status: "supported", reason: "spans show it" }];
    return validateInvestigation(snapshot, semantic, { parsed, verdicts, mode: "unit", unit: { path: ".", scope } }).claims.find((c) => c.id === "unit").status;
  };
  assert.equal(describe(["main.js"], "entry-main"), "supported");
  assert.equal(describe(["main.js"], "read-config"), "unresolved", "settings.js evidence cannot describe main.js");
  assert.equal(describe(["settings.js"], "entry-main"), "unresolved", "main.js evidence cannot describe settings.js");
  assert.equal(describe(["settings.js"], "call-setting"), "supported", "a call into the section's own symbol counts");
  assert.equal(describe(undefined, "read-config"), "supported", "a whole unit reads all of its evidence");
});

test("a flow whose own id carries the flow: prefix is claimed by that id", () => {
  const r = investigationRelationships(snapshot, semantic).find((x) => x.id === "call-setting");
  const flow = { id: "flow:main-settings", fromId: "main", toId: "settings", label: "reads setting", kind: "control" };
  const parsed = { isDesign: true, nodes: [], connections: [flow], removeNodeIds: [], removeConnectionIds: [], corrections: [], intent: [],
    claims: [{ id: "flow:main-settings", status: "supported", subject: r.subject, relation: r.kind, object: r.object, evidenceIds: [r.id], explanation: "call" }] };
  const out = validateInvestigation(snapshot, semantic, { parsed, verdicts: [{ id: "flow:flow:main-settings", status: "supported", reason: "main calls readSetting" }], mode: "design" });
  assert.deepEqual(out.claims.map((c) => [c.id, c.status]), [["flow:flow:main-settings", "supported"]]);
});
