import assert from "node:assert/strict";
import test from "node:test";
import { verifyProposals, verifyInvestigationClaims } from "../src/investigation.js";
import { createTrace } from "../src/replay.js";

const file = "worker.js";
const span = { file, startLine: 1, endLine: 1, symbol: "worker" };
const snapshot = { id: "fixture", files: new Map([[file, 'const endpoint = process.env.QUEUE_URL;\n']]) };
const semantic = {
  symbols: [{ id: "worker", name: "Worker", reachable: true, unit: ".", ...span }],
  facts: [{ id: "env-setting", kind: "env", source: span, value: "QUEUE_URL", unit: "." }],
  edges: [], entries: [], coverage: {},
};
const design = { nodes: [{ id: "worker", name: "Worker" }, { id: "queue", name: "Queue" }] };
const claim = (id) => ({ id, evidenceIds: ["env-setting"], subject: "worker", relation: "env", object: "QUEUE_URL", status: "supported" });

test("a real queue setting cannot authorize a consumer flow, even when both endpoints exist", async () => {
  const trace = createTrace(snapshot, "deepen");
  const parsed = { isDesign: true, connections: [{ id: "delivery", fromId: "worker", toId: "queue", label: "consumes" }], claims: [claim("flow:delivery")] };
  const adapter = { invoke() { assert.fail("a configuration setting cannot establish a runtime transfer"); } };
  const { validated } = await verifyProposals({ adapter, snapshot, semantic, request: {}, trace, input: { parsed, design }, timeoutMs: 1000 });
  assert.deepEqual(validated.parsed.connections, []);
  assert.equal(validated.claims[0].status, "unresolved");
});

test("independent verifier sees the actual sentence and source; a plausible name cannot authorize an invented SLA", async () => {
  const trace = createTrace(snapshot, "deepen");
  const parsed = { nodes: [{ kind: "system", name: "Worker", id: "worker", what: "Consumes with a 2ms SLA", why: "Guaranteed by this queue" }], claims: [claim("node:worker")] };
  const adapter = { invoke(request) {
    assert.equal(request.kind, "evidence-verifier");
    const [check] = JSON.parse(request.prompt);
    assert.equal(check.value.what, parsed.nodes[0].what);
    assert.match(check.relationships[0].spans[0].text, /process.env.QUEUE_URL/);
    return { verdicts: [{ id: check.id, status: "unresolved", reason: "The environment access shows neither consumption nor latency." }] };
  } };
  const { validated } = await verifyProposals({ adapter, snapshot, semantic, request: {}, trace, input: { parsed, design }, timeoutMs: 1000 });
  assert.deepEqual(validated.parsed.nodes, []);
  assert.equal(validated.claims[0].status, "unresolved");
  assert.equal(verifyInvestigationClaims(snapshot, trace, { semantic }), true);
});

test("a code observation cannot rewrite a conflicting user decision", async () => {
  const { rememberAtoms, emptyIntent } = await import("../src/intent.js");
  const requested = rememberAtoms(emptyIntent(), ["D backlog.store postgres"], { source: "user" }).intent;
  const observed = rememberAtoms(requested, ["D backlog.store redis"], { source: "code" });
  assert.equal(observed.changed, false);
  assert.deepEqual(observed.intent, requested);
});

test("deployment evidence cites the effective configuration and keeps overrides apart from running processes", async () => {
  const { deploymentFacts } = await import("../src/deployment-evidence.js");
  const texts = {
    "compose.yml": "services:\n  api:\n    image: legacy\n    depends_on:\n      - db\n",
    "compose.override.yml": "services:\n  api:\n    image: current\n",
  };
  const infra = { compose: [{ file: "compose.yml", files: Object.keys(texts), services: [
    { name: "api", image: "current", dependsOn: ["db"], networks: [] },
  ] }], k8s: [] };
  const facts = deploymentFacts(infra, [], (file) => texts[file]);
  const image = facts.filter((fact) => fact.kind === "configures-image");
  assert.deepEqual(image.map((f) => f.value), ["current"]);
  assert.equal(image[0].source.file, "compose.override.yml");
  const dependency = facts.find((f) => f.kind === "declares-dependency");
  assert.equal(dependency.configured, true);
  assert.equal(texts["compose.yml"].split("\n")[dependency.evidence[1].startLine - 1].trim(), "- db");
});
