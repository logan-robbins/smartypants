/** Review changed files against recorded architecture, not path/name heuristics.
 * Uncertain, failed, or incomplete reviews remain pending even across commits.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { lookupConfig } from "./config.js";
import { DESIGN_DIR } from "./model.js";
import { renderIntent } from "./intent.js";
import { editFeatures } from "./salience.js";
import { boundaries, inScope, isInfraFile, isManifest, isTestFile, renderScan, scanProject } from "./scan.js";
import { captureSnapshot, createTrace, finishTrace, materializeSnapshot, mayReadSource, recordInvocation } from "./replay.js";
import { EDIT_VERDICTS, REVIEW_CONFIDENCE, reviewQuestion } from "./triage.js";
import { runInvestigation } from "./investigation.js";

export const TURN_STATE = "turn-state.json";
const STATE_LIMIT = 75000; // leave space for serialized questions and protocol overhead
const DIFF_CHUNK = 22000;
const CONTEXT_LIMIT = 22000;
const ABSTAIN = "needs_more_evidence";
const QUIET = /\.(?:md|rst|lock|snap|png|jpe?g|gif|svg|ico)$|(?:^|\/)(?:readme|changelog|license|contributing)[^/]*$|(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|\.gitignore)$/i;

function git(root, args) {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024 });
  } catch {
    return null;
  }
}

function statePath(root) {
  return path.join(root, DESIGN_DIR, TURN_STATE);
}

export function loadTurnState(root) {
  try {
    return JSON.parse(fs.readFileSync(statePath(root), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return { head: null, files: {}, pending: {} };
  }
}

function saveTurnState(root, state) {
  fs.mkdirSync(path.join(root, DESIGN_DIR), { recursive: true });
  const dest = statePath(root);
  const temp = `${dest}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(state)}\n`);
    fs.renameSync(temp, dest);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function hashFile(root, file) {
  try {
    const full = path.join(root, file);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) return `link:${fs.readlinkSync(full)}`;
    if (!stat.isFile()) return null;
    return crypto.createHash("sha256").update(String(stat.mode & 0o777)).update("\0").update(fs.readFileSync(full)).digest("hex");
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return "deleted";
    throw error;
  }
}

function statusFiles(root) {
  const status = git(root, ["status", "--porcelain=v1", "-z", "-uall", "--no-renames"]);
  return status == null ? null : status.split("\0").filter(Boolean).map((line) => line.slice(3));
}

function changedBetween(root, base, head) {
  if (!base || !head || base === head) return [];
  const result = git(root, ["diff", "--no-renames", "--name-only", "-z", base, head]);
  if (result == null) throw new Error(`Cannot enumerate committed changes from ${base} to ${head}`);
  return result.split("\0").filter(Boolean);
}

/** Git HEAD is a discovery cursor, not a coverage cursor. Per-file pending
 * entries retain the original comparison base if a review has not succeeded.
 */
export function turnChanges(root) {
  const dirty = statusFiles(root);
  if (dirty == null) return { git: false, files: [], head: null };
  const head = (git(root, ["rev-parse", "HEAD"]) || "").trim() || null;
  const state = loadTurnState(root);
  const include = lookupConfig(root)?.include || null;
  const committed = changedBetween(root, state.head, head);
  const stagedOrDirty = new Set(dirty);
  const candidates = new Set([...dirty, ...committed, ...Object.keys(state.files || {}), ...Object.keys(state.pending || {})]);
  const files = [];
  const hashes = {};
  for (const file of [...candidates].sort()) {
    if (file.startsWith(`${DESIGN_DIR}/`) || file === "smartypants.config.json" || !inScope(file, include)) continue;
    const hash = hashFile(root, file);
    hashes[file] = hash;
    if (!state.pending?.[file] && state.files?.[file] === hash) continue;
    const base = state.pending?.[file]?.base ?? state.head ?? head;
    // A formerly reviewed untracked file disappearing is also a removal.
    if (!stagedOrDirty.has(file) && !committed.includes(file) && !state.pending?.[file] && !state.files?.[file]) continue;
    files.push({ path: file, hash, base, status: hash === "deleted" ? "deleted" : state.files?.[file] ? "changed" : "new" });
  }
  return { git: true, files, head, hashes, previousHead: state.head, dirty };
}

