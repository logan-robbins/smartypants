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
 * A stand-in claude CLI for the explainer, run out of process: it answers the
 * top level from the entry point's ref and every walkthrough from block R2,
 * and logs each prompt to calls.jsonl.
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
  const answer = schema.properties.capabilities
    ? { name: "Shop", oneLine: "Takes orders and charges for them.", audience: [{ who: "Shoppers", how: "A terminal command", links: whole(ref("src/shop/cli.py")) }],
        capabilities: [{ id: "place-order", title: "An order gets placed and paid", plain: "The shop checks, charges and records an order.", why: "So orders are paid for.", links: [{ ref: ref("src/shop/cli.py"), startLine: 7, endLine: 14 }] }] }
    : { title: "Placing an order", summary: "Checked, charged, recorded.",
        steps: [{ id: "check", title: "Check the order", comesIn: "An item", happens: "It is checked.", decides: "Refuse unknown items", goesOut: "A total", keptIn: "", rules: ["Only tea and cake"], limits: ["At most 10"], why: "No unsellable orders.", deeper: true, links: whole(ref("src/shop/orders.py:9")) }] };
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
