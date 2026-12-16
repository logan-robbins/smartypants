import path from "node:path";
import { readConfig } from "./config.js";
import { autoDeepenTarget, deeperFloor, nextLevel, runDeeper } from "./deeper.js";
import { codeEvidence } from "./evidence.js";
import { runInvestigation } from "./investigation.js";
import { captureSnapshot, createTrace, finishTrace, materializeSnapshot, mayReadSource } from "./replay.js";
import { inScope, scanProject, renderScan, projectSize } from "./scan.js";
import { catchupOwnsSeed, runCatchup, saveCatchup } from "./catchup.js";
import { createExplainer } from "./explain.js";
import { applyDrift } from "./drift.js";
import { loadEnvFile } from "./env.js";
import { adapterFor } from "./flavors/index.js";
import { heuristicAtoms, loadIntent, INTENT_TOKEN_BUDGET, rememberAtoms, renderIntent, saveIntent } from "./intent.js";
import { createChooser } from "./jev.js";
import { loadLedger, projectSketch, seedPending } from "./ledger.js";
import { applyDesign, canvasModel, loadDesign, markSeeded, saveDesign } from "./model.js";
import { normalizeStdin } from "./normalize.js";
import { saveRemovalStatus } from "./removals.js";
import { restoreLastRemoval, runRemove } from "./remove.js";
import { matchNode } from "./salience.js";
import { recordTurn } from "./stats.js";
import { TAXONOMY, floorRank } from "./taxonomy.js";
import { triageEdit, triageTurn } from "./triage.js";
import { driftEvidence, investigateTurnChange, persistTurnReview, recordReviewed, reviewSourceCurrent, reviewTurn, syncEvidence } from "./turnend.js";

/** Same budget as the background worker: a Claude design turn takes ~15 s. */
const DEFAULT_TIMEOUT_MS = 90000;
/** A seed or drift on existing code reads files before it answers. */
export const INVESTIGATION_TIMEOUT_MS = 300000;

/** Set on the builder process so a hook it fires (Muse command, Pi extension) returns. */
export const BUILDER_GUARD = "SMARTYPANTS_BUILDING";

export function builderIsRunning(env = process.env) {
  return env[BUILDER_GUARD] === "1";
}

export async function withBuilderGuard(fn) {
  const previous = process.env[BUILDER_GUARD];
  process.env[BUILDER_GUARD] = "1";
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env[BUILDER_GUARD];
    else process.env[BUILDER_GUARD] = previous;
  }
}

function withTimeout(promise, ms) {
  const limit = Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_TIMEOUT_MS;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("smartypants builder timed out")), limit);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function traceUsage(trace) {
  const usage = trace.steps.filter((step) => step.tool === "model").map((step) => ({ ...step.usage, calls: step.usage?.calls || 1 }));
  return Object.fromEntries(["inputTokens", "outputTokens", "reasoningTokens", "cachedTokens", "cost", "calls"].map((key) => [key, usage.reduce((sum, item) => sum + (item[key] || 0), 0)]));
}

function inert(error = null) {
  return {
    exitCode: 0,
    inert: true,
    adapterInvoked: false,
    request: null,
    error,
    designChanged: false,
  };
}

function coarser(a, b) {
  return floorRank(a) <= floorRank(b) ? a : b;
}

/**
 * Which floor the builder works at. Fixed depth uses the config. Auto depth
 * starts at the triaged level and follows the design's current level.
 */
function floorFor(config, design, decision, target) {
  if (decision.action === "deepen" && target) return deeperFloor(target);
  if (!config.auto) return config.depth;
  if (!design.nodes.length) return decision.level || "component";
  // The diagram only gets finer: a turn that talks about parts lifts the level.
  const current = design.level || "component";
  const wanted = decision.level && floorRank(decision.level) > floorRank(current) ? decision.level : current;
  return coarser(wanted, config.depth);
}

async function runBuilder(adapter, request, timeoutMs) {
  return withBuilderGuard(() => {
    // Adapters that run a child process stop it at the same deadline.
    request.timeoutMs ??= timeoutMs;
    const pending = Promise.resolve().then(() => adapter.invoke(request));
    pending.catch(() => {});
    return withTimeout(pending, timeoutMs);
  });
}

