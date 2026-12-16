/**
 * After a catch-up: the old top-level parts its new answer replaces leave the diagram.
 *
 *   applyDesign(old design, new top level) ─> replaceStale(design, result) ─> saveDesign (renumbers steps)
 *
 * The new answer is the code's top level now. An old component (or system) the answer did
 * not draw again and that was itself drawn from code (it carries code links) is stale:
 *   - it is dropped;
 *   - its replacement is the new part sharing the most of its linked files; a tie goes to the
 *     most overlapping lines in those files, then the most similar name, then the step
 *     closest to its old step; the parts drilled into under it move there, and its arrows
 *     are redirected there (self-loops and duplicates dropped);
 *   - no clear replacement (still tied, or no new part shares its files): with parts inside
 *     it stays (drilled-into modules are never lost); with nothing inside it goes with its arrows.
 * A box with no code links was built in conversation: it stays, under the new system when
 * its system was replaced. Removed boxes (removals.js) never reach the result, so they stay out.
 */
import { noteLinks } from "./explain-design.js";
import { stepPath } from "./steps.js";

function linkedFiles(node) {
  return new Set(noteLinks(node.notes).map((l) => l.file));
}

/** Lines of `a`'s linked ranges that `b`'s ranges in the same files also cover. */
function lineOverlap(a, b) {
  const theirs = noteLinks(b.notes);
  let lines = 0;
  for (const mine of noteLinks(a.notes)) {
    for (const other of theirs) {
      if (other.file !== mine.file) continue;
      lines += Math.max(0, Math.min(mine.endLine, other.endLine) - Math.max(mine.startLine, other.startLine) + 1);
    }
  }
  return lines;
}

const words = (name) => new Set(String(name || "").toLowerCase().match(/[a-z0-9]+/g) || []);

/** Jaccard similarity of the two names' words. */
function nameSimilarity(a, b) {
  const mine = words(a.name);
  const theirs = words(b.name);
  const shared = [...mine].filter((w) => theirs.has(w)).length;
  return shared ? shared / new Set([...mine, ...theirs]).size : 0;
}

/** Closeness of b's step to a's old step (higher is closer); 0 for every candidate when a has none. */
function stepCloseness(a, b) {
  const mine = stepPath(a.step);
  const theirs = stepPath(b.step);
  if (!mine || !theirs) return 0;
  return -Math.abs(mine[mine.length - 1] - theirs[theirs.length - 1]);
}

/** The candidates scoring highest under `score`. */
function best(candidates, score) {
  const scored = candidates.map((node) => ({ node, value: score(node) }));
  const top = Math.max(...scored.map((c) => c.value));
  return scored.filter((c) => c.value === top).map((c) => c.node);
}

/**
 * {node} replacing `stale`, {tied: true}, or {} when no fresh node shares its files: among
 * those sharing linked files, the most shared files; a tie goes to the most overlapping lines
 * in those files, then the most similar name, then the step closest to the stale part's old step.
 */
function replacementFor(stale, fresh) {
  const files = linkedFiles(stale);
  let left = fresh.filter((node) => [...linkedFiles(node)].some((f) => files.has(f)));
  if (!left.length) return {};
  const tieBreaks = [
    (node) => [...linkedFiles(node)].filter((f) => files.has(f)).length,
    (node) => lineOverlap(stale, node),
    (node) => nameSimilarity(stale, node),
    (node) => stepCloseness(stale, node),
  ];
  for (const score of tieBreaks) {
    left = best(left, score);
    if (left.length === 1) return { node: left[0] };
  }
  return { tied: true };
}

/**
 * design: the design after applyDesign(old, result); result: the catch-up's top level (topResult).
 * -> {design, dropped: [{id, name, replacedBy}]}; the same design when nothing is stale.
 */
export function replaceStale(design, result) {
  const drawn = new Set((result?.nodes || []).map((n) => n.id));
  const system = (result?.nodes || []).find((n) => n.kind === "system");
  if (!system || !design.nodes.some((n) => n.id === system.id)) return { design, dropped: [] };
  const fresh = design.nodes.filter((n) => drawn.has(n.id) && n.kind === "component");
  const fromCode = (n) => noteLinks(n.notes).length > 0;
  const oldSystems = new Set(design.nodes.filter((n) => n.kind === "system" && n.id !== system.id).map((n) => n.id));
  const topLevel = (n) => n.id === system.id || oldSystems.has(n.id) || (n.kind === "component" && (n.parentId === system.id || oldSystems.has(n.parentId)));
  const candidates = design.nodes.filter((n) => topLevel(n) && !drawn.has(n.id) && (oldSystems.has(n.id) || fromCode(n)));
  const hasChildren = (node) => design.nodes.some((n) => n.parentId === node.id);

  const redirect = new Map();
  const dropped = [];
  const stale = [];
  for (const node of candidates) {
    const match = oldSystems.has(node.id) ? { node: design.nodes.find((n) => n.id === system.id) } : replacementFor(node, fresh);
    // No clear replacement (tied, or no new part shares its files) and parts inside: it stays,
    // so drilled-into work is never lost.
    if (!match.node && hasChildren(node)) continue;
    const replacement = match.node;
    if (replacement) redirect.set(node.id, replacement.id);
    stale.push(node);
    dropped.push({ id: node.id, name: node.name, replacedBy: replacement?.name || null });
  }
  if (!stale.length) return { design, dropped: [] };
  const staleIds = new Set(stale.map((n) => n.id));
  // Everything inside a stale part with no replacement goes with it.
  const gone = new Set(staleIds);
  for (let grew = true; grew;) {
    grew = false;
    for (const n of design.nodes) {
      if (gone.has(n.id) || !n.parentId || !gone.has(n.parentId) || redirect.has(n.parentId)) continue;
      gone.add(n.id);
      grew = true;
    }
  }
  const nodes = design.nodes.filter((n) => !gone.has(n.id)).map((n) => (redirect.has(n.parentId) ? { ...n, parentId: redirect.get(n.parentId) } : n));
  const kept = new Set(nodes.map((n) => n.id));
  const key = (fromId, toId, kind) => `${fromId}>${toId}:${kind}`;
  const untouched = (design.connections || []).filter((c) => kept.has(c.fromId) && kept.has(c.toId));
  const seen = new Set(untouched.map((c) => key(c.fromId, c.toId, c.kind)));
  const connections = [];
  for (const c of design.connections || []) {
    if (untouched.includes(c)) { connections.push(c); continue; }
    const fromId = redirect.get(c.fromId) || c.fromId;
    const toId = redirect.get(c.toId) || c.toId;
    // A redirected arrow is dropped where it would loop or repeat an arrow already there.
    if (!kept.has(fromId) || !kept.has(toId) || fromId === toId || seen.has(key(fromId, toId, c.kind))) continue;
    seen.add(key(fromId, toId, c.kind));
    connections.push({ ...c, fromId, toId });
  }
  return { design: { ...design, nodes, connections }, dropped };
}