/** Record only explicitly successful files. An abstention, a failed writer,
 * or a file edited while reviewing it stays pending. Dirty file hashes prevent
 * repeated review; clean entries are retired once their commit is seen.
 */
export function recordReviewed(root, changes, successful = []) {
  if (!changes.git) return;
  const state = loadTurnState(root);
  const files = { ...(state.files || {}) };
  const pending = { ...(state.pending || {}) };
  const done = new Set(successful.map((file) => typeof file === "string" ? file : file.path));
  const dirtyNow = statusFiles(root);
  if (!dirtyNow) throw new Error("Cannot enumerate current worktree when recording review coverage");
  const dirty = new Set(dirtyNow);
  for (const change of changes.files) {
    if (done.has(change.path) && hashFile(root, change.path) === change.hash) {
      delete pending[change.path];
      files[change.path] = change.hash;
    } else {
      pending[change.path] = { base: change.base, hash: change.hash };
    }
  }
  for (const file of Object.keys(files)) if (!dirty.has(file) && !pending[file]) delete files[file];
  saveTurnState(root, { head: changes.head, files, pending, at: new Date().toISOString() });
}

/** The full patch, including deletions and every hunk. Untracked contents are
 * supplied verbatim; absence is labeled, never represented by a fake patch.
 */
export function fileDiff(root, change, previousHead) {
  const base = change.base ?? previousHead;
  // An unborn repository has no HEAD; diff from the empty tree to the
  // current working copy (not merely the index) to include unstaged edits.
  const baseline = base || (git(root, ["hash-object", "-t", "tree", "/dev/null"]) || "").trim();
  if (!baseline) throw new Error(`Cannot establish diff baseline for ${change.path}`);
  const diff = git(root, ["--literal-pathspecs", "diff", "--no-color", "--no-ext-diff", "--no-renames", "-U3", baseline, "--", change.path]);
  if (diff == null) throw new Error(`Cannot read complete diff for ${change.path} from ${baseline}`);
  if (diff) return diff;
  if (change.hash === "deleted") return "";
  const file = path.join(root, change.path);
  if (!fs.lstatSync(file).isFile()) return "";
  const bytes = fs.readFileSync(file);
  if (bytes.includes(0)) return "";
  return bytes.toString("utf8");
}

function splitDiff(diff) {
  const chunks = [];
  for (let offset = 0; offset < diff.length;) {
    let end = Math.min(offset + DIFF_CHUNK, diff.length);
    if (end < diff.length) {
      const line = diff.lastIndexOf("\n", end);
      if (line >= offset) end = line + 1;
    }
    chunks.push(diff.slice(offset, end));
    offset = end;
  }
  return chunks;
}

function designState(design, intent) {
  // Keep what, why, and actual directed connections, not merely a part list.
  return {
    parts: (design.nodes || []).map(({ id, name, parentId, what, why, notes, tier, zone }) => ({ id, name, parentId, what, why, notes, tier, zone })),
    connections: (design.connections || []).map(({ fromId, toId, kind, label }) => ({ fromId, toId, kind, label })),
    intent: renderIntent(intent),
  };
}

function changedLines(diff) {
  const spans = [];
  let line = 0;
  for (const text of diff.split("\n")) {
    const hunk = text.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) { line = Number(hunk[1]); continue; }
    if (!line || text.startsWith("+++")) continue;
    if (text.startsWith("+")) { spans.push(line++); continue; }
    if (text.startsWith(" ")) { line++; continue; }
    if (text.startsWith("-")) spans.push(line);
  }
  return spans;
}

function sourceSpan(snapshot, file, startLine, endLine) {
  const source = snapshot.files.get(file);
  if (source === undefined) return null;
  const lines = source.split("\n");
  if (startLine < 1 || startLine > lines.length) return null;
  const end = Math.min(endLine, lines.length);
  return { file, startLine, endLine: end, text: lines.slice(startLine - 1, end).join("\n") };
}

