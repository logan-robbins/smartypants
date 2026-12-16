/**
 * Going deeper: when to do it without being asked, and doing it on existing code.
 *
 * A node earns expansion when the conversation keeps loading detail onto it:
 * intent atoms about it, turns that mention it together with internals, and
 * drift flags on it. A node that already has children (or notes, for a
 * module) is expanded and never auto-deepened again.
 */
import { detailResult, noteLinks, partsResult } from "./explain-design.js";
import { applyDesign, loadDesign, saveDesign } from "./model.js";
import { loadRemovals, withoutRemoved } from "./removals.js";
import { slug } from "./taxonomy.js";

const ATOM_WEIGHT = { N: 1, D: 1, F: 1, X: 1, "!": 2, E: 0.5, Q: 0.5, G: 0 };

export function isExpanded(design, node) {
  if (node.kind === "module") return Boolean(node.notes?.length);
  return (design.nodes || []).some((child) => child.parentId === node.id);
}

export function pressure(design, intent, node, features = null) {
  let score = 0;
  const id = slug(node.id);
  for (const atom of intent?.atoms || []) {
    const head = atom.s.split(".")[0];
    if (head === id || head.split(">").includes(id)) score += ATOM_WEIGHT[atom.k] ?? 0;
  }
  score += 2 * (node.flags?.length || 0);
  if (features?.nodes?.includes(node.id) && (features.internals?.length || features.numbers?.length)) score += 2;
  return score;
}

/** The single node most in need of expansion, or null. One per turn keeps cost bounded. */
export function autoDeepenTarget(design, intent, features, threshold = 3) {
  if (!threshold) return null;
  let best = null;
  for (const node of design?.nodes || []) {
    if (node.kind === "system") continue;
    if (isExpanded(design, node)) continue;
    const score = pressure(design, intent, node, features);
    if (score >= threshold && (!best || score > best.score)) best = { id: node.id, score };
  }
  return best;
}

/** Floor a deepen call needs so the expansion is not filtered out. */
export function deeperFloor(node) {
  return node.kind === "system" ? "component" : "module";
}

const NEXT = { system: "component", component: "module", module: "module" };

/**
 * After a design turn in auto mode, lift the global level one step when most
 * boxes at the current level already carry detail.
 */
export function nextLevel(design) {
  const level = design.level || "component";
  const atLevel = (design.nodes || []).filter((node) => node.kind === level);
  if (!atLevel.length || level === "module") return level;
  const expanded = atLevel.filter((node) => isExpanded(design, node)).length;
  return expanded / atLevel.length >= 0.6 ? NEXT[level] : level;
}

/**
 * Go deeper on one drawn part of existing code. `explainer` is createExplainer's {open}.
 *
 *   node.notes ─> noteLinks ─> explainer.open (its code + one hop) ─> partsResult | detailResult ─> applyDesign ─> design.json
 *
 * A system or component gets child parts (parentId = node) and their connections;
 * a module gets its deep-dive facts appended to its notes. A part with no code
 * links was not drawn from code and is refused. Returns {design, changed, level, node}.
 */
export async function runDeeper({ root, nodeId, explainer, auto = false }) {
  const design = loadDesign(root);
  const node = design.nodes.find((n) => n.id === nodeId);
  if (!node) throw new Error(`no part "${nodeId}" on the diagram`);
  const links = noteLinks(node.notes);
  if (!links.length) throw new Error(`${node.name} has no code links; build the diagram from code first`);
  const { removed } = loadRemovals(root);
  const level = await explainer.open({ node, trail: trailOf(design, node), links, known: knownParts(design, node), removed: removed.filter((r) => r.parentId === node.id) });
  const fresh = loadDesign(root);
  const current = fresh.nodes.find((n) => n.id === nodeId);
  if (!current) throw new Error(`${node.name} was removed while going deeper`);
  const parsed = current.kind === "module" ? detailResult(current, level) : partsResult(fresh, current, level);
  const applied = applyDesign(fresh, withoutRemoved(parsed, removed), "module");
  let next = applied.design;
  if (auto && applied.changed) next = { ...next, level: nextLevel(next) };
  if (applied.changed) saveDesign(root, next);
  return { design: next, changed: applied.changed, level, node: current };
}

/** The node's ancestors, then the node: what each one is, as the explainer's trail. */
function trailOf(design, node) {
  const byId = new Map(design.nodes.map((n) => [n.id, n]));
  const chain = [];
  for (let at = node, seen = new Set(); at && !seen.has(at.id); at = byId.get(at.parentId)) {
    seen.add(at.id);
    chain.unshift({ name: at.name, what: at.what });
  }
  return chain;
}

/** Parts a new connection may reach: the system, its components, and the node's own children. */
function knownParts(design, node) {
  return design.nodes
    .filter((n) => n.id !== node.id && (n.kind === "system" || n.kind === "component" || n.parentId === node.id))
    .map(({ id, name, kind, step }) => ({ id, name, kind, ...(step ? { step } : {}) }));
}