/**
 * Shared hook entry. Always exits successfully. A missing config, an invalid
 * flavor, or a builder failure leaves the persisted design as it was.
 *
 * Each turn is triaged first (local features, then one Jev-protocol selector
 * call). Noise costs nothing, constraints are stored as IntentCode without a
 * builder call, and only design-changing turns reach the builder.
 */
export async function handleHook(options = {}) {
  const started = Date.now();
  const cwd = process.env.SMARTPANTS_ROOT || options.cwd || process.cwd();
  if (builderIsRunning()) return inert();
  const found = readConfig(cwd);
  if (!found.config) {
    if (found.present) console.error(`smartypants: config ignored (${found.reason})`);
    return inert();
  }
  const config = found.config;

  const event = options.event || normalizeStdin(options.stdin ?? "");
  if (!event) return inert();
  if (event.type === "edit" && path.isAbsolute(event.path || "")) {
    const relative = path.relative(cwd, event.path);
    if (!relative.startsWith("..")) event.path = relative.split(path.sep).join("/");
  }
  if (event.type === "edit" && event.path && (!mayReadSource(cwd, event.path, config.envFile) || !inScope(event.path, config.include))) return inert();
  if (event.type === "user" && !String(event.text || "").trim()) return inert();
  if (event.type === "edit" && !event.path && !event.contents && !event.diff) return inert();
  if ((event.type === "deeper" || event.type === "remove") && !String(event.target || "").trim()) return inert();

  const adapter = adapterFor(config.flavor);
  if (!adapter) {
    console.error("smartypants: config ignored (invalid-flavor)");
    return inert();
  }

  try {
    loadEnvFile(cwd, config.envFile);
  } catch (error) {
    console.error(`smartypants: env file ignored (${error.message})`);
    return inert(error.message);
  }

  const timeoutMs = options.timeoutMs ?? config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const selectorUsage = [];
  const chooser = options.chooser || createChooser(config, { record: (usage) => selectorUsage.push(usage) });

  if (event.type === "catchup") return runCatchupEvent({ cwd, config, started });
  if (event.type === "remove") return runRemoveEvent({ cwd, config, target: String(event.target || "").trim(), started });
  if (event.type === "restore") return runRestoreEvent({ cwd, target: String(event.target || "").trim() || null });
  if (event.type === "turn-end") return runTurnEnd({ cwd, config, adapter, chooser, selectorUsage, started, timeoutMs, options });
  // With turn-end review, single edits wait for the end of the turn.
  if (event.type === "edit" && config.review === "turn") return inert();

  const design = loadDesign(cwd);
  const intent = loadIntent(cwd);
  let editSnapshot = null;
  let editEvent = event;
  if (event.type === "edit") {
    try {
      editSnapshot = captureSnapshot(cwd);
      editEvent = { ...event, contents: editSnapshot.files.get(event.path) || "", diff: "" };
    } catch (error) {
      return inert(error instanceof Error ? error.message : String(error));
    }
  }
  const seeding = seedPending(design, config) && !catchupOwnsSeed(cwd);
  const kindOf = seeding ? "seed" : event.type === "edit" ? "drift" : event.type === "deeper" ? "deepen" : "design";

  let decision;
  try {
    if (seeding) decision = { action: "seed", reason: "baseline", via: "local" };
    else if (event.type === "deeper") {
      const match = matchNode(design.nodes, event.target);
      decision = { action: "deepen", reason: "command", via: "local", ...(match.node ? { target: match.node.id } : {}) };
    } else if (event.type === "edit" && design.nodes.length && !editSnapshot?.files.has(event.path)) decision = { action: "drift", reason: "source-missing", via: "local" };
    else if (event.type === "edit") decision = await triageEdit({ event: editEvent, design, intent, chooser });
    else decision = await triageTurn({ text: event.text, design, intent, chooser, auto: config.auto });
  } catch (error) {
    decision = { action: kindOf === "drift" ? "drift" : "design", reason: "triage-failed", via: "none" };
    console.error(`smartypants: triage failed (${error instanceof Error ? error.message : String(error)})`);
  }
  const target = decision.target ? design.nodes.find((node) => node.id === decision.target) : null;
  const floor = floorFor(config, design, decision, target);
  const kind = decision.action === "deepen" ? "deepen" : kindOf;
  console.error(`smartypants flavor=${config.flavor} floor=${floor} kind=${kind} triage=${decision.action}:${decision.reason} via=${decision.via}`);

  const finish = (result, extra = {}) => {
    recordTurn(cwd, {
      kind,
      action: decision.action,
      reason: decision.reason,
      via: decision.via,
      selector: selectorUsage,
      builder: result.request?.usage || null,
      ...(result.request?.usage?.calls ? { builderCalls: result.request.usage.calls } : {}),
      target: decision.target,
      gained: extra.gained || 0,
      ms: Date.now() - started,
    });
    return { exitCode: 0, inert: false, triage: decision, ...result };
  };

  if (decision.action === "skip") {
    return finish({ adapterInvoked: false, request: null, error: null, designChanged: false, skipped: decision.reason });
  }

  const budget = config.intentTokens || INTENT_TOKEN_BUDGET;
  if (decision.action === "remember") {
    const atoms = heuristicAtoms(event.text, design);
    if (atoms.length) {
      const remembered = rememberAtoms(intent, atoms, { source: "user", budget });
      if (remembered.changed) saveIntent(cwd, remembered.intent);
      return finish({ adapterInvoked: false, request: null, error: null, designChanged: false, remembered: remembered.gained }, { gained: remembered.gained.length });
    }
    decision.action = "design";
    decision.reason = `${decision.reason}+no-local-atoms`;
  }

  // Existing code always uses the same grounded path, even when the first
  // search returns no matches or the quick seed is the first event.
  const size = kind === "deepen" || seeding ? projectSize(cwd) : null;
  const existingCode = kind === "drift" || Boolean(size && (design.seeded || size.source > 0 || size.infra > 0));
  if (kind === "deepen" && existingCode) return finish(await deepenFromCode({ cwd, config, target, ask: event.target || event.text || "" }));
  let code = null;
  let snapshot = null;
  let trace = null;
  let scan = null;
  let sketch = "";
  let groundedEvent = event;
  if (existingCode) {
    let materialized;
    try {
      snapshot = editSnapshot || captureSnapshot(cwd);
      trace = createTrace(snapshot, kind);
      trace.projectName = path.basename(cwd);
      materialized = materializeSnapshot(snapshot, trace.projectName);
      const files = [...snapshot.files.keys()];
      scan = scanProject(materialized.root, { files });
      trace.semantic = scan.semantic;
      if (event.type === "edit") {
        if (!event.path || !snapshot.files.has(event.path)) {
          trace.claims.push({ id: "changed-file", status: "unresolved", value: event.path || "", evidence: [], evidenceIds: [], reason: "Changed source is not present in the captured working tree" });
          const investigation = finishTrace(cwd, trace, snapshot);
          return finish({ adapterInvoked: false, request: null, error: null, designChanged: false, investigation, complete: false, claims: trace.claims });
        }
        groundedEvent = { ...event, contents: snapshot.files.get(event.path), diff: "" };
        code = { files: [event.path], text: "" };
      } else code = codeEvidence(materialized.root, { phrase: event.text || event.target || target?.name || "", target, files, semantic: scan.semantic });
      sketch = seeding ? renderScan(scan) : "";
      console.error(`smartypants: code investigation starts with ${code.files.length} matching files`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (trace) finishTrace(cwd, trace, snapshot);
      return finish({ adapterInvoked: false, request: null, error: message, designChanged: false });
    } finally {
      materialized?.cleanup();
    }
  } else if (seeding) sketch = projectSketch(cwd);
  const legacy = loadLedger(cwd).entries.map((entry) => entry.gist);
  const subjects = kind === "drift" && decision.owners?.length ? decision.owners : undefined;
  const request = adapter.buildRequest({
    config,
    event: kind === "deepen" ? { type: "deeper", text: event.text || `go deeper on ${target?.name || event.target}` } : groundedEvent,
    design: canvasModel(design, config.depth),
    floor: floor,
    taxonomy: TAXONOMY,
    cwd,
    seed: seeding,
    sketch,
    ledger: legacy,
    intent: writerIntent(intent, subjects),
    target,
    owners: decision.owners || [],
    existingCode,
  });

  let parsed;
  let investigated;
  let investigation;
  try {
    if (existingCode) {
      investigated = await withBuilderGuard(() => runInvestigation({ adapter, request, snapshot, semantic: scan.semantic, trace, design, intent: renderIntent(intent), mode: request.kind === "drift" ? "drift" : "design", focusFiles: code.files, timeoutMs: Math.max(timeoutMs, INVESTIGATION_TIMEOUT_MS) }));
      parsed = investigated.parsed;
      request.usage = traceUsage(trace);
      investigation = finishTrace(cwd, trace, snapshot);
      if (captureSnapshot(cwd).id !== snapshot.id) return finish({ adapterInvoked: true, request, error: "source changed during investigation; rerun against the new worktree", designChanged: false, investigation, stale: true });
    } else parsed = await runBuilder(adapter, request, timeoutMs);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (trace) {
      request.usage = traceUsage(trace);
      if (!investigation) investigation = finishTrace(cwd, trace, snapshot);
    }
    console.error(`smartypants: ${message}`);
    return finish({ adapterInvoked: true, request, error: message, designChanged: false, ...(investigation ? { investigation } : {}) });
  }

  try {
    const fresh = loadDesign(cwd);
    let applied = request.kind === "drift" ? applyDrift(fresh, parsed) : applyDesign(fresh, parsed, floor);
    if (!existingCode && request.kind === "seed" && (parsed?.flags || parsed?.diverges === true)) {
      const drifted = applyDrift(applied.design, parsed);
      if (drifted.changed) applied = { design: drifted.design, changed: true };
    }
    if (seeding && (!existingCode || (parsed?.isDesign === true && applied.changed))) {
      const marked = markSeeded(applied.design);
      applied = { design: marked.design, changed: applied.changed || marked.changed };
    }
    if (config.auto && applied.changed && request.kind !== "drift") {
      const base = applied.design.level || floor;
      const level = request.kind !== "deepen" && floorRank(floor) > floorRank(base) ? floor : base;
      const lifted = nextLevel({ ...applied.design, level });
      applied.design.level = lifted;
    }
    if (applied.changed) saveDesign(cwd, applied.design);

    // Intent: user turns evolve it, code only adds drift atoms.
    const lines = [];
    if (request.kind === "drift") {
      for (const flag of parsed?.flags?.length ? parsed.flags : parsed?.diverges ? [parsed] : []) {
        if (flag.intent && flag.difference) lines.push(`! ${flag.nodeId || "unmapped"} intent:${flag.intent} code:${flag.difference}`);
      }
    } else {
      lines.push(...(Array.isArray(parsed?.intent) ? parsed.intent : []));
      if (!existingCode && !lines.length && event.text) lines.push(...heuristicAtoms(event.text, applied.design));
    }
    let gained = 0;
    if (lines.length) {
      const remembered = rememberAtoms(loadIntent(cwd), lines, { source: existingCode || request.kind === "drift" ? "code" : "user", budget });
      if (remembered.changed) saveIntent(cwd, remembered.intent);
      gained = remembered.gained.length;
    }

    if (existingCode && seeding && event.type === "user") {
      const userAtoms = heuristicAtoms(event.text, applied.design);
      if (userAtoms.length) {
        const remembered = rememberAtoms(loadIntent(cwd), userAtoms, { source: "user", budget });
        if (remembered.changed) saveIntent(cwd, remembered.intent);
        gained += remembered.gained.length;
      }
    }
    const result = { adapterInvoked: true, request, error: null, designChanged: applied.changed };
    if (existingCode) {
      result.codeFiles = [...new Set([...code.files, ...investigated.claims.flatMap((claim) => claim.evidence.map((span) => span.file))])];
      result.investigation = investigation;
      result.coverage = investigated.coverage;
      result.claims = investigated.claims;
      result.complete = investigated.completed && investigated.claims.length > 0 && !investigated.claims.some((claim) => claim.status === "unresolved") && !(scan.semantic.coverage?.unsupported?.length || scan.semantic.coverage?.failed?.length || scan.semantic.coverage?.omitted?.length || scan.semantic.coverage?.entryGaps?.length || scan.semantic.coverage?.unresolved);
    }
    const remaining = timeoutMs - (Date.now() - started);
    if (
      config.autoDeepen &&
      request.kind === "design" &&
      applied.changed &&
      options.followup !== false &&
      remaining > Math.min(8000, timeoutMs / 2)
    ) {
      const next = autoDeepenTarget(applied.design, loadIntent(cwd), decision.features, config.autoDeepen);
      if (next) {
        console.error(`smartypants: auto-deepen ${next.id} (pressure ${next.score})`);
        const nested = await handleHook({ ...options, cwd, event: { type: "deeper", target: next.id }, timeoutMs: remaining, followup: false });
        result.deepened = next.id;
        result.designChanged = result.designChanged || nested.designChanged;
      }
    }
    return finish(result, { gained });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`smartypants: ${message}`);
    return finish({ adapterInvoked: true, request, error: message, designChanged: false });
  }
}

