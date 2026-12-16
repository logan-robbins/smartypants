/**
 * An explainer level as the canvas's design result (the shape applyDesign takes).
 *
 *   top level  ─> the system and its components, parentId = the system
 *   parts      ─> children of the opened node (system ─> components, component ─> modules)
 *   detail     ─> deep-dive facts appended to the opened module's notes
 *
 * A node's code links are kept in its notes as "file:start-end" (the panel's
 * "Deep dive" list); a fact carries its links in a trailing "(file:start-end)".
 * noteLinks reads them back, so the next open starts from the code this node was drawn from.
 * A part's step (1..N along the level's flow) becomes its label: the system is #0, its
 * components #N, the parts inside #N are #N.M (steps.js keeps them contiguous on save).
 */
import { readableName } from "./model.js";
import { childStep } from "./steps.js";
import { slug } from "./taxonomy.js";

/** Links per fact kept in its trailing citation; clipNote keeps a citation of up to 120 characters. */
const FACT_LINKS = 2;

export function linkNote({ file, startLine, endLine }) {
  return `${file}:${startLine}-${endLine}`;
}

const LINK = /(?:^|[\s(,])([^\s(),]+):(\d+)-(\d+)(?=$|[\s),])/g;

/** Every "file:start-end" in a node's notes, in order, once each. */
export function noteLinks(notes) {
  const links = [];
  const seen = new Set();
  for (const note of Array.isArray(notes) ? notes : []) {
    for (const [, file, start, end] of String(note).matchAll(LINK)) {
      const link = { file, startLine: Number(start), endLine: Number(end) };
      const key = linkNote(link);
      if (link.startLine < 1 || link.endLine < link.startLine || seen.has(key)) continue;
      seen.add(key);
      links.push(link);
    }
  }
  return links;
}

function identity(kind, parentId, name) {
  return `${kind}:${parentId || ""}:${slug(readableName(name))}`;
}

/**
 * Give each new node the id of the node already drawn for it (same kind, parent
 * and name), or a fresh id no other node has, and point parents and connections at those ids.
 */
function bindIds(design, nodes, connections) {
  const existing = design?.nodes || [];
  const byIdentity = new Map(existing.map((n) => [identity(n.kind, n.parentId, n.name), n.id]));
  const used = new Set(existing.map((n) => n.id));
  const renamed = new Map();
  const bound = nodes.map((node) => {
    const parentId = renamed.get(node.parentId) || node.parentId;
    let id = byIdentity.get(identity(node.kind, parentId, node.name));
    if (!id) {
      id = node.id;
      for (let n = 2; used.has(id); n++) id = `${node.id}-${n}`;
    }
    used.add(id);
    renamed.set(node.id, id);
    return { ...node, id, parentId };
  });
  const end = (id) => renamed.get(id) || id;
  return {
    nodes: bound,
    connections: connections.map((c) => ({ id: "", fromId: end(c.from), toId: end(c.to), kind: c.kind, label: c.label })),
  };
}

function result({ nodes, connections }) {
  return { isDesign: true, nodes, connections, removeNodeIds: [], removeConnectionIds: [], intent: [] };
}

function partNode(part, kind, parentId, parentStep) {
  return {
    id: part.id, step: childStep(parentStep, part.step), name: part.name, blurb: part.blurb, tier: part.tier, zone: part.zone, kind, grain: kind, parentId,
    shape: part.shape, what: part.what, why: part.why, notes: part.links.map(linkNote),
  };
}

/** The top level: the system and its components. */
export function topResult(design, level) {
  const { system } = level;
  const systemId = slug(system.name);
  const nodes = [
    { id: systemId, step: "#0", name: system.name, blurb: system.blurb, tier: "", zone: system.zone, kind: "system", grain: "system", parentId: "", shape: "service", what: system.what, why: system.why, notes: system.links.map(linkNote) },
    ...level.components.map((part) => partNode(part, "component", systemId, null)),
  ];
  return result(bindIds(design, nodes, level.connections));
}

/** The parts inside `node`: components of a system, modules of a component. */
export function partsResult(design, node, level) {
  const kind = node.kind === "system" ? "component" : "module";
  const prefixed = new Map(level.parts.map((part) => [part.id, `${node.id}-${part.id}`]));
  // The system's parts are the top level (#N); anything else's parts nest under its label.
  const parentStep = node.parentId ? node.step || null : null;
  const nodes = level.parts.map((part) => partNode({ ...part, id: prefixed.get(part.id) }, kind, node.id, parentStep));
  const connections = level.connections.map((c) => ({ ...c, from: prefixed.get(c.from) || c.from, to: prefixed.get(c.to) || c.to }));
  return result(bindIds(design, nodes, connections));
}

/** Deep-dive facts for a module, each with its code links. */
export function detailResult(node, level) {
  const notes = level.facts.map((fact) => `${fact.text} (${fact.links.slice(0, FACT_LINKS).map(linkNote).join(", ")})`);
  return result({
    nodes: [{ id: node.id, name: node.name, blurb: node.blurb || "", tier: node.tier || "", zone: node.zone || "", kind: node.kind, grain: node.kind, parentId: node.parentId || "", shape: node.shape || "service", what: node.what, why: node.why, notes }],
    connections: [],
  });
}
