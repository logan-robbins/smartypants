import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isScannable, listFiles } from "./scan.js";
import { lookupConfig } from "./config.js";

const digest = (input) => createHash("sha256").update(input).digest("hex");
const format = 1;
const idPattern = /^[a-f0-9]{64}$/;
const secretName = /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|credentials|id_(?:rsa|ed25519|ecdsa)(?:\.pub)?)$/i;
const analysisVersion = digest(JSON.stringify([process.versions.node, process.versions.icu,
  ...["semantic.js", "scan.js", "deployment-evidence.js", "investigation.js", "investigation-script.js", "turnend.js", "reconciliation.js", "replay.js", "../package.json"]
    .map((file) => digest(fs.readFileSync(new URL(file, import.meta.url)))),
]));

// Object keys from separate processes or adapters need not arrive in the same order.
export function stableJSON(value) {
  return JSON.stringify(value, (_key, item) => {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      return Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]));
    }
    return item;
  });
}

export function mayReadSource(root, file, envFile) {
  const full = path.resolve(root, file);
  const relative = path.relative(root, full);
  return Boolean(relative) && !relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative)
    && isScannable(relative) && !secretName.test(path.basename(relative)) && (!envFile || full !== path.resolve(root, envFile));
}

export function captureSnapshot(root, paths = listFiles(root, Number.MAX_SAFE_INTEGER)) {
  const base = fs.realpathSync(root);
  const envFile = lookupConfig(base)?.envFile;
  const files = new Map();
  const hashes = new Map();
  for (const file of [...new Set(paths)].sort()) {
    if (typeof file !== "string" || !file || file.split("/").some((p) => !p || p === "." || p === "..") || path.isAbsolute(file)) {
      throw new Error("Invalid snapshot path");
    }
    if (!mayReadSource(base, file, envFile)) continue;
    const full = path.join(base, file);
    let bytes;
    try {
      if (fs.realpathSync(full) !== full || !fs.lstatSync(full).isFile()) continue;
      bytes = fs.readFileSync(full);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") continue;
      throw error;
    }
    if (bytes.includes(0)) continue;
    let source;
    try {
      source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      continue;
    }
    files.set(file, source);
    hashes.set(file, digest(bytes));
  }
  return { id: digest(stableJSON([...hashes])), files, hashes };
}

export function createTrace(snapshot, kind) {
  return { version: format, runId: randomUUID(), analysisVersion, snapshotId: snapshot.id, kind, steps: [], claims: [] };
}

