/** Compare fresh model runs on the same snapshot and question, independently of tool replay. */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadTrace, stableJSON } from "../src/replay.js";

export function compareFacts(traces) {
  if (traces.length < 2) throw new Error("Provide at least two independent investigations");
  const first = traces[0];
  const firstPrompt = (trace) => trace.steps.find((step) => step.tool === "model")?.input.prompt;
  const prompt = firstPrompt(first);
  if (!prompt || traces.some((r) => r.snapshotId !== first.snapshotId || r.kind !== first.kind || firstPrompt(r) !== prompt)) {
    throw new Error("All runs must use the same snapshot, investigation kind, and initial model input");
  }
  const facts = traces.map((trace) => new Set(trace.claims.filter((c) => c.status === "supported" || c.status === "contradicted")
    .map((c) => stableJSON([c.status, c.subject, c.relation, c.object]))));
  const union = new Set(facts.flatMap((set) => [...set]));
  const common = [...union].filter((key) => facts.every((set) => set.has(key)));
  return { snapshotId: first.snapshotId, runs: facts.length, verifiedTriplesPerRun: facts.map((set) => set.size),
    recoveredEveryRun: common.length, distinctVerifiedTriples: union.size, agreement: union.size ? common.length / union.size : null };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [root, ...ids] = process.argv.slice(2);
  if (!root || ids.length < 2 || new Set(ids).size !== ids.length) throw new Error("Usage: uv run node eval/fact-agreement.mjs <repo> <distinct-run-id> <distinct-run-id> [...]");
  console.log(JSON.stringify(compareFacts(ids.map((id) => loadTrace(root, id))), null, 2));
}
