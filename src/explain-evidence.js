/**
 * The code an explanation is written from, and the only places its links may point.
 *
 *   top level   entry-point files (console scripts, bins, __main__) + infrastructure
 *   any node    the spans the parent linked to, then one hop along the calls,
 *               references and imports out of them (the semantic index's edges)
 *
 * Each block has a ref (R1, R2, ...) the model cites; resolveLinks turns those
 * citations into file:line links and rejects any that leave a block.
 */
import { createHash } from "node:crypto";

/** A whole file is shown when it fits; past this it is shown as its head and an outline. */
export const FILE_CHARS = 60000;
/** Text budget for one model call's evidence; later blocks are listed by location only. */
export const EVIDENCE_CHARS = 240000;
const HEAD_CHARS = 4000;
const TARGET_CHARS = 8000;
const FOLLOW = new Set(["call", "reference", "callback-or-argument", "import"]);
const OUTLINE_KINDS = new Set(["function", "class"]);

function linesOf(snapshot, file) {
  const text = snapshot.files.get(file);
  if (typeof text !== "string") throw new Error(`not in the explainer's snapshot: ${file}`);
  return text.split("\n");
}

function numbered(lines, startLine, endLine) {
  return lines.slice(startLine - 1, endLine).map((line, i) => `${startLine + i}: ${line}`).join("\n");
}

function head(lines, startLine, endLine, chars = HEAD_CHARS) {
  const out = [];
  let used = 0;
  for (let line = startLine; line <= endLine; line++) {
    const row = `${line}: ${lines[line - 1]}`;
    if (used + row.length > chars) break;
    out.push(row);
    used += row.length + 1;
  }
  return out.join("\n");
}

const within = (s, span) => s.file === span.file && s.startLine >= span.startLine && s.endLine <= span.endLine;
const overlaps = (s, span) => s.file === span.file && s.startLine <= span.endLine && s.endLine >= span.startLine;

/** Collects blocks under one text budget; a block past the budget keeps its location and loses its text. */
function collector(snapshot) {
  const blocks = [];
  const seen = new Set();
  let used = 0;
  return {
    blocks,
    add({ file, startLine, endLine, symbol = null, label, text }) {
      const key = `${file}:${startLine}:${endLine}`;
      if (seen.has(key)) return;
      seen.add(key);
      linesOf(snapshot, file);
      const fits = text != null && used + text.length <= EVIDENCE_CHARS;
      if (fits) used += text.length;
      blocks.push({ ref: `R${blocks.length + 1}`, file, startLine, endLine, ...(symbol ? { symbol } : {}), label, text: fits ? text : null });
    },
  };
}

/** Function and class symbols directly inside a span: the outline of a block too large to show. */
function outline(semantic, span) {
  const symbols = (semantic?.symbols || []).filter((s) => OUTLINE_KINDS.has(s.kind) && within(s, span) && !(s.startLine === span.startLine && s.endLine === span.endLine));
  const ids = new Set(symbols.map((s) => s.id));
  return symbols.filter((s) => !s.parent || !ids.has(s.parent)).sort((a, b) => a.startLine - b.startLine);
}

function addSpan(c, snapshot, semantic, span, label, symbol = null) {
  const lines = linesOf(snapshot, span.file);
  const body = numbered(lines, span.startLine, span.endLine);
  if (body.length <= FILE_CHARS) {
    c.add({ ...span, symbol, label, text: body });
    return;
  }
  c.add({ ...span, symbol, label: `${label} (too long to show whole: its first lines, then its parts by location)`, text: head(lines, span.startLine, span.endLine) });
  for (const part of outline(semantic, span)) {
    const text = numbered(lines, part.startLine, part.endLine);
    c.add({ file: part.file, startLine: part.startLine, endLine: part.endLine, symbol: part.name, label: `${part.kind} ${part.name}`, text: text.length <= TARGET_CHARS ? text : null });
  }
}

/** Files the project runs from: targets of console scripts, bins and package entries, and __main__ modules. */
export function entryFiles(snapshot, semantic) {
  const symbols = new Map((semantic?.symbols || []).map((s) => [s.id, s]));
  const files = new Set();
  for (const entry of semantic?.entries || []) {
    const file = symbols.get(entry.target)?.file;
    if (file && snapshot.files.has(file)) files.add(file);
  }
  for (const file of snapshot.files.keys()) if (/(^|\/)__main__\.py$/.test(file)) files.add(file);
  return [...files].sort();
}

