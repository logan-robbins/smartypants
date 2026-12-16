/**
 * Catch-up: draw the diagram's top level from the code, for a project that
 * already exists when Smartypants is turned on.
 *
 *   explainer.top()   entry points + infrastructure ─> one call ─> system, components, connections
 *   topResult         ─> applyDesign ─> replaceStale (old top-level parts the answer replaced leave) ─> design.json (seeded)
 *
 * Only the top level: every part below it is drawn when someone goes deeper on
 * it (pipeline's deeper event). Running catch-up again on unchanged code reuses
 * the cached level and changes nothing.
 *
 * Progress is written to .smartypants/catchup.json so the canvas can show it.
 */
import fs from "node:fs";
import path from "node:path";
import { topResult } from "./explain-design.js";
import { loadRemovals, withoutRemoved } from "./removals.js";
import { replaceStale } from "./replace-stale.js";
import { applyDesign, loadDesign, markSeeded, saveDesign, DESIGN_DIR } from "./model.js";

export const CATCHUP_FILE = "catchup.json";

export function catchupPath(root) {
  return path.join(root, DESIGN_DIR, CATCHUP_FILE);
}

export function loadCatchup(root) {
  try {
    return JSON.parse(fs.readFileSync(catchupPath(root), "utf8"));
  } catch {
    return null;
  }
}

export function saveCatchup(root, state, { replace = false } = {}) {
  fs.mkdirSync(path.join(root, DESIGN_DIR), { recursive: true });
  const next = { ...(replace ? {} : loadCatchup(root) || {}), ...state, at: new Date().toISOString() };
  const file = catchupPath(root);
  // Write then rename, so the canvas never reads half a file.
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(next)}\n`);
  fs.renameSync(`${file}.tmp`, file);
  return next;
}

/** A running or finished catch-up replaces the quick path-sketch seed. */
export function catchupOwnsSeed(root) {
  const state = loadCatchup(root);
  if (!state) return false;
  if (state.state === "running" && Date.now() - Date.parse(state.startedAt || 0) > 30 * 60 * 1000) return false;
  return state.state === "running" || state.state === "done";
}

/**
 * Draw the top level. `explainer` is createExplainer's {top}; `auto` sets the
 * diagram's level to component, the level catch-up draws.
 * Returns {design, changed, state, level}. A failure leaves the diagram as it was
 * and the state "failed" with the reason.
 */
export async function runCatchup({ root, explainer, auto = false }) {
  const started = Date.now();
  const { removed } = loadRemovals(root);
  saveCatchup(root, { state: "running", message: "Reading the entry points and infrastructure", startedAt: new Date().toISOString(), error: null }, { replace: true });
  let level;
  try {
    level = await explainer.top({ removed: removed.filter((r) => r.kind === "component") });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    saveCatchup(root, { state: "failed", error: message, message: `Catch-up failed: ${message}`, seconds: Math.round((Date.now() - started) / 1000) });
    throw error;
  }
  const fresh = loadDesign(root);
  const result = withoutRemoved(topResult(fresh, level), removed);
  const applied = applyDesign(fresh, result, "module");
  const { design: current, dropped } = replaceStale(applied.design, result);
  let design = markSeeded(current).design;
  if (auto) design = { ...design, level: design.level || "component" };
  const changed = applied.changed || dropped.length > 0 || !fresh.seeded || design.level !== fresh.level;
  if (changed) saveDesign(root, design);
  const cost = level.cached ? 0 : level.usage?.cost || 0;
  const state = saveCatchup(root, {
    state: "done",
    message: `Drew ${level.system.name} and ${level.components.length} parts from ${level.read.files.length} entry and infrastructure files${level.cached ? " (unchanged code: reused)" : ""}${dropped.length ? `; replaced ${dropped.length} old part${dropped.length === 1 ? "" : "s"}` : ""}`,
    finishedAt: new Date().toISOString(), seconds: Math.round((Date.now() - started) / 1000),
    cost, calls: level.cached ? 0 : 1, cached: level.cached, files: level.read.files, key: level.key, replaced: dropped,
  });
  return { design: loadDesign(root), changed, state, level };
}
