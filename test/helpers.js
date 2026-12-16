import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function tempProject(config) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "smartypants-"));
  if (config) {
    fs.writeFileSync(path.join(root, "smartypants.config.json"), `${JSON.stringify(config, null, 2)}\n`);
  }
  return root;
}

export function designFile(root) {
  return path.join(root, ".smartypants", "design.json");
}

export function readBytes(file) {
  return fs.existsSync(file) ? fs.readFileSync(file) : null;
}

// Tests never call a provider: the selector falls back to local heuristics.
process.env.SMARTYPANTS_DECIDER ??= "heuristic";
// A live Meta key in the environment must not turn tests into paid calls.
process.env.META_BASE_URL ??= "http://127.0.0.1:9";
// Nor may the host's Claude Code sign-in: the claude flavor finds no CLI and fails fast.
process.env.SMARTYPANTS_CLAUDE_BIN ??= path.join(os.tmpdir(), "smartypants-no-claude-cli");

/**
 * A stand-in claude CLI for the explainer on the explain-shop fixture, run out
 * of process. It answers by schema: the top level (system, components) from the
 * CLI entry and the helm deployment; a component's parts from orders.py; a
 * module's facts from payments.py. It logs each prompt to calls.jsonl.
 */
export function fakeExplainClaude() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smartypants-fake-explain-"));
  const bin = path.join(dir, "claude");
  const log = path.join(dir, "calls.jsonl");
  const script = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  const schema = JSON.parse(args[args.indexOf("--json-schema") + 1]);
  fs.appendFileSync(LOG, JSON.stringify({ input }) + "\n");
  const ref = (file) => (input.match(new RegExp("\\[(R\\d+)\\] " + file)) || [])[1];
  const whole = (r) => [{ ref: r, startLine: 0, endLine: 0 }];
  const part = (id, name, links, extra = {}) => ({ id, name, blurb: name, what: name + " does its one job", why: name + " changes on its own", tier: "service", zone: "", shape: "service", links, ...extra });
  // A removal folds the box into its parent: "<id> | <name> | <kind> ... | inside <parent>" under "Removed box:".
  const removed = (input.match(/Removed box:\n(\S+) \|[^\n]*\| inside (\S+)/) || []).slice(1);
  const answer = schema.properties.ownerId
    ? { job: "Takes the commands typed at the terminal", ownerId: removed[1], removeNodeIds: [removed[0]], connections: [], removeConnectionIds: [],
        nodes: [{ id: removed[1], name: "", blurb: "Tea and cake shop run from the terminal", what: "Takes orders typed at the terminal", why: "One place that sells tea and cake", tier: "service", zone: "", kind: "system", grain: "system", parentId: "", shape: "service", notes: [] }] }
    : schema.properties.system
    ? { system: { name: "Shop", blurb: "Tea and cake shop", what: "Takes orders from the terminal", why: "One place that sells tea and cake", zone: "", links: whole(ref("src/shop/cli.py")) },
        components: [
          part("terminal", "Terminal Command", [{ ref: ref("src/shop/cli.py"), startLine: 7, endLine: 11 }], { tier: "client", shape: "client" }),
          part("orders", "Order Desk", [{ ref: ref("src/shop/cli.py"), startLine: 12, endLine: 14 }]),
          part("deploy", "Shop Deployment", whole(ref("helm/templates/deployment.yaml")), { tier: "infra", zone: "k8s" }),
        ],
        connections: [{ from: "terminal", to: "orders", kind: "control", label: "place an order" }] }
    : schema.properties.parts
      ? { parts: [part("check", "Order Check", whole(ref("src/shop/orders.py"))), part("ledger", "Order Ledger", whole(ref("src/shop/orders.py")), { shape: "store" })],
          connections: [{ from: "check", to: "ledger", kind: "data", label: "record the order" }] }
      : { facts: [{ text: "Charges the card before the order is recorded", links: whole(ref("src/shop/payments.py") || "R1") }] };
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "", structured_output: answer, total_cost_usd: 0.004, usage: { input_tokens: 100, output_tokens: 20 }, modelUsage: { "claude-test": {} } }));
});
`.replace("LOG", JSON.stringify(log));
  fs.writeFileSync(bin, script);
  fs.chmodSync(bin, 0o755);
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
  return { bin, calls };
}

/** A copy of the explain-shop fixture: a CLI entry, the modules behind it, infra, and auxiliary files with markers. */
export function shopProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "smartypants-explain-"));
  fs.cpSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "explain-shop"), root, { recursive: true });
  return root;
}

/** A copy of the explain-notes fixture: a CLI entry over an internal engine package and a store package, with a test file. */
export function notesProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "smartypants-explain-"));
  fs.cpSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "explain-notes"), root, { recursive: true });
  return root;
}