export function materializeSnapshot(snapshot, projectName = "project") {
  if (typeof projectName !== "string" || !projectName || [".", ".."].includes(projectName) || projectName !== path.basename(projectName)) {
    throw new Error("Invalid snapshot project name");
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "smartypants-source-"));
  const root = path.join(temp, projectName);
  const cleanup = () => fs.rmSync(temp, { recursive: true, force: true });
  try {
    fs.mkdirSync(root);
    for (const [file, source] of snapshot.files) {
      const target = path.resolve(root, file);
      if (!target.startsWith(root + path.sep)) throw new Error("Source path escapes snapshot");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, source, { flag: "wx", mode: 0o400 });
    }
    return { root, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

export function recordInvocation(trace, request, result) {
  const { kind, flavor, instructions, prompt, schema, model, reasoningEffort, usage } = request;
  const promptVersion = digest(stableJSON([instructions, schema]));
  trace.steps.push({
    tool: "model",
    input: { kind, flavor, instructions, prompt, schema, model: usage?.model || model || null,
      reasoningEffort: usage && Object.hasOwn(usage, "effort") ? usage.effort : reasoningEffort || null, promptVersion },
    ...(usage ? { usage: Object.fromEntries(["inputTokens", "outputTokens", "reasoningTokens", "cachedTokens", "cost", "calls", "elapsedMs"]
      .filter((key) => Number.isFinite(usage[key])).map((key) => [key, usage[key]])) } : {}),
    output: result,
  });
}

function traceDir(root) {
  return path.join(root, ".smartypants", "investigations");
}

function sourceRef(snapshot, ref) {
  const source = snapshot.files.get(ref.file);
  if (source === undefined) throw new Error(`Missing cited source: ${ref.file}`);
  const lines = source.split("\n");
  if (!Number.isSafeInteger(ref.startLine) || !Number.isSafeInteger(ref.endLine) || ref.startLine < 1 || ref.endLine < ref.startLine || ref.endLine > lines.length) {
    throw new Error(`Invalid source span for ${ref.file}: ${ref.startLine}-${ref.endLine}`);
  }
  return { ...ref, spanHash: digest(lines.slice(ref.startLine - 1, ref.endLine).join("\n")) };
}

export function finishTrace(root, trace, snapshot) {
  if (trace.snapshotId !== snapshot.id) throw new Error("Trace belongs to a different snapshot");
  const claims = trace.claims.map((claim) => {
    const evidence = (claim.evidence || []).map((ref) => sourceRef(snapshot, ref));
    if (!["supported", "contradicted", "unresolved"].includes(claim.status)) throw new Error("Unknown evidence status");
    if (claim.status !== "unresolved" && !evidence.length) throw new Error(`Missing evidence for claim ${claim.id}`);
    return { ...claim, evidence };
  });
  const serialized = stableJSON({ ...trace, claims, manifest: [...snapshot.hashes] });
  const id = digest(serialized);
  const dir = traceDir(root);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, ".gitignore"), "*\n", { mode: 0o600 });
  const temp = path.join(dir, randomUUID() + ".tmp");
  const dest = path.join(dir, id + ".json");
  try {
    fs.writeFileSync(temp, serialized, { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, dest);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return { id, path: dest };
}

export function loadTrace(root, id) {
  if (!idPattern.test(id)) throw new Error("Expected a 64-character investigation ID");
  const raw = fs.readFileSync(path.join(traceDir(root), id + ".json"), "utf8");
  if (digest(raw) !== id) throw new Error("Investigation trace checksum mismatch");
  const trace = JSON.parse(raw);
  if (trace.version !== format) throw new Error("Unsupported investigation trace version");
  return trace;
}

// Reuse recorded model responses; re-execute deterministic tools against the same source.
export async function verifyTrace(root, id, replayStep, verifyClaims) {
  const trace = loadTrace(root, id);
  const snapshot = captureSnapshot(root);
  if (trace.snapshotId !== snapshot.id) {
    const previous = new Map(trace.manifest);
    const changed = [...new Set([...previous.keys(), ...snapshot.hashes.keys()])].filter((file) => previous.get(file) !== snapshot.hashes.get(file)).sort();
    return { verified: false, id, reason: "snapshot-changed", changed };
  }
  for (const claim of trace.claims) {
    for (const ref of claim.evidence) {
      if (sourceRef(snapshot, ref).spanHash !== ref.spanHash) return { verified: false, id, reason: "span-changed", claim: claim.id };
    }
  }
  let tools = 0;
  const context = { root, trace };
  for (const [stepIndex, step] of trace.steps.entries()) {
    if (step.tool === "model") continue;
    if (typeof replayStep !== "function") throw new Error("Investigation tool replay unavailable");
    const output = await replayStep(snapshot, step, context);
    if (stableJSON(output) !== stableJSON(step.output)) return { verified: false, id, reason: "tool-output-mismatch", stepIndex,
      analysisVersionChanged: trace.analysisVersion !== analysisVersion };
    tools++;
  }
  if (trace.claims.some((claim) => claim.status !== "unresolved")) {
    if (typeof verifyClaims !== "function") throw new Error("Claim verification unavailable");
    if (!await verifyClaims(snapshot, trace, context)) return { verified: false, id, reason: "claim-verification-failed" };
  }
  const count = (status) => trace.claims.filter((claim) => claim.status === status).length;
  return { verified: true, id, snapshotId: trace.snapshotId, tools, claims: trace.claims.length,
    supported: count("supported"), contradicted: count("contradicted"), unresolved: count("unresolved"),
    recordedModelErrors: trace.steps.filter((step) => step.tool === "model" && step.output?.error).length };
}
