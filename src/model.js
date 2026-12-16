import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_FLOOR,
  FLOORS,
  floorRank,
  hasDistinctWhatWhy,
  isStorableNode,
  slug,
} from "./taxonomy.js";
import { isStep, numberSteps } from "./steps.js";

export const DESIGN_DIR = ".smartypants";
export const DESIGN_FILE = "design.json";
export const SHAPES = ["service", "store", "cache", "queue", "client", "gateway", "worker", "external"];
const NOTE_CAP = 12;

function readShape(value) {
  const shape = String(value || "").trim().toLowerCase();
  return SHAPES.includes(shape) ? shape : null;
}

export const NOTE_CHARS = 220;

/** Shorten a note at a word boundary, keeping a trailing "(file)" citation whole. */
export function clipNote(text, limit = NOTE_CHARS) {
  const note = String(text || "").replace(/\s+/g, " ").trim();
  if (note.length <= limit) return note;
  const cite = note.match(/\s*(\([^()]{1,120}\))$/);
  const tail = cite ? ` ${cite[1]}` : "";
  const body = cite ? note.slice(0, cite.index) : note;
  const room = Math.max(20, limit - tail.length - 1);
  const cut = body.slice(0, room);
  const word = cut.lastIndexOf(" ") > room * 0.6 ? cut.slice(0, cut.lastIndexOf(" ")) : cut;
  return `${word.replace(/[\s,;:.]+$/, "")}…${tail}`;
}

function readNotes(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of value) {
    const note = clipNote(raw);
    if (!note || seen.has(note.toLowerCase())) continue;
    seen.add(note.toLowerCase());
    out.push(note);
  }
  return out.slice(-NOTE_CAP);
}

export const TIERS = ["client", "edge", "frontend", "api", "service", "worker", "messaging", "cache", "database", "storage", "external", "platform"];

function readTier(value) {
  const tier = String(value || "").trim().toLowerCase();
  return TIERS.includes(tier) ? tier : null;
}

function readShort(value, words, chars) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.split(" ").slice(0, words).join(" ").slice(0, chars);
}

/**
 * A name a person can read: ids and file-ish names become words.
 * "redirect-svc" -> "Redirect Service", "topkAPI" -> "Topk API".
 */
export function readableName(value) {
  let name = String(value || "").replace(/\s+/g, " ").trim();
  if (!name) return name;
  // Only an id-like token is rewritten; a name with spaces is the user's wording.
  if (/\s/.test(name) || !/[-_]|[a-z][A-Z]/.test(name) || /[.()/]/.test(name)) return name.slice(0, 60);
  // A capitalized word with no separators is a product name (LiteLLM, OpenAI, FastAPI), not an id.
  if (/^[A-Z]/.test(name) && !/[-_]/.test(name)) return name.slice(0, 60);
  name = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[-_]+/g, " ");
  const EXPAND = { svc: "Service", srv: "Service", db: "DB", api: "API", ui: "UI", mq: "Queue", cfg: "Config", mgr: "Manager", k8s: "K8s" };
  return name
    .split(" ")
    .map((word) => EXPAND[word.toLowerCase()] || (word === word.toLowerCase() ? word.charAt(0).toUpperCase() + word.slice(1) : word))
    .join(" ")
    .slice(0, 60);
}

function nodeExtras(source) {
  const tier = readTier(source.tier);
  const zone = readShort(source.zone, 6, 40);
  const blurb = readShort(source.blurb, 10, 70);
  return {
    ...(isStep(source.step) ? { step: source.step } : {}),
    ...(blurb ? { blurb } : {}),
    ...(tier ? { tier } : {}),
    ...(zone ? { zone } : {}),
  };
}

function readLevel(value) {
  return FLOORS.includes(value) ? value : null;
}

export function designPath(root) {
  return path.join(root, DESIGN_DIR, DESIGN_FILE);
}

export function emptyDesign(floor = DEFAULT_FLOOR) {
  return {
    version: 1,
    floor: FLOORS.includes(floor) ? floor : DEFAULT_FLOOR,
    nodes: [],
    connections: [],
    unmappedFlags: [],
  };
}

