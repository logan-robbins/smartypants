/** Catch-up ownership and retirement. Only evidence-backed, unmodified generated
 * records may disappear after a complete scan. Missing model output is not proof. */
import { createHash } from "node:crypto";
import { stableJSON } from "./replay.js";
import { atomKey } from "./intent.js";

const array = (value) => Array.isArray(value) ? value : [];
const hash = (value) => createHash("sha256").update(value).digest("hex");
export function architectureFingerprint(value) {
  if (!value) return null;
  const { x, y, flags, ...semantic } = value;
  return hash(stableJSON(semantic));
}

export function intentFingerprint(atom) {
  return atom?.src === "code" ? hash(stableJSON([atom.k, atom.s, atom.v, atom.src])) : null;
}

// IDs include source line numbers. A moved but equivalent relationship is
// retained. A missing relation in a complete index AND changed/removed source
// spans is evidence of a vanished implementation footprint.
export function relationshipSignatures(semantic) {
  const symbols = new Map(array(semantic?.symbols).map((s) => [s.id, s]));
  const endpoint = (id) => {
    const s = symbols.get(id);
    return s ? [s.file, s.kind, s.name] : id;
  };
  const out = new Map();
  for (const edge of array(semantic?.edges)) if (symbols.get(edge.source)?.reachable === true) out.set(edge.id, stableJSON(["edge", edge.kind, endpoint(edge.source), endpoint(edge.target)]));
  for (const fact of array(semantic?.facts)) out.set(fact.id, stableJSON(["fact", fact.kind, endpoint(fact.subject || fact.source?.symbol || fact.unit), fact.value]));
  for (const entry of array(semantic?.entries)) out.set(entry.id, stableJSON(["entry", entry.kind, endpoint(entry.target), entry.source?.file]));
  return out;
}

function lostReachability(semantic, row, ref) {
  const old = array(row.evidenceSymbols).find((symbol) => symbol.id === ref.symbol);
  if (!old) return false;
  const current = array(semantic.symbols).filter((symbol) => symbol.file === old.file && symbol.kind === old.kind && symbol.name === old.name);
  // Current static analysis must still recognize the same symbol, but no live
  // entry path reaches it. This is stronger than a vanished lexical match.
  return current.length === 1 && current[0].reachable === false;
}

function spanStillExists(snapshot, ref) {
  const source = snapshot.files.get(ref.file);
  if (typeof source !== "string" || !ref.spanHash) return false;
  const lines = source.split("\n");
  const count = ref.endLine - ref.startLine + 1;
  if (count <= 0 || count > lines.length) return false;
  // A line-number shift is not deletion. Avoid a quadratic scan of very large
  // source spans: uncertain cases are kept unless their entire file disappeared.
  if (count * lines.length > 1_000_000) return true;
  for (let start = 0; start + count <= lines.length; start++) if (hash(lines.slice(start, start + count).join("\n")) === ref.spanHash) return true;
  return false;
}

export function reconcileCatchup(snapshot, semantic, { before, after, historical = [], touchedNodes = [], touchedFlows = [], touchedIntent = [], intentBefore = null, intentAfter = null, complete = false }) {
  const current = new Set(relationshipSignatures(semantic).values());
  const currentIds = relationshipSignatures(semantic);
  const staleNodes = new Set();
  const staleFlows = new Set();
  const staleIntent = new Set();
  const beforeNodes = new Map(array(before.nodes).map((node) => [node.id, node]));
  const beforeFlows = new Map(array(before.connections).map((flow) => [flow.id, flow]));
  const previousIntent = new Map(array(intentBefore?.atoms).map((atom) => [atomKey(atom), atom]));
  const nextIntent = new Map(array(intentAfter?.atoms).map((atom) => [atomKey(atom), atom]));
  if (complete) for (const row of historical) {
    const isIntent = row.type === "intent";
    const node = row.type === "node";
    const previous = isIntent ? previousIntent.get(row.id) : (node ? beforeNodes : beforeFlows).get(row.id);
    const fingerprint = isIntent ? intentFingerprint(previous) : architectureFingerprint(previous);
    const touched = isIntent ? touchedIntent : node ? touchedNodes : touchedFlows;
    if (!fingerprint || fingerprint !== row.fingerprint || touched.includes(row.id)) continue;
    if (isIntent && intentFingerprint(nextIntent.get(row.id)) !== fingerprint) continue;
    if (!row.evidenceIds?.length || !row.signatures?.length || !row.evidence?.length) continue;
    if (row.evidenceIds.some((id) => currentIds.has(id)) || row.signatures.some((sig) => current.has(sig)) || row.evidence.some((ref) => spanStillExists(snapshot, ref) && !lostReachability(semantic, row, ref))) continue;
    (isIntent ? staleIntent : node ? staleNodes : staleFlows).add(row.id);
  }
  // Retain generated endpoints still referenced by any retained flow, including
  // user-authored flows. A stale container never deletes someone else's child.
  for (const flow of array(after.connections)) if (!staleFlows.has(flow.id)) {
    staleNodes.delete(flow.fromId);
    staleNodes.delete(flow.toId);
  }
  const replacementSystem = array(after.nodes).find((node) => node.kind === "system" && !staleNodes.has(node.id));
  let grew = true;
  while (grew) {
    grew = false;
    for (const child of array(after.nodes)) {
      if (staleNodes.has(child.id) || !staleNodes.has(child.parentId)) continue;
      const parent = beforeNodes.get(child.parentId);
      if (parent?.kind === "system" && child.kind === "component" && replacementSystem) continue;
      staleNodes.delete(child.parentId);
      grew = true;
    }
  }
  const nodes = array(after.nodes).filter((node) => !staleNodes.has(node.id)).map((node) => staleNodes.has(node.parentId) ? { ...node, parentId: replacementSystem.id } : node);
  const connections = array(after.connections).filter((flow) => !staleFlows.has(flow.id));
  const intent = intentAfter ? { ...intentAfter, atoms: array(intentAfter.atoms).filter((atom) => !staleIntent.has(atomKey(atom))) } : null;
  return { design: { ...after, nodes, connections }, intent, removedNodeIds: [...staleNodes].sort(), removedFlowIds: [...staleFlows].sort(), removedIntentKeys: [...staleIntent].sort() };
}