/** The up-front evidence: entry points and infrastructure, never a module behind them. */
export function topEvidence(snapshot, semantic, scope) {
  const c = collector(snapshot);
  for (const file of entryFiles(snapshot, semantic)) {
    addSpan(c, snapshot, semantic, { file, startLine: 1, endLine: linesOf(snapshot, file).length }, `entry point ${file}`);
  }
  for (const file of scope.infra.filter((f) => snapshot.files.has(f))) {
    addSpan(c, snapshot, semantic, { file, startLine: 1, endLine: linesOf(snapshot, file).length }, `infrastructure ${file}`);
  }
  if (!c.blocks.length) throw new Error("no entry points or infrastructure found in the explainer's scope (check include in smartypants.config.json)");
  return { blocks: c.blocks };
}

/** Evidence for opening a node: the spans it links to, then what they call, reference and import. */
export function nodeEvidence(snapshot, semantic, links) {
  if (!Array.isArray(links) || !links.length) throw new Error("a node needs at least one source link to open");
  const c = collector(snapshot);
  for (const link of links) {
    addSpan(c, snapshot, semantic, link, link.symbol ? `linked ${link.symbol}` : `linked ${link.file}`, link.symbol || null);
  }
  const symbols = new Map((semantic?.symbols || []).map((s) => [s.id, s]));
  const read = (semantic?.symbols || []).filter((s) => links.some((link) => overlaps(s, link))).map((s) => s.id);
  const readSet = new Set(read);
  const counts = new Map();
  for (const edge of semantic?.edges || []) {
    if (!FOLLOW.has(edge.kind) || !readSet.has(edge.source) || readSet.has(edge.target)) continue;
    const target = symbols.get(edge.target);
    if (!target || !snapshot.files.has(target.file) || links.some((link) => within(target, link))) continue;
    const row = counts.get(target.id) || { target, kinds: new Set(), n: 0 };
    row.kinds.add(edge.kind);
    row.n += 1;
    counts.set(target.id, row);
  }
  const followed = [...counts.values()].sort((a, b) => b.n - a.n || a.target.id.localeCompare(b.target.id));
  for (const { target, kinds } of followed) {
    const lines = linesOf(snapshot, target.file);
    const how = [...kinds].sort().join("/");
    if (target.kind === "module") {
      c.add({ file: target.file, startLine: target.startLine, endLine: target.endLine, label: `module ${target.file} (${how} from linked code; its opening lines)`, text: head(lines, target.startLine, target.endLine, 1500) });
      continue;
    }
    const text = numbered(lines, target.startLine, target.endLine);
    const name = target.name.startsWith("<") ? `statement at ${target.file}:${target.startLine}` : `${target.kind} ${target.name}`;
    c.add({ file: target.file, startLine: target.startLine, endLine: target.endLine, symbol: target.name.startsWith("<") ? null : target.name, label: `${name} (${how} from linked code)`, text: text.length <= TARGET_CHARS ? text : head(lines, target.startLine, target.endLine) });
  }
  return { blocks: c.blocks };
}

/** The evidence as prompt text: each block with its ref and location; blocks past the budget by location only. */
export function renderEvidence(evidence) {
  return evidence.blocks.map((b) => `[${b.ref}] ${b.file}:${b.startLine}-${b.endLine} ${b.label}\n${b.text == null ? "(not shown: cite by ref; it is read when this part is opened)" : b.text}`).join("\n\n");
}

/** Content hash of what a call reads: the same evidence gives the same key. */
export function evidenceHash(evidence) {
  return createHash("sha256").update(JSON.stringify(evidence.blocks.map((b) => [b.file, b.startLine, b.endLine, b.label, b.text]))).digest("hex");
}

/**
 * Model citations {ref, startLine, endLine} -> file:line links. A citation must
 * name a block of this evidence and stay inside it; anything else fails the call.
 */
export function resolveLinks(evidence, cited, where = "item") {
  const byRef = new Map(evidence.blocks.map((b) => [b.ref, b]));
  if (!Array.isArray(cited) || !cited.length) throw new Error(`${where} has no source links`);
  const links = [];
  const seen = new Set();
  for (const c of cited) {
    const block = byRef.get(c?.ref);
    if (!block) throw new Error(`${where} cites unknown ref ${JSON.stringify(c?.ref)}`);
    const startLine = Number.isInteger(c.startLine) && c.startLine > 0 ? c.startLine : block.startLine;
    const endLine = Number.isInteger(c.endLine) && c.endLine > 0 ? c.endLine : block.endLine;
    if (startLine > endLine || startLine < block.startLine || endLine > block.endLine) {
      throw new Error(`${where} cites ${c.ref} lines ${startLine}-${endLine}, outside ${block.file}:${block.startLine}-${block.endLine}`);
    }
    const key = `${block.file}:${startLine}:${endLine}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ file: block.file, startLine, endLine, ...(block.symbol ? { symbol: block.symbol } : {}) });
  }
  return links;
}