export function loadDesign(root) {
  const file = designPath(root);
  if (!fs.existsSync(file)) return emptyDesign();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.nodes)) return emptyDesign();
    return {
      version: 1,
      floor: FLOORS.includes(parsed.floor) ? parsed.floor : DEFAULT_FLOOR,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : undefined,
      ...(parsed.seeded === true ? { seeded: true } : {}),
      ...(typeof parsed.seededAt === "string" ? { seededAt: parsed.seededAt } : {}),
      ...(readLevel(parsed.level) ? { level: parsed.level } : {}),
      ...(Array.isArray(parsed.unmappedPositions) ? { unmappedPositions: parsed.unmappedPositions.filter((p) => Number.isFinite(p?.x) && Number.isFinite(p?.y)).map((p) => ({ id: String(p.id), x: p.x, y: p.y })) } : {}),
      nodes: parsed.nodes.map(cloneNode),
      connections: Array.isArray(parsed.connections) ? parsed.connections.map(cloneConnection) : [],
      unmappedFlags: Array.isArray(parsed.unmappedFlags) ? parsed.unmappedFlags.map(cloneFlag) : [],
    };
  } catch {
    return emptyDesign();
  }
}

export function saveDesign(root, design) {
  const file = designPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Every saved design is numbered along its flow (steps.js): a removal or a new level never leaves a gap.
  const body = `${JSON.stringify(orderDesign(numberSteps(design)), null, 2)}\n`;
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, body);
  fs.renameSync(temp, file);
}

function orderDesign(design) {
  const ordered = {
    version: 1,
    floor: design.floor || DEFAULT_FLOOR,
    nodes: (design.nodes || []).map(orderNode),
    connections: (design.connections || []).map(orderConnection),
    unmappedFlags: (design.unmappedFlags || []).map(orderFlag),
  };
  if (design.updatedAt) ordered.updatedAt = design.updatedAt;
  return {
    version: ordered.version,
    floor: ordered.floor,
    ...(ordered.updatedAt ? { updatedAt: ordered.updatedAt } : {}),
    ...(design.seeded === true ? { seeded: true } : {}),
    ...(typeof design.seededAt === "string" ? { seededAt: design.seededAt } : {}),
    ...(readLevel(design.level) ? { level: design.level } : {}),
    ...(Array.isArray(design.unmappedPositions) && design.unmappedPositions.length ? { unmappedPositions: design.unmappedPositions } : {}),
    nodes: ordered.nodes,
    connections: ordered.connections,
    unmappedFlags: ordered.unmappedFlags,
  };
}

export function carryDesignMeta(current, next) {
  if (current?.seeded === true) next.seeded = true;
  if (typeof current?.seededAt === "string") next.seededAt = current.seededAt;
  if (readLevel(current?.level) && !readLevel(next.level)) next.level = current.level;
  if (Array.isArray(current?.unmappedPositions) && !next.unmappedPositions) next.unmappedPositions = current.unmappedPositions;
  return next;
}

export function markSeeded(design, at = new Date().toISOString()) {
  const current = design && Array.isArray(design.nodes) ? design : emptyDesign();
  if (current.seeded === true) return { design: current, changed: false };
  return {
    design: { ...current, seeded: true, seededAt: at },
    changed: true,
  };
}

