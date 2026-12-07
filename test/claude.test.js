import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { claudeArgs, claudeBin, claudeEnv, claudeJson, readClaudeResult } from "../src/claude.js";
import * as claudeFlavor from "../src/flavors/claude.js";
import { createChooser } from "../src/jev.js";
import { readConfig } from "../src/config.js";
import { installProject } from "../src/install.js";
import { recordTurn, loadStats } from "../src/stats.js";
import { codeEvidence, searchTerms } from "../src/evidence.js";
import { clipNote, loadDesign, markSeeded, NOTE_CHARS, saveDesign } from "../src/model.js";
import { handleHook } from "../src/pipeline.js";
import { captureSnapshot } from "../src/replay.js";
import { investigationRelationships } from "../src/investigation.js";
import { scanProject } from "../src/scan.js";
import { replayInvestigation } from "../src/replay-command.js";
import { loadIntent } from "../src/intent.js";
import { tempProject } from "./helpers.js";

/**
 * A stand-in for the Claude Code CLI. It records its argv, stdin, and env,
 * and answers every schema property with the first enum value it allows.
 */
function fakeClaude({ fail = null, delayMs = 0, respond = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smartypants-fake-claude-"));
  const bin = path.join(dir, "claude");
  const log = path.join(dir, "calls.jsonl");
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => setTimeout(() => {
  const at = (flag) => args[args.indexOf(flag) + 1];
  const schema = JSON.parse(at("--json-schema"));
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, input, system: fs.readFileSync(at("--system-prompt-file"), "utf8"), claudecode: process.env.CLAUDECODE ?? null, key: process.env.ANTHROPIC_API_KEY ?? null }) + "\\n");
  ${fail ? `process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: true, result: ${JSON.stringify(fail)} })); process.exit(1);` : ""}
  ${respond ? `const response = schema.properties.verdicts ? { verdicts: JSON.parse(input).map((proof) => ({ id: proof.id, status: proof.negative ? "contradicted" : "supported", reason: "Fixture verifier uses the cited actual relationship" })) } : ${JSON.stringify(respond)}; process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "", structured_output: response, total_cost_usd: 0.01, usage: {}, modelUsage: { "claude-test": {} } })); return;` : ""}
  const answer = (s) => s.enum ? s.enum[0] : s.type === "number" ? 0.9 : s.type === "boolean" ? false : s.type === "array" ? [] : s.type === "object" ? Object.fromEntries(Object.entries(s.properties || {}).map(([k, v]) => [k, answer(v)])) : "x";
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "", structured_output: answer(schema), total_cost_usd: 0.001, usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 3 }, modelUsage: { "claude-test": {} } }));
}, ${delayMs}));
`,
  );
  fs.chmodSync(bin, 0o755);
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
  return { bin, calls };
}

test("the claude CLI is the host's own: override, then the running Claude Code, then PATH", () => {
  assert.equal(claudeBin({ SMARTYPANTS_CLAUDE_BIN: "/x/claude", CLAUDE_CODE_EXECPATH: process.execPath }), "/x/claude");
  assert.equal(claudeBin({ CLAUDE_CODE_EXECPATH: process.execPath }), process.execPath);
  assert.equal(claudeBin({ CLAUDE_CODE_EXECPATH: "/missing/claude" }), "claude");
  assert.equal(claudeBin({}), "claude");
});

test("claude calls are isolated: no tools, settings, MCP, skills, saved session, or prompts", () => {
  const args = claudeArgs({ schema: { type: "object" }, systemFile: "/tmp/s.txt", model: null, effort: "minimal" });
  const value = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(args[0], "-p");
  assert.equal(value("--output-format"), "json");
  assert.equal(value("--tools"), "");
  assert.equal(value("--setting-sources"), "");
  assert.equal(value("--permission-mode"), "dontAsk");
  assert.equal(value("--effort"), "low");
  for (const flag of ["--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"]) assert.ok(args.includes(flag));
  assert.equal(args.includes("--model"), false, "no model means Claude Code's default for this sign-in");
  assert.equal(JSON.stringify(args).includes("bypassPermissions"), false);
  assert.equal(JSON.stringify(args).includes("dangerously"), false);
  assert.deepEqual(claudeArgs({ schema: {}, systemFile: "s", model: "claude-opus-5-5", effort: "high" }).slice(-4), ["--model", "claude-opus-5-5", "--effort", "high"]);
});

test("the child keeps the sign-in env but is not the parent session", () => {
  const env = claudeEnv({ CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "s", ANTHROPIC_API_KEY: "k", CLAUDE_CODE_USE_BEDROCK: "1", PATH: "/bin" });
  assert.deepEqual(env, { ANTHROPIC_API_KEY: "k", CLAUDE_CODE_USE_BEDROCK: "1", PATH: "/bin" });
});

test("a failed sign-in surfaces Claude's own message", () => {
  assert.throws(() => readClaudeResult(JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login" })), /Not logged in/);
  assert.throws(() => readClaudeResult("garbage"), /no JSON/);
  const ok = readClaudeResult(JSON.stringify({ subtype: "success", structured_output: { a: 1 }, total_cost_usd: 0.002, usage: { input_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4 }, modelUsage: { "claude-opus-5-5": {} } }));
  assert.deepEqual([ok.json, ok.model, ok.cost, ok.usage.inputTokens, ok.usage.cachedTokens, ok.usage.outputTokens], [{ a: 1 }, "claude-opus-5-5", 0.002, 6, 3, 4]);
});

test("claudeJson sends the prompt on stdin and the system prompt in a file", async () => {
  const fake = fakeClaude();
  const result = await claudeJson({
    system: "SYSTEM TEXT",
    user: "USER TEXT",
    schema: { type: "object", properties: { shape: { type: "string", enum: ["cache", "store"] } } },
    env: { ...process.env, SMARTYPANTS_CLAUDE_BIN: fake.bin, CLAUDECODE: "1", ANTHROPIC_API_KEY: "sk-test" },
  });
  assert.deepEqual(result.json, { shape: "cache" });
  assert.equal(result.model, "claude-test");
  const [call] = fake.calls();
  assert.equal(call.input, "USER TEXT");
  assert.equal(call.system, "SYSTEM TEXT");
  assert.equal(call.claudecode, null);
  assert.equal(call.key, "sk-test");
});

test("a missing Claude Code CLI is a clear error", async () => {
  await assert.rejects(
    claudeJson({ system: "s", user: "u", schema: {}, env: { SMARTYPANTS_CLAUDE_BIN: path.join(os.tmpdir(), "no-such-claude") } }),
    /Claude Code CLI not found/,
  );
});

test("the claude builder writes through the host CLI and reports usage", async () => {
  const fake = fakeClaude();
  const previous = process.env.SMARTYPANTS_CLAUDE_BIN;
  process.env.SMARTYPANTS_CLAUDE_BIN = fake.bin;
  try {
    const request = { kind: "drift", instructions: "write drift", prompt: "evidence", schema: { type: "object", properties: { drift: { type: "boolean" } } }, model: null };
    const parsed = await claudeFlavor.invoke(request);
    assert.ok(parsed);
    assert.equal(request.usage.model, "claude-test");
    assert.equal(request.usage.cost, 0.001);
    const [call] = fake.calls();
    assert.equal(call.args[call.args.indexOf("--effort") + 1], "low");
    assert.equal(call.args.includes("--model"), false);
  } finally {
    if (previous === undefined) delete process.env.SMARTYPANTS_CLAUDE_BIN;
    else process.env.SMARTYPANTS_CLAUDE_BIN = previous;
  }
});

test("claude flavor: Sonnet 5.5 at high effort decides by default; Jev is the opt-in alternative", async () => {
  const fake = fakeClaude();
  const questions = {
    signal: { question: "q", options: [{ value: "noise" }, { value: "arch" }] },
    impact: { question: "q", options: [{ value: "none" }, { value: "extend" }] },
  };
  const jevUp = async () => new Response(JSON.stringify({ model: "jev-1.13.0", answers: { signal: { choice: "c1", confidence: 0.97 }, impact: { choice: "c1", confidence: 0.8 } } }));
  const env = { ...process.env, SMARTYPANTS_DECIDER: "", SMARTYPANTS_CLAUDE_BIN: fake.bin, TYPESAFE_API_KEY: "t", META_API_KEY: "m" };

  const byDefault = await createChooser({ decider: "auto", flavor: "claude" }, { env, fetchCall: jevUp }).choose({}, questions);
  assert.equal(byDefault.via, "claude", "a Jev key alone does not switch the default");
  const [call] = fake.calls();
  assert.deepEqual([call.args[call.args.indexOf("--model") + 1], call.args[call.args.indexOf("--effort") + 1]], ["claude-sonnet-5-5", "high"]);
  const pinned = await createChooser({ decider: "auto", flavor: "claude", deciderModel: "claude-opus-5-5", deciderEffort: "xhigh" }, { env }).choose({}, questions);
  assert.equal(pinned.via, "claude");
  const last = fake.calls().at(-1);
  assert.deepEqual([last.args[last.args.indexOf("--model") + 1], last.args[last.args.indexOf("--effort") + 1]], ["claude-opus-5-5", "xhigh"]);

  const calls = fake.calls().length;
  const withJev = await createChooser({ decider: "jev", flavor: "claude" }, { env, fetchCall: jevUp }).choose({}, questions);
  assert.equal(withJev.via, "jev");
  assert.equal(fake.calls().length, calls, "Jev answered, so Claude was not asked");

  const original = console.error;
  console.error = () => {};
  try {
    const down = async () => new Response("down", { status: 503 });
    const failover = await createChooser({ decider: "jev", flavor: "claude" }, { env, fetchCall: down }).choose({}, questions);
    assert.equal(failover.via, "claude", "Jev down: Claude answers, not Muse Spark");
    assert.equal(failover.answers.signal.value, "noise");
  } finally {
    console.error = original;
  }

  const noJev = createChooser({ decider: "jev", flavor: "claude" }, { env: { ...env, TYPESAFE_API_KEY: "" } });
  assert.equal(noJev.via, "claude", "decider jev without a key still decides with Claude");
  const broken = createChooser({ decider: "auto", flavor: "claude" }, { env: { ...env, TYPESAFE_API_KEY: "", SMARTYPANTS_CLAUDE_BIN: path.join(os.tmpdir(), "no-such-claude") } });
  console.error = () => {};
  try {
    assert.equal((await broken.choose({}, questions)).via, "heuristic", "no Claude CLI falls through to local rules");
  } finally {
    console.error = original;
  }
});

test("init defaults to the claude builder", () => {
  const root = tempProject();
  installProject(root);
  const { config } = readConfig(root);
  assert.equal(config.flavor, "claude");
  assert.equal(config.decider, "auto");
  assert.equal(config.deciderModel, "claude-sonnet-5-5");
  assert.equal(config.deciderEffort, "high");
  const bad = tempProject({ flavor: "claude", deciderEffort: "turbo" });
  assert.equal(readConfig(bad).reason, "invalid-decider-effort");
});

test("a builder deadline stops the claude child instead of leaving it running", async () => {
  const fake = fakeClaude({ delayMs: 5000 });
  const started = Date.now();
  await assert.rejects(
    claudeJson({ system: "s", user: "u", schema: { type: "object" }, env: { ...process.env, SMARTYPANTS_CLAUDE_BIN: fake.bin }, timeoutMs: 300 }),
    /timed out/,
  );
  assert.ok(Date.now() - started < 3000);
  const previous = process.env.SMARTYPANTS_CLAUDE_BIN;
  process.env.SMARTYPANTS_CLAUDE_BIN = fake.bin;
  try {
    await assert.rejects(claudeFlavor.invoke({ kind: "design", instructions: "i", prompt: "p", schema: { type: "object" }, timeoutMs: 300 }), /timed out/);
  } finally {
    if (previous === undefined) delete process.env.SMARTYPANTS_CLAUDE_BIN;
    else process.env.SMARTYPANTS_CLAUDE_BIN = previous;
  }
});

test("hooks give a foreground Claude turn room to finish", () => {
  const root = tempProject();
  installProject(root);
  const settings = JSON.parse(fs.readFileSync(path.join(root, ".claude/settings.json"), "utf8"));
  for (const event of ["UserPromptSubmit", "PostToolUse", "Stop"]) assert.equal(settings.hooks[event][0].hooks[0].timeout, 120);
  const plugin = JSON.parse(fs.readFileSync(new URL("../plugins/smartypants/hooks/hooks.json", import.meta.url), "utf8"));
  for (const event of Object.values(plugin.hooks)) assert.equal(event[0].hooks[0].timeout, 120);
});

test("a catch-up records every builder call and its tokens", () => {
  const root = tempProject();
  recordTurn(root, { kind: "catchup", action: "catchup", reason: "code", via: "local", selector: [], builder: { inputTokens: 900, outputTokens: 80, reasoningTokens: 0, cost: 1.02 }, builderCalls: 11 });
  const stats = loadStats(root);
  assert.deepEqual([stats.calls.builder, stats.tokens.input, stats.tokens.output, stats.cost], [11, 900, 80, 1.02]);
});

/** A small git project whose credential code lives under a "vault" folder. */
function codeProject() {
  const root = tempProject({ flavor: "claude", depth: "auto", decider: "heuristic", timeoutMs: 20000 });
  const put = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  put("api/server.py", '"""HTTP API."""\nimport vault\n\ndef handle(request):\n    return vault.resolve(request.user)\n');
  put("api/vault/credentials.py", '"""Credential store: encrypts MCP credentials with the salt key."""\nimport os\n\nclass CredentialStore:\n    def resolve(self, user):\n        return os.environ["SALT_KEY"]\n');
  put("web/app.js", "export function render() { return 'hello'; }\n");
  put("README.md", "# demo\n");
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  return root;
}

test("code evidence retrieves complete indexed symbol spans, not docstring outlines", () => {
  const root = codeProject();
  const terms = searchTerms("go deeper on how the MCP credentials are managed", "API Service");
  assert.deepEqual(terms.primary, ["mcp", "credential"]);
  const ev = codeEvidence(root, { phrase: "how the MCP credentials are managed", target: { name: "API Service" } });
  assert.equal(ev.files[0], "api/vault/credentials.py");
  assert.match(ev.text, /--- api\/vault\/credentials\.py:4-6 .*indexed-only/);
  assert.doesNotMatch(ev.text, /1: """Credential store/);
  assert.match(ev.text, /6:         return os\.environ/);
  assert.match(ev.text, /4: class CredentialStore:/);
  assert.equal(ev.files.includes("web/app.js"), false);
  assert.equal(codeEvidence(root, { phrase: "kafka partitions" }).text, "");
});

test("native tools are never enabled in Claude, including read-only ones", () => {
  const args = claudeArgs({ schema: {}, systemFile: "s", tools: ["Read", "Grep", "Glob", "Write", "Bash", "Edit"] });
  const value = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(value("--tools"), "");
  assert.equal(args.includes("--allowedTools"), false);
  assert.equal(value("--max-turns"), "2");
  assert.equal(value("--permission-mode"), "dontAsk");
  assert.equal(claudeArgs({ schema: {}, systemFile: "s" })[claudeArgs({ schema: {}, systemFile: "s" }).indexOf("--tools") + 1], "");
});

test("a deeper request with code evidence asks for code-grounded parts and corrections", () => {
  const design = { version: 1, floor: "component", nodes: [{ id: "api", name: "API Service", kind: "component", parentId: "sys", what: "Serves", why: "Needed" }], connections: [] };
  const withCode = claudeFlavor.buildRequest({ event: { type: "deeper", text: "go deeper on credentials" }, design, floor: "module", target: design.nodes[0], code: "--- api/vault/credentials.py\n4: class CredentialStore:" });
  assert.equal(withCode.code, true);
  assert.ok(withCode.schema.required.includes("corrections"));
  assert.match(withCode.instructions, /The answer is in its code/);
  assert.match(withCode.prompt, /<code_evidence>\n--- api\/vault\/credentials\.py/);
  const without = claudeFlavor.buildRequest({ event: { type: "deeper", text: "go deeper" }, design, floor: "module", target: design.nodes[0] });
  assert.equal(without.code, false);
  assert.equal(without.schema.required.includes("corrections"), false);
  assert.match(without.instructions, /standard design an experienced engineer/);
});

test("going deeper reads reachable dirty and untracked code, verifies corrections, and reports the evidence", async () => {
  const root = codeProject();
  const file = "api/vault/key_reader.py";
  fs.writeFileSync(path.join(root, file), 'import os\ndef resolve_key():\n    return os.environ["SALT_KEY"]\nif __name__ == "__main__":\n    resolve_key()\n');
  const snapshot = captureSnapshot(root);
  const semantic = scanProject(root, { files: [...snapshot.files.keys()] }).semantic;
  const record = investigationRelationships(snapshot, semantic).find((r) => r.kind === "env" && r.object === "SALT_KEY" && r.evidence.some((s) => s.file === file));
  assert.ok(record);
  saveDesign(root, markSeeded({ version: 1, floor: "component", level: "component", nodes: [
    { id: "sys", name: "Demo", kind: "system", parentId: null, what: "Demo app", why: "Example", flags: [] },
    { id: "api", name: "API Service", kind: "component", parentId: "sys", what: "Credential key is hardcoded", why: "Use a key", flags: [] },
  ], connections: [], unmappedFlags: [] }).design);
  const claim = (id, status = "supported") => ({ id, status, subject: record.subject, relation: record.kind, object: record.object, evidenceIds: [record.id], explanation: "The reachable function reads SALT_KEY from the environment" });
  const respond = {
    isDesign: true,
    nodes: [{ id: "store", name: "Credential Key Reader", blurb: "Reads configured key", tier: "service", zone: "", kind: "module", grain: "module", parentId: "api", shape: "service", what: "Reads credential key from SALT_KEY", why: "The key is set in the environment instead of hardcoded", notes: [`Key comes from SALT_KEY (${file}:3)`] }],
    connections: [], removeNodeIds: [], removeConnectionIds: [], intent: [], toolCalls: [],
    corrections: [`The credential key comes from the environment, not a hardcoded value (${file}:3)`],
    claims: [claim("node:store"), claim("note:store:0"), claim("correction:0", "contradicted")],
  };
  const fake = fakeClaude({ respond });
  const previous = process.env.SMARTYPANTS_CLAUDE_BIN;
  process.env.SMARTYPANTS_CLAUDE_BIN = fake.bin;
  const original = console.error;
  console.error = () => {};
  try {
    const result = await handleHook({ cwd: root, event: { type: "deeper", target: "how the credential key is managed" }, timeoutMs: 20000 });
    assert.equal(result.error, null);
    assert.deepEqual(result.corrections, respond.corrections);
    assert.ok(result.codeFiles.includes(file));
    const calls = fake.calls();
    assert.ok(calls.every((call) => call.args[call.args.indexOf("--tools") + 1] === ""));
    assert.match(calls[0].input, /<shared_tool_results>/);
    assert.match(calls[0].input, /<code_evidence>/);
    const report = JSON.parse(fs.readFileSync(path.join(root, ".smartypants", "deeper.json"), "utf8"));
    assert.deepEqual(report.corrections, respond.corrections);
    assert.equal(loadDesign(root).nodes.find((n) => n.id === "store").notes[0], respond.nodes[0].notes[0]);
    assert.equal((await replayInvestigation(root, report.investigation)).verified, true);
  } finally {
    console.error = original;
    if (previous === undefined) delete process.env.SMARTYPANTS_CLAUDE_BIN;
    else process.env.SMARTYPANTS_CLAUDE_BIN = previous;
  }
});

test("deepening a tiny existing project with no search hit abstains instead of inventing greenfield architecture", async () => {
  const root = tempProject({ flavor: "claude", depth: "module", seed: false });
  fs.writeFileSync(path.join(root, "index.js"), "console.log('ready');\n");
  const respond = { isDesign: true, nodes: [{ id: "invented", name: "Quantum Storage", kind: "system", grain: "system", parentId: "", what: "Invented", why: "Unsupported", notes: [] }], connections: [], removeNodeIds: [], removeConnectionIds: [], intent: [], corrections: [], toolCalls: [], claims: [] };
  const fake = fakeClaude({ respond });
  const previous = process.env.SMARTYPANTS_CLAUDE_BIN;
  process.env.SMARTYPANTS_CLAUDE_BIN = fake.bin;
  try {
    const result = await handleHook({ cwd: root, event: { type: "deeper", target: "quantum neon" }, timeoutMs: 20000 });
    assert.equal(result.error, null);
    assert.equal(result.request.code, true);
    assert.equal(result.designChanged, false);
    assert.equal(result.complete, false);
    assert.equal(loadDesign(root).nodes.length, 0);
    assert.match(fake.calls()[0].system, /Empty or incomplete retrieval is unresolved/);
    assert.match(fake.calls()[0].input, /No initial lexical matches/);
  } finally {
    if (previous === undefined) delete process.env.SMARTYPANTS_CLAUDE_BIN;
    else process.env.SMARTYPANTS_CLAUDE_BIN = previous;
  }
});

test("first-turn existing seed validates implementation claims and preserves authored intent separately", async () => {
  const root = tempProject({ flavor: "claude", seed: true, depth: "component" });
  fs.writeFileSync(path.join(root, "app.py"), 'import os\ndef main():\n    return os.environ["SETTING"]\nif __name__ == "__main__":\n    main()\n');
  const snapshot = captureSnapshot(root);
  const record = investigationRelationships(snapshot, scanProject(root, { files: [...snapshot.files.keys()] }).semantic).find((r) => r.kind === "env" && r.object === "SETTING");
  assert.ok(record);
  const cite = (id) => ({ id, status: "supported", subject: record.subject, relation: record.kind, object: record.object, evidenceIds: [record.id], explanation: "Source reads SETTING from the environment" });
  const respond = { isDesign: true, nodes: [{ id: "sys", name: "Setting App", kind: "system", grain: "system", parentId: "", what: "Reads SETTING from the environment", why: "Allows external configuration", shape: "service", tier: "service", blurb: "Reads configured setting", zone: "", notes: [] }], connections: [], removeNodeIds: [], removeConnectionIds: [], intent: ["D sys.setting env:SETTING"], toolCalls: [], claims: [cite("node:sys"), cite("intent:0")] };
  const fake = fakeClaude({ respond });
  const previous = process.env.SMARTYPANTS_CLAUDE_BIN;
  process.env.SMARTYPANTS_CLAUDE_BIN = fake.bin;
  try {
    const result = await handleHook({ cwd: root, event: { type: "user", text: "The system's p99 latency must be under 50 ms." }, timeoutMs: 20000 });
    assert.equal(result.error, null);
    assert.equal(result.request.seed, true);
    assert.equal(result.request.code, true);
    assert.equal(loadDesign(root).seeded, true);
    const atoms = loadIntent(root).atoms;
    assert.ok(atoms.some((a) => a.src === "code" && a.s === "sys.setting"));
    assert.ok(atoms.some((a) => a.src === "user" && a.k === "N"));
  } finally {
    if (previous === undefined) delete process.env.SMARTYPANTS_CLAUDE_BIN;
    else process.env.SMARTYPANTS_CLAUDE_BIN = previous;
  }
});

test("legacy edit drift reads the actual file, not suggested hook contents, and verifies contradictions", async () => {
  const root = tempProject({ flavor: "claude", seed: false, review: "edit", depth: "component" });
  const file = "runtime.py";
  fs.writeFileSync(path.join(root, file), 'import os\ndef main():\n    return os.environ["SETTING"]\nif __name__ == "__main__":\n    main()\n');
  const snapshot = captureSnapshot(root);
  const record = investigationRelationships(snapshot, scanProject(root, { files: [...snapshot.files.keys()] }).semantic).find((r) => r.kind === "env" && r.object === "SETTING");
  const design = { version: 1, floor: "component", nodes: [{ id: "sys", name: "Setting App", kind: "system", parentId: null, what: "Uses only a fixed inline setting", why: "No environment lookup", flags: [] }], connections: [], unmappedFlags: [] };
  saveDesign(root, design);
  const flag = { nodeId: "sys", intent: "Uses only a fixed inline setting", difference: "Reads SETTING from the environment" };
  const respond = { diverges: true, ...flag, flags: [flag], toolCalls: [], claims: [{ id: "flag:0", status: "contradicted", subject: record.subject, relation: record.kind, object: record.object, evidenceIds: [record.id], explanation: "Environment lookup contradicts fixed inline setting" }] };
  const fake = fakeClaude({ respond });
  const previous = process.env.SMARTYPANTS_CLAUDE_BIN;
  process.env.SMARTYPANTS_CLAUDE_BIN = fake.bin;
  const chooser = { async choose(state) { assert.match(JSON.stringify(state), /os.environ/); return { via: "scripted", answers: { verdict: { value: "diverges", confidence: .99 } } }; } };
  try {
    const result = await handleHook({ cwd: root, event: { type: "edit", path: file, contents: "proposed inline constant", diff: "proposed replacement" }, chooser, timeoutMs: 20000 });
    assert.equal(result.error, null);
    assert.equal(result.request.kind, "drift");
    assert.match(result.request.delivered.contents, /os.environ/);
    assert.equal(result.request.delivered.diff, null);
    assert.equal(result.designChanged, true);
    assert.equal(loadDesign(root).nodes[0].flags[0].difference, flag.difference);
    assert.ok(result.investigation.id);
  } finally {
    if (previous === undefined) delete process.env.SMARTYPANTS_CLAUDE_BIN;
    else process.env.SMARTYPANTS_CLAUDE_BIN = previous;
  }
});

test("a long note keeps its file citation", () => {
  const note = `${"word ".repeat(60)}(litellm/proxy/_experimental/mcp_server/outbound_credentials/resolver.py)`;
  const clipped = clipNote(note);
  assert.ok(clipped.length <= NOTE_CHARS);
  assert.ok(clipped.endsWith("(litellm/proxy/_experimental/mcp_server/outbound_credentials/resolver.py)"));
  assert.match(clipped, /word… \(/);
});