/** Deterministic second-pass retrieval. Follow changed definitions and their
 * incoming and outgoing relationships, then inspect configuration references.
 * Every omission is explicit; no negative verdict can rely on omitted context.
 */
export function reviewContext(snapshot, semantic, { file, diff, status }) {
  const symbols = semantic.symbols || [];
  const edges = semantic.edges || [];
  const byId = new Map(symbols.map((symbol) => [symbol.id, symbol]));
  const lines = changedLines(diff);
  const changed = symbols.filter((s) => s.file === file && (!lines.length || lines.some((line) => line >= s.startLine && line <= s.endLine)));
  const local = changed.length ? changed : symbols.filter((s) => s.file === file);
  const linked = new Set(local.map((s) => s.id));
  const relations = [];
  for (let depth = 0; depth < 2; depth++) {
    const frontier = new Set(linked);
    for (const edge of edges) {
      if (!frontier.has(edge.source) && !frontier.has(edge.target)) continue;
      if (!relations.includes(edge)) relations.push(edge);
      linked.add(edge.source);
      linked.add(edge.target);
    }
  }
  const configNames = new Set([...diff.matchAll(/\b[A-Z][A-Z0-9_]{3,}\b/g)].map((m) => m[0]));
  const names = new Set(local.map((s) => s.name).filter((name) => name.length > 2 && !name.includes("<")));
  // A removed definition is not present in the new index. Look for its old
  // name as well as changed identifiers in runtime config.
  const removed = diff.split("\n").filter((line) => line.startsWith("-") && !line.startsWith("---")).join("\n");
  for (const m of removed.matchAll(/\b(?:function|def|class|func|fn|const)\s+([A-Za-z_]\w*)/g)) names.add(m[1]);
  const refs = [];
  const omissions = [];
  let chars = 0;
  const seen = new Set();
  const add = (span, reason) => {
    if (!span) { omissions.push(`missing source for ${reason}`); return; }
    const key = `${span.file}:${span.startLine}-${span.endLine}`;
    if (seen.has(key)) return;
    seen.add(key);
    const size = JSON.stringify(span).length + reason.length;
    if (chars + size > CONTEXT_LIMIT) { omissions.push(`context limit: ${key} (${reason})`); return; }
    refs.push({ ...span, reason });
    chars += size;
  };
  for (const id of [...linked].sort()) {
    const s = byId.get(id);
    if (s) add(sourceSpan(snapshot, s.file, s.startLine, s.endLine), local.some((l) => l.id === id) ? "changed symbol" : "caller/callee");
  }
  for (const edge of relations) {
    for (const ref of edge.evidence || []) add(sourceSpan(snapshot, ref.file, ref.startLine, ref.endLine), edge.kind);
  }
  for (const fact of semantic.facts || []) {
    const ref = fact.source;
    if (ref && (ref.file === file || linked.has(ref.symbol))) add(sourceSpan(snapshot, ref.file, ref.startLine, ref.endLine), fact.kind);
  }
  // Configuration, entrypoint wiring, and indirect callers may not have
  // resolved AST edges; match exact symbol/config identifiers in snapshot.
  const units = new Set(local.map((s) => s.unit).filter(Boolean));
  for (const [other, body] of snapshot.files) {
    const config = isInfraFile(other) || isManifest(other) || /\.(?:json|ya?ml|toml|ini|conf|cfg|properties|xml)$/i.test(other);
    if (other === file || isTestFile(other)) continue;
    const ownConfig = config && [...units].some((unit) => unit !== "." && other.startsWith(`${unit}/`));
    const bodyLines = body.split("\n");
    for (let i = 0; i < bodyLines.length; i++) {
      const words = new Set(bodyLines[i].match(/[A-Za-z_$][\w$]*/g) || []);
      if (![...names, ...configNames].some((name) => words.has(name))) continue;
      add(sourceSpan(snapshot, other, Math.max(1, i - 2), i + 4), config ? "configuration reference" : "symbol reference");
    }
    if (ownConfig) add(sourceSpan(snapshot, other, 1, bodyLines.length), "unit configuration");
  }
  const relevantFiles = new Set([file, ...refs.map((ref) => ref.file)]);
  const coverage = semantic.coverage || {};
  for (const missing of [...(coverage.unsupported || []), ...(coverage.omitted || []), ...(coverage.failed || []).map((item) => item.file)]) {
    if (relevantFiles.has(missing) && !isManifest(missing) && !isInfraFile(missing)) omissions.push(`semantic index incomplete: ${missing}`);
  }
  const unresolved = (semantic.unresolved || []).filter((item) => item.source && relevantFiles.has(item.source.file));
  if (status !== "deleted" && snapshot.files.has(file) && !local.length) {
    const count = snapshot.files.get(file).split("\n").length;
    add(sourceSpan(snapshot, file, 1, count), "changed file");
  }
  return {
    changedSymbols: local.map(({ id, name, file, startLine, endLine, reachable }) => ({ id, name, file, startLine, endLine, reachable })),
    relationships: relations.map(({ kind, source, target }) => ({ kind, source, target })),
    references: refs, unresolved, omissions: [...new Set(omissions)],
    limitations: coverage.limitations || [],
  };
}