/** A level's model usage as a stats builder entry; a cached level cost nothing. */
function levelUsage(level) {
  if (level.cached) return null;
  const u = level.usage || {};
  return { inputTokens: u.inputTokens || 0, outputTokens: u.outputTokens || 0, cost: u.cost || 0, model: u.model || null, elapsedMs: u.elapsedMs || 0 };
}

/**
 * Going deeper on a part drawn from existing code: its linked code plus one hop,
 * one explainer call per first open (deeper.js, explain.js).
 */
async function deepenFromCode({ cwd, config, target, ask }) {
  if (!target) return { adapterInvoked: false, request: null, error: `no part of the diagram matches "${ask}"`, designChanged: false };
  try {
    const result = await withBuilderGuard(() => runDeeper({ root: cwd, nodeId: target.id, explainer: createExplainer(cwd), auto: config.auto }));
    const usage = levelUsage(result.level);
    console.error(`smartypants: deeper on ${target.id} ${result.level.cached ? "reused (unchanged code)" : `read ${result.level.read.files.length} files`}`);
    return { adapterInvoked: !result.level.cached, request: { kind: "deepen", usage: usage && { ...usage, calls: 1 } }, error: null, designChanged: result.changed, cached: result.level.cached, codeFiles: result.level.read.files };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`smartypants: ${message}`);
    return { adapterInvoked: false, request: null, error: message, designChanged: false };
  }
}

