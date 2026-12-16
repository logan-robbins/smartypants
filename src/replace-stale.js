/**
 * After a catch-up: the old top-level parts its new answer replaces leave the diagram.
 *
 *   applyDesign(old design, new top level) ─> replaceStale(design, result) ─> saveDesign (renumbers steps)
 *
 * The new answer is the code's top level now. An old component (or system) the answer did
 * not draw again and that was itself drawn from code (it carries code links) is stale:
 *   - it is dropped;
 *   - its replacement is the new part sharing the most of its linked files, when exactly
 *     one shares the most; the parts drilled into under it move there, and its arrows are
 *     redirected there (self-loops and duplicates dropped);
 *   - with no clear replacement its insides and arrows go with it.
 * A box with no code links was built in conversation: it stays, under the new system when
 * its system was replaced. Removed boxes (removals.js) never reach the result, so they stay out.
 */
import { noteLinks } from "./explain-design.js";

function linkedFiles(node) {
  return new Set(noteLinks(node.notes).map((l) => l.file));
}

/** The one fresh node sharing the most linked files with `stale`, or null when none or a tie. */
function replacementFor(stale, fresh) {
  const files = linkedFiles(stale);
  let best = null;
  let tie = false;
  for (const node of fresh) {
    const shared = [...linkedFiles(node)].filter((f) => files.has(f)).length;
    if (!shared) continue;
    if (!best || shared > best.shared) { best = { node, shared }; tie = false; }
    else if (shared === best.shared) tie = true;
  }
  return best && !tie ? best.node : null;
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
  const stale = design.nodes.filter((n) => topLevel(n) && !drawn.has(n.id) && (oldSystems.has(n.id) || fromCode(n)));
  if (!stale.length) return { design, dropped: [] };

  const redirect = new Map();
  const dropped = [];
  for (const node of stale) {
    const replacement = oldSystems.has(node.id) ? design.nodes.find((n) => n.id === system.id) : replacementFor(node, fresh);
    if (replacement) redirect.set(node.id, replacement.id);
    dropped.push({ id: node.id, name: node.name, replacedBy: replacement?.name || null });
  }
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
