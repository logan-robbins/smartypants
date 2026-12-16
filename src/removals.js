/**
 * Boxes the reader removed from the diagram, remembered per project in
 * .smartypants/removals.json, so the diagram stays as simple as they made it.
 *
 *   remove.js ─> recordRemoval({id, name, kind, parentId, ownerId, ownerName, reason, before, after})
 *   catch-up / go deeper ─> withoutRemoved(result, removals) ─> applyDesign   (never re-adds a removed box)
 *   undo ─> restoreRemoval(design, removals, id) ─> the design as it was before that removal
 *
 * A removal is a focus decision: the code is still there, its job was folded into
 * `ownerId`. `before` holds every node and connection the removal changed, as they
 * were, and `before.steps` every flow step label (saving closes the removed box's gap);
 * `after` names the connections it added or rewrote, so undo can take them back.
 */
import fs from "node:fs";
import path from "node:path";
import { DESIGN_DIR } from "./model.js";
import { slug } from "./taxonomy.js";

export const REMOVALS_FILE = "removals.json";

export function removalsPath(root) {
  return path.join(root, DESIGN_DIR, REMOVALS_FILE);
}

function write(root, state) {
  fs.mkdirSync(path.join(root, DESIGN_DIR), { recursive: true });
  const file = removalsPath(root);
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(`${file}.tmp`, file);
}

/** {removed: [record...], status: {state, id, message, error, at} | null}; empty when none. */
export function loadRemovals(root) {
  try {
    const parsed = JSON.parse(fs.readFileSync(removalsPath(root), "utf8"));
    return { removed: Array.isArray(parsed?.removed) ? parsed.removed : [], status: parsed?.status || null };
  } catch (error) {
    if (error.code === "ENOENT") return { removed: [], status: null };
    throw error;
  }
}

/** The progress the canvas shows for the latest removal or undo. */
export function saveRemovalStatus(root, status) {
  const state = loadRemovals(root);
  write(root, { ...state, status: { ...status, at: new Date().toISOString() } });
}

export function recordRemoval(root, record) {
  const state = loadRemovals(root);
  write(root, { ...state, removed: [...state.removed.filter((r) => r.id !== record.id), { ...record, at: new Date().toISOString() }] });
}

/** Forget a removal (after undo), so catch-up and go deeper may draw that box again. */
export function forgetRemoval(root, id) {
  const state = loadRemovals(root);
  write(root, { ...state, removed: state.removed.filter((r) => r.id !== id) });
}

const sameBox = (node, record) => node.id === record.id || (node.kind === record.kind && slug(node.name) === slug(record.name));

/**
 * A catch-up or go-deeper result with every removed box left out: a node that is
 * a removed one (same id, or same kind and name), or sits inside one, is dropped;
 * an arrow to a removed box goes to the box its job was folded into instead.
 */
export function withoutRemoved(result, removed) {
  if (!removed?.length || !Array.isArray(result?.nodes)) return result;
  const dropped = new Map();
  for (const node of result.nodes) {
    const record = removed.find((r) => sameBox(node, r));
    if (record) dropped.set(node.id, record.ownerId || null);
  }
  for (let grew = true; grew;) {
    grew = false;
    for (const node of result.nodes) {
      if (dropped.has(node.id) || !node.parentId) continue;
      const inside = dropped.has(node.parentId) || removed.some((r) => r.id === node.parentId);
      if (inside) { dropped.set(node.id, dropped.get(node.parentId) ?? removed.find((r) => r.id === node.parentId)?.ownerId ?? null); grew = true; }
    }
  }
  const owners = new Map([...removed.map((r) => [r.id, r.ownerId || null]), ...dropped]);
  const end = (id) => (owners.has(id) ? owners.get(id) : id);
  const seen = new Set();
  const connections = (result.connections || []).flatMap((c) => {
    const fromId = end(c.fromId);
    const toId = end(c.toId);
    if (!fromId || !toId || fromId === toId) return [];
    const key = `${fromId}>${toId}>${c.kind}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ ...c, fromId, toId, ...(fromId !== c.fromId || toId !== c.toId ? { id: "" } : {}) }];
  });
  return { ...result, nodes: result.nodes.filter((n) => !dropped.has(n.id)), connections };
}

/**
 * The design with one removal taken back: every node and connection it changed is
 * put back as it was, and the connections it added are taken out.
 */
export function restoreRemoval(design, record) {
  const beforeNodes = new Map(record.before.nodes.map((n) => [n.id, n]));
  const beforeConnections = new Map(record.before.connections.map((c) => [c.id, c]));
  const added = new Set(record.after.connectionIds);
  const steps = record.before.steps || {};
  const nodes = design.nodes.map((n) => beforeNodes.get(n.id) || n);
  for (const n of record.before.nodes) if (!design.nodes.some((m) => m.id === n.id)) nodes.push(n);
  // The flow numbering as it was before the removal closed its gap.
  for (const [i, n] of nodes.entries()) if (steps[n.id] && n.step !== steps[n.id]) nodes[i] = { ...n, step: steps[n.id] };
  const connections = design.connections.filter((c) => !added.has(c.id) && !beforeConnections.has(c.id));
  connections.push(...record.before.connections);
  return { ...design, nodes, connections, updatedAt: new Date().toISOString() };
}