/** Catch-up draws the top level from entry points and infrastructure (catchup.js, explain.js). */
async function runCatchupEvent({ cwd, config, started }) {
  console.error(`smartypants flavor=${config.flavor} kind=catchup`);
  try {
    const result = await withBuilderGuard(() => runCatchup({ root: cwd, explainer: createExplainer(cwd), auto: config.auto }));
    const builder = levelUsage(result.level);
    recordTurn(cwd, { kind: "catchup", action: "catchup", reason: result.level.cached ? "cached" : "code", via: "local", selector: [], builder, builderCalls: 1, ms: Date.now() - started });
    return { exitCode: 0, inert: false, adapterInvoked: !result.level.cached, request: null, error: null, designChanged: result.changed, catchup: result.state };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    saveCatchup(cwd, { state: "failed", error: message, message: `Catch-up failed: ${message}` });
    console.error(`smartypants: catch-up failed (${message})`);
    return { exitCode: 0, inert: false, adapterInvoked: true, request: null, error: message, designChanged: false };
  }
}

/** The reader removed a box (remove.js): one explainer call; the canvas reads progress from removals.json. */
async function runRemoveEvent({ cwd, config, target, started }) {
  console.error(`smartypants flavor=${config.flavor} kind=remove target=${target}`);
  const name = loadDesign(cwd).nodes.find((n) => n.id === target)?.name || target;
  saveRemovalStatus(cwd, { state: "running", id: target, message: `Removing ${name}…` });
  try {
    const { record, usage } = await withBuilderGuard(() => runRemove({ root: cwd, nodeId: target }));
    const builder = { inputTokens: usage?.inputTokens || 0, outputTokens: usage?.outputTokens || 0, cost: usage?.cost || 0, model: usage?.model || null, elapsedMs: usage?.elapsedMs || 0 };
    recordTurn(cwd, { kind: "remove", action: "remove", reason: "reader", via: "local", selector: [], builder, builderCalls: 1, ms: Date.now() - started, target });
    saveRemovalStatus(cwd, { state: "done", id: target, message: `Removed ${record.name}; its job is now part of ${record.ownerName}` });
    return { exitCode: 0, inert: false, adapterInvoked: true, request: null, error: null, designChanged: true, removal: record };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    saveRemovalStatus(cwd, { state: "failed", id: target, error: message, message: `Could not remove ${name}: ${message}` });
    console.error(`smartypants: remove failed (${message})`);
    return { exitCode: 0, inert: false, adapterInvoked: true, request: null, error: message, designChanged: false };
  }
}