function positionOf(node) {
  const x = Number(node?.x);
  const y = Number(node?.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function orderNode(node) {
  const position = positionOf(node);
  return {
    id: node.id,
    name: node.name,
    kind: node.kind,
    parentId: node.parentId ?? null,
    what: node.what,
    why: node.why,
    ...(readShape(node.shape) ? { shape: node.shape } : {}),
    ...nodeExtras(node),
    ...(readNotes(node.notes).length ? { notes: readNotes(node.notes) } : {}),
    ...(position || {}),
    flags: (node.flags || []).map(orderFlag),
  };
}

function orderFlag(flag) {
  return {
    intent: flag.intent,
    difference: flag.difference,
    ...(flag.nodeId ? { nodeId: flag.nodeId } : {}),
  };
}

function orderConnection(connection) {
  return {
    id: connection.id,
    fromId: connection.fromId,
    toId: connection.toId,
    kind: connection.kind,
    label: connection.label,
  };
}

function cloneConnection(connection) {
  if (!connection || typeof connection !== "object") return { id: "", fromId: "", toId: "", kind: "data", label: "" };
  return {
    id: String(connection.id || ""),
    fromId: String(connection.fromId || ""),
    toId: String(connection.toId || ""),
    kind: String(connection.kind || "data"),
    label: String(connection.label || ""),
  };
}

function cloneFlag(flag) {
  if (!flag || typeof flag !== "object") return { intent: "", difference: "" };
  return {
    intent: String(flag.intent || ""),
    difference: String(flag.difference || ""),
    ...(flag.nodeId ? { nodeId: String(flag.nodeId) } : {}),
  };
}

function cloneNode(node) {
  const position = positionOf(node);
  return {
    id: String(node.id || ""),
    name: String(node.name || ""),
    kind: String(node.kind || ""),
    parentId: node.parentId ? String(node.parentId) : null,
    what: String(node.what || ""),
    why: String(node.why || ""),
    ...(readShape(node.shape) ? { shape: readShape(node.shape) } : {}),
    ...nodeExtras(node),
    ...(readNotes(node.notes).length ? { notes: readNotes(node.notes) } : {}),
    ...(position || {}),
    flags: Array.isArray(node.flags) ? node.flags.map(cloneFlag) : [],
  };
}

/** Keep a card where the person dragged it. Other cards stay put. */
export function placeNode(design, id, x, y) {
  const current = design && Array.isArray(design.nodes) ? design : emptyDesign();
  if (!Number.isFinite(x) || !Number.isFinite(y)) return { design: current, changed: false };
  if (String(id).startsWith("unmapped-")) {
    const positions = (current.unmappedPositions || []).filter((item) => item.id !== id);
    positions.push({ id: String(id), x, y });
    return { design: { ...current, unmappedPositions: positions }, changed: true };
  }
  const nodes = current.nodes.map(cloneNode);
  const node = nodes.find((item) => item.id === id);
  if (!node) return { design: current, changed: false };
  if (node.x === x && node.y === y) return { design: current, changed: false };
  node.x = x;
  node.y = y;
  return { design: withNodes(current, nodes), changed: true };
}

/** Forget where a card was dragged, so the layout places it again. */
export function releaseNode(design, id) {
  const current = design && Array.isArray(design.nodes) ? design : emptyDesign();
  if (String(id).startsWith("unmapped-")) {
    const kept = (current.unmappedPositions || []).filter((item) => item.id !== id);
    if (kept.length === (current.unmappedPositions || []).length) return { design: current, changed: false };
    return { design: { ...current, unmappedPositions: kept }, changed: true };
  }
  const nodes = current.nodes.map(cloneNode);
  const node = nodes.find((item) => item.id === id);
  if (!node || (node.x === undefined && node.y === undefined)) return { design: current, changed: false };
  delete node.x;
  delete node.y;
  return { design: withNodes(current, nodes), changed: true };
}

function withNodes(current, nodes) {
  return carryDesignMeta(current, {
    version: 1,
    floor: current.floor,
    ...(current.updatedAt ? { updatedAt: current.updatedAt } : {}),
    nodes,
    connections: (current.connections || []).map(cloneConnection),
    unmappedFlags: (current.unmappedFlags || []).map(cloneFlag),
  });
}

function identity(node) {
  return `${node.kind}:${node.parentId || ""}:${slug(node.name)}`;
}

function linksTo(parentId, parents) {
  if (!parentId) return false;
  const want = String(parentId);
  const wantSlug = slug(want);
  return parents.some(
    (parent) => parent.id === want || parent.id === wantSlug || slug(parent.name) === wantSlug,
  );
}

function findMatch(nodes, node) {
  const key = identity(node);
  const byIdentity = nodes.find((item) => identity(item) === key);
  if (byIdentity) return byIdentity;
  if (node.id) return nodes.find((item) => item.id === node.id) || null;
  return null;
}

function mintId(node, nodes) {
  const used = new Set(nodes.map((item) => item.id).filter(Boolean));
  const base = node.id || `${node.parentId ? `${slug(node.parentId)}-` : ""}${slug(node.name)}`;
  let id = base || "node";
  let n = 2;
  while (used.has(id)) {
    id = `${base}-${n}`;
    n += 1;
  }
  return id;
}

function cleanNode(raw) {
  const kind = String(raw.kind || "").trim().toLowerCase();
  return {
    id: typeof raw.id === "string" ? raw.id.trim() : "",
    name: readableName(raw.name),
    kind,
    parentId: kind === "system" || raw.parentId == null || raw.parentId === "" ? null : String(raw.parentId),
    what: String(raw.what).trim(),
    why: String(raw.why).trim(),
    ...(readShape(raw.shape) ? { shape: readShape(raw.shape) } : {}),
    ...nodeExtras(raw),
    ...(readNotes(raw.notes).length ? { notes: readNotes(raw.notes) } : {}),
    flags: [],
  };
}

function snapshot(design) {
  return JSON.stringify({
    floor: design.floor,
    level: design.level || null,
    nodes: (design.nodes || []).map((node) => ({
      id: node.id,
      name: node.name,
      kind: node.kind,
      parentId: node.parentId,
      what: node.what,
      why: node.why,
      shape: node.shape || null,
      step: node.step || null,
      blurb: node.blurb || null,
      tier: node.tier || null,
      zone: node.zone || null,
      notes: node.notes || [],
      flags: (node.flags || []).map((flag) => ({
        intent: flag.intent,
        difference: flag.difference,
        nodeId: flag.nodeId || null,
      })),
    })),
    connections: (design.connections || []).map(cloneConnection),
    unmappedFlags: (design.unmappedFlags || []).map((flag) => ({
      intent: flag.intent,
      difference: flag.difference,
      nodeId: flag.nodeId || null,
    })),
  });
}

/**
 * Merge a builder result into the design.
 * The same result applied twice does not add a second copy of a node.
 * Nodes finer than `floor`, and files, classes, functions, endpoints, and types, are left out.
 * A non-design result leaves the model unchanged.
 */
export function applyDesign(design, result, floor = DEFAULT_FLOOR) {
  const current = design && Array.isArray(design.nodes) ? design : emptyDesign(floor);
  if (!result || result.isDesign !== true || !Array.isArray(result.nodes)) {
    return { design: current, changed: false };
  }
  const activeFloor = FLOORS.includes(floor) ? floor : DEFAULT_FLOOR;
  const existing = current.nodes.map(cloneNode);
  const incoming = [];
  const seen = new Set();
  for (const raw of result.nodes) {
    if (!raw || typeof raw.name !== "string" || !raw.name.trim()) continue;
    if (!hasDistinctWhatWhy(raw) || !isStorableNode(raw, activeFloor)) continue;
    const node = cleanNode(raw);
    const key = identity(node);
    if (seen.has(key)) continue;
    seen.add(key);
    incoming.push(node);
  }

  const systems = incoming.filter((node) => node.kind === "system");
  const knownSystems = [...existing.filter((node) => node.kind === "system"), ...systems];
  // Models often leave users and third parties outside the system boundary with no
  // parent. With one system there is only one place they can belong.
  const distinctSystems = [...new Map(knownSystems.map((node) => [slug(node.name), node])).values()];
  if (distinctSystems.length === 1) {
    const only = distinctSystems[0];
    for (const node of incoming) {
      if (node.kind === "component" && !linksTo(node.parentId, knownSystems)) node.parentId = only.id || slug(only.name);
    }
  }
  const components = incoming.filter(
    (node) => node.kind === "component" && linksTo(node.parentId, knownSystems),
  );
  const knownComponents = [
    ...existing.filter((node) => node.kind === "component" && linksTo(node.parentId, knownSystems)),
    ...components,
  ];
  const modules = incoming.filter(
    (node) => node.kind === "module" && linksTo(node.parentId, knownComponents),
  );
  const kept = [...systems, ...components, ...modules];
  const removeNodes = new Set((Array.isArray(result.removeNodeIds) ? result.removeNodeIds : []).map(String));
  const removeConnections = new Set((Array.isArray(result.removeConnectionIds) ? result.removeConnectionIds : []).map(String));
  const hasConnections = Array.isArray(result.connections) && result.connections.length > 0;
  if (kept.length === 0 && removeNodes.size === 0 && removeConnections.size === 0 && !hasConnections) {
    return { design: current, changed: false };
  }

  let nodes = existing;
  for (const node of kept) {
    const match = findMatch(nodes, node);
    if (match) {
      match.name = node.name;
      match.kind = node.kind;
      match.parentId = node.parentId;
      match.what = node.what;
      match.why = node.why;
      if (node.shape) match.shape = node.shape;
      for (const key of ["step", "blurb", "tier", "zone"]) if (node[key]) match[key] = node[key];
      if (node.notes?.length) match.notes = readNotes([...(match.notes || []), ...node.notes]);
      continue;
    }
    node.id = mintId(node, nodes);
    nodes.push(node);
  }

  if (removeNodes.size) {
    // A removed boundary takes everything inside it.
    let grew = true;
    while (grew) {
      grew = false;
      for (const node of nodes) {
        if (!removeNodes.has(node.id) && node.parentId && removeNodes.has(node.parentId)) {
          removeNodes.add(node.id);
          grew = true;
        }
      }
    }
    nodes = nodes.filter((node) => !removeNodes.has(node.id));
  }

  let connections = (current.connections || []).map(cloneConnection);
  const knownIds = new Set(nodes.map((node) => node.id));
  connections = connections.filter(
    (item) => !removeConnections.has(item.id) && knownIds.has(item.fromId) && knownIds.has(item.toId),
  );
  for (const raw of Array.isArray(result.connections) ? result.connections : []) {
    const connection = cloneConnection(raw);
    if (!connection.fromId || !connection.toId || connection.fromId === connection.toId) continue;
    if (!knownIds.has(connection.fromId) || !knownIds.has(connection.toId)) continue;
    if (!["data", "control", "dependency"].includes(connection.kind)) continue;
    if (!connection.label.trim()) continue;
    connection.id = connection.id || `flow-${slug(`${connection.fromId}-${connection.toId}-${connection.kind}-${connection.label}`)}`;
    const match = connections.find((item) => item.id === connection.id);
    if (match) Object.assign(match, connection);
    else connections.push(connection);
  }

  const next = carryDesignMeta(current, {
    version: 1,
    floor: activeFloor,
    updatedAt: current.updatedAt,
    nodes,
    connections,
    unmappedFlags: (current.unmappedFlags || []).map(cloneFlag),
  });
  if (snapshot(next) === snapshot(current)) return { design: current, changed: false };
  next.updatedAt = new Date().toISOString();
  return { design: next, changed: true };
}

/**
 * What the canvas draws at `floor`. Finer nodes are omitted, and a module
 * whose component was omitted goes with it.
 */
export function canvasModel(design, floor) {
  const source = design && Array.isArray(design.nodes) ? design : emptyDesign();
  const active = FLOORS.includes(floor)
    ? floor
    : FLOORS.includes(source.floor)
      ? source.floor
      : DEFAULT_FLOOR;
  const limit = floorRank(active);
  const ranked = source.nodes.filter((node) => floorRank(node.kind) > 0 && floorRank(node.kind) <= limit);
  const systems = ranked.filter((node) => node.kind === "system");
  const components = ranked.filter((node) => node.kind === "component" && linksTo(node.parentId, systems));
  const modules = ranked.filter((node) => node.kind === "module" && linksTo(node.parentId, components));
  return {
    version: 1,
    floor: active,
    updatedAt: source.updatedAt,
    nodes: [...systems, ...components, ...modules].map(cloneNode),
    connections: (source.connections || []).map(cloneConnection).filter((connection) =>
      systems.concat(components, modules).some((node) => node.id === connection.fromId) &&
      systems.concat(components, modules).some((node) => node.id === connection.toId),
    ),
    unmappedFlags: (source.unmappedFlags || []).map(cloneFlag),
  };
}