function answerFor(response, id) {
  const answer = response?.answers?.[id];
  if (!answer || !EDIT_VERDICTS.some((o) => o.value === answer.value) || !Number.isFinite(answer.confidence) || answer.confidence < 0 || answer.confidence > 1) {
    return { value: ABSTAIN, confidence: 0, reason: "invalid-or-missing-answer" };
  }
  return { ...answer, via: response.via || "unknown" };
}

const decisive = (a) => Boolean(a && a.value !== ABSTAIN && a.confidence >= REVIEW_CONFIDENCE);
const quietVerdict = (a) => a?.value === "conforms" || a?.value === "not-architectural";

function summarizeAnswers(answers) {
  if (!answers.length || answers.some((a) => !decisive(a))) return { value: ABSTAIN, confidence: 0, reason: "incomplete-or-uncertain-chunk-review" };
  if (answers.some((a) => a.value === "diverges") && answers.some((a) => a.value === "new-boundary")) return { value: ABSTAIN, confidence: 0, reason: "conflicting-architectural-verdicts" };
  const value = ["diverges", "new-boundary", "conforms", "not-architectural"].find((v) => answers.some((a) => a.value === v));
  return { value, confidence: Math.min(...answers.map((a) => a.confidence)), via: answers[0].via };
}

/** Deterministically pack requests by actual serialized evidence size. Each
 * chunk is answered independently. An oversized common context cannot silently
 * drop design or code; the affected files remain pending.
 */
async function askBatches(chooser, common, items, pass, trace) {
  const answers = new Map();
  let batch = [];
  async function flush() {
    if (!batch.length) return;
    const questions = Object.fromEntries(batch.map((item, i) => [`f${i}`, reviewQuestion(item.path, pass)]));
    const state = { ...common, stage: pass, files: batch.map(({ key, ...item }, i) => ({ id: `f${i}`, ...item })) };
    let response;
    try {
      response = await chooser.choose(state, questions);
      recordInvocation(trace, { kind: "turn-end", ...(response.request || {}), prompt: response.request?.prompt || JSON.stringify({ state, questions }), flavor: response.via || "unknown" }, { answers: response.answers, via: response.via, error: response.error });
    } catch (error) {
      response = { answers: {}, error: String(error) };
      recordInvocation(trace, { kind: "turn-end", flavor: chooser.via, prompt: JSON.stringify({ state, questions }) }, response);
    }
    batch.forEach((item, i) => answers.set(item.key, { ...answerFor(response, `f${i}`), ...(response.error ? { selectorError: response.error } : {}) }));
    batch = [];
  }
  const size = (entries) => JSON.stringify({ ...common, stage: pass, files: entries }).length + entries.length * 2000;
  for (const item of items) {
    if (size([item]) > STATE_LIMIT) {
      answers.set(item.key, { value: ABSTAIN, confidence: 0, reason: "request-evidence-limit" });
      continue;
    }
    if (batch.length && size([...batch, item]) > STATE_LIMIT) await flush();
    batch.push(item);
  }
  await flush();
  return answers;
}