/** Undo of a removal: no model call; the box and its arrows come back as they were. */
function runRestoreEvent({ cwd, target }) {
  try {
    const { record } = restoreLastRemoval({ root: cwd, nodeId: target });
    saveRemovalStatus(cwd, { state: "done", id: record.id, message: `Brought back ${record.name}` });
    return { exitCode: 0, inert: false, adapterInvoked: false, request: null, error: null, designChanged: true, removal: record };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    saveRemovalStatus(cwd, { state: "failed", id: target, error: message, message: `Could not undo the removal: ${message}` });
    return { exitCode: 0, inert: false, adapterInvoked: false, request: null, error: message, designChanged: false };
  }
}

/**
 * Intent for the drift writer. The whole memory when it is small (the usual
 * case: ~200 tokens), because a decision about one part ("products cache is
 * read-through") is often what a change to another part breaks. Only a large
 * memory is narrowed to the touched parts.
 */
export const WRITER_INTENT_CHARS = 2400;
function writerIntent(intent, owners) {
  const full = renderIntent(intent);
  if (full.length <= WRITER_INTENT_CHARS || !owners?.length) return full;
  return renderIntent(intent, { subjects: [...owners, "sys"] });
}

/**
 * Review every changed file using an immutable tree; a selector proposal only
 * routes work. The same grounded writer as catch-up/deepen validates changes.
 * Coverage advances per file only after a final supported outcome.
 */