/** Return explicit coverage and abstentions alongside builder work. */
export async function reviewTurn({ root, design, intent, chooser }) {
  const changes = turnChanges(root);
  if (!changes.git) return { reviewed: [], verdicts: {}, drift: [], grown: [], sync: false, infra: [], quiet: [], pending: [], changes, reason: "not-a-git-repo" };
  const reviewed = [];
  const infra = [];
  const quiet = [];
  const verdicts = {};
  const items = [];
  const chunksByFile = new Map();
  const envFile = lookupConfig(root)?.envFile;
  for (const change of changes.files) {
    if (isTestFile(change.path) || (!isManifest(change.path) && QUIET.test(change.path))) {
      quiet.push(change);
      verdicts[change.path] = { value: "not-architectural", confidence: 1, via: "local", reason: "non-runtime-artifact" };
      continue;
    }
    if (!mayReadSource(root, change.path, envFile) || !change.hash || change.hash.startsWith("link:")) {
      verdicts[change.path] = { value: ABSTAIN, confidence: 0, reason: "source-not-available-for-review" };
      continue;
    }
    try {
      change.diff = fileDiff(root, change, changes.previousHead);
    } catch (error) {
      verdicts[change.path] = { value: ABSTAIN, confidence: 0, reason: error instanceof Error ? error.message : String(error) };
      continue;
    }
    if (!change.diff || /^Binary files /m.test(change.diff)) {
      verdicts[change.path] = { value: ABSTAIN, confidence: 0, reason: "complete-diff-unavailable" };
      continue;
    }
    if (isInfraFile(change.path)) infra.push(change);
    reviewed.push(change);
    change.owners = editFeatures({ path: change.path, contents: change.diff }, design).owners;
    const chunks = splitDiff(change.diff);
    chunksByFile.set(change.path, chunks.length);
    for (const [index, diff] of chunks.entries()) items.push({ key: `${change.path}\0${index}`, path: change.path, status: change.status, chunk: index + 1, totalChunks: chunks.length, diff });
  }
  const snapshot = changes.files.length ? captureSnapshot(root) : null;
  if (snapshot && changes.files.some((change) => hashFile(root, change.path) !== change.hash)) throw new Error("Worktree changed while collecting complete diffs");
  const trace = snapshot ? createTrace(snapshot, "turn-end") : null;
  if (trace) trace.projectName = path.basename(root);
  const investigation = { snapshot, trace, scan: null };
  let first = new Map();
  let second = new Map();
  if (design.nodes.length && items.length) {
    const common = designState(design, intent);
    first = await askBatches(chooser, common, items, "full-diff", trace);
    // Every negative verdict deserves caller/configuration context, even if
    // the model was confident from the changed snippet alone. Uncertain positives
    // also get the second pass; a heuristic abstention cannot resolve itself.
    const follow = items.filter((item) => {
      const a = first.get(item.key);
      return a && a.via !== "heuristic" && (!decisive(a) || quietVerdict(a));
    });
    if (follow.length) {
      const semantic = prepareTurnScan(investigation).semantic;
      if (!semantic) throw new Error("Semantic source index unavailable for turn review");
      const contexts = new Map();
      for (const item of follow) {
        if (!contexts.has(item.path)) {
          const change = reviewed.find((c) => c.path === item.path);
          const input = { file: change.path, diff: change.diff, status: change.status };
          const context = reviewContext(snapshot, semantic, input);
          trace.steps.push({ tool: "turn-context", input, output: context });
          contexts.set(item.path, context);
          change.context = context;
        }
      }
      const enriched = follow.map((item) => ({ ...item, prior: first.get(item.key), context: contexts.get(item.path) }));
      second = await askBatches(chooser, common, enriched, "follow-symbols-callers-config", trace);
      for (const item of enriched) {
        const answer = second.get(item.key);
        if (answer && quietVerdict(answer) && (item.context.omissions.length || item.context.unresolved.length)) second.set(item.key, { value: ABSTAIN, confidence: 0, reason: "related-source-omitted" });
      }
    }
    for (const change of reviewed) {
      const count = chunksByFile.get(change.path);
      const answers = Array.from({ length: count }, (_, index) => second.get(`${change.path}\0${index}`) || first.get(`${change.path}\0${index}`));
      const verdict = summarizeAnswers(answers);
      verdicts[change.path] = { ...verdict, chunks: count, answers };
    }
  } else if (reviewed.length) {
    for (const change of reviewed) verdicts[change.path] = { value: "new-boundary", confidence: 1, via: "local", reason: "no-recorded-design" };
  }
  const drift = reviewed.filter((change) => verdicts[change.path]?.value === "diverges");
  const grown = reviewed.filter((change) => verdicts[change.path]?.value === "new-boundary");
  const accepted = reviewed.filter((change) => quietVerdict(verdicts[change.path]));
  const pending = changes.files.filter((change) => verdicts[change.path]?.value === ABSTAIN);
  // Selector proposals are not verified implementation claims. The persisted
  // builder result, when any, is a separate step in the pipeline.
  if (trace) trace.decisions = changes.files.map((change) => ({ file: change.path, verdict: verdicts[change.path] || { value: ABSTAIN } }));
  return { reviewed, verdicts, drift, grown, infra, quiet, accepted, pending, sync: grown.length > 0, changes, investigation };
}

/** Build the same immutable source index used during replay. */
function prepareTurnScan(investigation) {
  if (!investigation.scan) {
    const copy = materializeSnapshot(investigation.snapshot, investigation.trace.projectName);
    try {
      investigation.scan = scanProject(copy.root, { files: [...investigation.snapshot.files.keys()] });
    } finally {
      copy.cleanup();
    }
  }
  return investigation.scan;
}

export async function investigateTurnChange({ review, adapter, request, change, design, intent, mode, timeoutMs }) {
  const investigation = review.investigation;
  const semantic = prepareTurnScan(investigation).semantic;
  if (!semantic) throw new Error("Semantic source index unavailable for turn review");
  return runInvestigation({ adapter, request, snapshot: investigation.snapshot, semantic, trace: investigation.trace, design, intent, mode, focusFiles: [change.path], timeoutMs });
}

export function reviewSourceCurrent(root, review) {
  return !review.investigation?.snapshot || captureSnapshot(root).id === review.investigation.snapshot.id;
}

export function persistTurnReview(root, review, successful) {
  const investigation = review.investigation;
  if (!investigation?.trace) return null;
  investigation.trace.coverage = { successful: successful.map((c) => c.path), pending: review.changes.files.filter((c) => !successful.includes(c)).map((c) => c.path) };
  return finishTrace(root, investigation.trace, investigation.snapshot);
}

/** Replay only the deterministic retrieval step using an immutable scan. */
export function replayTurnStep(snapshot, step, semantic) {
  if (step.tool !== "turn-context") throw new Error(`Unknown turn review tool: ${step.tool}`);
  return reviewContext(snapshot, semantic, step.input);
}

/** Evidence for a design sync: inventory plus complete new-boundary/infra patches. */
export function syncEvidence(root, review) {
  const scan = review.investigation ? prepareTurnScan(review.investigation) : scanProject(root);
  const lines = [
    `Code changed this turn: ${review.changes.files.map((c) => `${c.status} ${c.path}`).join(", ")}`,
    "Update the architecture only where the evidence establishes an actual durable part or flow. Uncertainty is not a new boundary.",
    "", renderScan(scan, 9000),
  ];
  for (const change of review.grown || []) lines.push("", `--- ${change.path}`, change.diff || "", change.context ? JSON.stringify(change.context) : "");
  return { text: lines.join("\n"), boundaries: boundaries(scan) };
}

/** Complete delivered evidence, with no silent suffix truncation. */
export function driftEvidence(review) {
  return review.drift.map((change) => `--- ${change.path} (${change.status})\n${change.diff || ""}\n${change.context ? JSON.stringify(change.context) : ""}`).join("\n\n");
}