async function runTurnEnd({ cwd, config, adapter, chooser, selectorUsage, started, timeoutMs }) {
  const design = loadDesign(cwd);
  const intent = loadIntent(cwd);
  let review;
  try {
    review = await reviewTurn({ root: cwd, design, intent, chooser });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`smartypants: turn review failed (${message})`);
    return inert(message);
  }
  const changed = review.changes.files.length;
  console.error(`smartypants flavor=${config.flavor} kind=turn-end files=${changed} reviewed=${review.reviewed.length} drift=${review.drift.length} infra=${review.infra.length} pending=${review.pending.length} sync=${review.sync}`);
  const builderUsage = [];
  let adapterInvoked = false;
  let designChanged = false;
  const successful = [...(review.quiet || []), ...(review.accepted || [])];
  const errors = [];
  const pendingReasons = {};
  const budget = config.intentTokens || INTENT_TOKEN_BUDGET;
  for (const change of review.pending) pendingReasons[change.path] = review.verdicts[change.path]?.reason || "selector-needs-more-evidence";

  // Per-file writer requests avoid accepting a batch's unexamined members.
  const work = [
    ...review.drift.map((change) => ({ change, mode: "drift" })),
    ...review.grown.map((change) => ({ change, mode: "design" })),
  ];
  for (const { change, mode } of work) {
    const fresh = loadDesign(cwd);
    const memory = renderIntent(loadIntent(cwd));
    const floor = config.auto ? fresh.level || "component" : config.depth;
    const owners = change.owners || [];
    try {
      const evidence = mode === "drift" ? driftEvidence({ drift: [change] }) : syncEvidence(cwd, { ...review, grown: [change] }).text;
      const request = adapter.buildRequest({
        config,
        event: mode === "drift" ? { type: "edit", path: change.path, contents: "", diff: evidence } : { type: "user", text: evidence },
        design: canvasModel(fresh, config.depth),
        floor,
        taxonomy: TAXONOMY,
        cwd,
        intent: memory,
        owners,
      });
      const remaining = timeoutMs - (Date.now() - started);
      if (remaining < 1) throw new Error("turn-end review deadline reached");
      adapterInvoked = true;
      const checked = await withBuilderGuard(() => investigateTurnChange({ review, adapter, request, change, design: fresh, intent: memory, mode, timeoutMs: remaining }));
      builderUsage.push(...checked.usage);
      if (!reviewSourceCurrent(cwd, review)) throw new Error("worktree changed during review; review will be retried");
      const parsed = checked.parsed;
      const unresolved = !checked.completed || checked.claims.some((claim) => claim.status === "unresolved");
      // A high-confidence positive is still not a verified contradiction or
      // boundary; if the writer produces no grounded claim, keep it pending.
      const supported = checked.claims.some((claim) => mode === "drift" ? claim.status === "contradicted" && claim.id.startsWith("flag:") : claim.status !== "unresolved");
      if (!checked.completed || !supported) {
        pendingReasons[change.path] = "writer-needs-more-evidence";
        continue;
      }
      const applied = mode === "drift" ? applyDrift(fresh, parsed) : applyDesign(fresh, parsed, floor);
      if (applied.changed) {
        saveDesign(cwd, applied.design);
        designChanged = true;
      }
      const lines = mode === "drift"
        ? (parsed.flags || []).filter((flag) => flag.intent && flag.difference).map((flag) => `! ${flag.nodeId || "unmapped"} intent:${flag.intent} code:${flag.difference}`)
        : Array.isArray(parsed.intent) ? parsed.intent : [];
      if (lines.length) saveIntent(cwd, rememberAtoms(loadIntent(cwd), lines, { source: "code", budget }).intent);
      if (unresolved) pendingReasons[change.path] = "some-writer-claims-unresolved";
      else successful.push(change);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(message);
      pendingReasons[change.path] = message;
    }
  }

  // Negative verdicts depended on the same snapshot. A changed source tree
  // invalidates them rather than advancing the ledger under stale evidence.
  if (changed && !reviewSourceCurrent(cwd, review)) {
    for (const change of successful.splice(0)) pendingReasons[change.path] = "worktree-changed-during-review";
  }
  const investigation = persistTurnReview(cwd, review, successful);
  recordReviewed(cwd, review.changes, successful);
  const pending = review.changes.files.filter((c) => !successful.includes(c)).map((c) => ({ path: c.path, reason: pendingReasons[c.path] || "not-reviewed" }));
  const cost = builderUsage.reduce((sum, u) => sum + (u.cost || 0), 0);
  recordTurn(cwd, {
    kind: "turn-end",
    action: review.drift.length || review.sync ? "review" : pending.length ? "needs_more_evidence" : "skip",
    reason: changed ? `${successful.length}/${changed} reviewed, ${pending.length} pending, ${review.drift.length} drift candidates, ${review.infra.length} infra` : "no changes",
    via: selectorUsage.length ? "selector" : "local",
    selector: selectorUsage,
    builder: builderUsage.length ? { cost, inputTokens: builderUsage.reduce((s, u) => s + (u.inputTokens || 0), 0), outputTokens: builderUsage.reduce((s, u) => s + (u.outputTokens || 0), 0) } : null,
    ms: Date.now() - started,
  });
  if (errors.length) console.error(`smartypants: ${errors.join("; ")}`);
  return {
    exitCode: 0, inert: false, adapterInvoked, request: null, error: errors[0] || null, designChanged,
    review: {
      files: changed, reviewed: review.reviewed.map((c) => c.path), successful: successful.map((c) => c.path), pending,
      drift: review.drift.map((c) => c.path), infra: review.infra.map((c) => c.path), verdicts: review.verdicts, sync: review.sync,
      investigation: investigation?.id || null,
    },
  };
}
