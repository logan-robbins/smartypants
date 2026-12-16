/**
 * The code an explanation is written from, and the only places its links may point.
 *
 *   top level   entry-point files (console scripts, bins, __main__) + infrastructure
 *   any node    the spans the parent linked to and the definitions their prose names
 *               (a tool named in instructions -> its handler -> the method it delegates to),
 *               then one hop along the calls,
 *               references and imports out of them (the semantic index's edges)
 *
 * Each block has a ref (R1, R2, ...) the model cites; resolveLinks turns those
 * citations into file:line links and rejects any that leave a block.
 */
import { createHash } from "node:crypto";
import { fileEdges, packageMap, renderFileEdges, renderPackageMap } from "./explain-packages.js";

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
    /** listed: a location-only block the package map names by ref instead of a block of its own. */
    add({ file, startLine, endLine, symbol = null, label, text, listed = false }) {
      const key = `${file}:${startLine}:${endLine}`;
      if (seen.has(key)) return;
      seen.add(key);
      linesOf(snapshot, file);
      const fits = text != null && used + text.length <= EVIDENCE_CHARS;
      if (fits) used += text.length;
      blocks.push({ ref: `R${blocks.length + 1}`, file, startLine, endLine, ...(symbol ? { symbol } : {}), label, text: fits ? text : null, ...(listed ? { listed: true } : {}) });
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

const wholeFile = (snapshot, file) => ({ file, startLine: 1, endLine: linesOf(snapshot, file).length });

/** The ref of the block spanning a whole file, or null. */
function wholeRef(snapshot, blocks) {
  return (file) => blocks.find((b) => b.file === file && b.startLine === 1 && b.endLine === linesOf(snapshot, file).length)?.ref || null;
}

/**
 * The up-front evidence: entry points and infrastructure as code, and the package
 * map (names, sizes, edges) of everything behind them, whose files are citable
 * by ref but never shown.
 */
export function topEvidence(snapshot, semantic, scope) {
  const c = collector(snapshot);
  const entries = entryFiles(snapshot, semantic);
  for (const file of entries) addSpan(c, snapshot, semantic, wholeFile(snapshot, file), `entry point ${file}`);
  for (const file of scope.infra.filter((f) => snapshot.files.has(f))) addSpan(c, snapshot, semantic, wholeFile(snapshot, file), `infrastructure ${file}`);
  if (!c.blocks.length) throw new Error("no entry points or infrastructure found in the explainer's scope (check include in smartypants.config.json)");
  const packages = packageMap(snapshot, semantic, scope, entries);
  for (const pkg of packages) {
    for (const file of pkg.files) c.add({ ...wholeFile(snapshot, file), label: `${pkg.name.endsWith("/") ? `package ${pkg.name}` : "module"} file ${file}`, text: null, listed: true });
  }
  return { blocks: c.blocks, map: renderPackageMap(packages, wholeRef(snapshot, c.blocks)) };
}

const SOURCE_FILE = /\.(py|pyi|js|jsx|mjs|cjs|ts|tsx|mts|cts|go|rs|java|kt|kts|cs|rb|php|swift|scala)$/;
const STRING_OR_COMMENT = /"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`|#[^\n]*|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
const CODE_LIKE = /_|[a-z][A-Z]/;
const MAX_NAMED = 3;

/** The prose of a span: its strings and comments in a source file, all of it elsewhere. */
function proseOf(file, text) {
  return SOURCE_FILE.test(file) ? (text.match(STRING_OR_COMMENT) || []).join("\n") : text;
}

const isDefinition = (s) => (s.kind === "function" || s.kind === "class") && !s.name.startsWith("<");

/** A registration decorator is a call on an object: `@mcp.tool()`, `@app.get("/x")`, `@cli.command()`; never `@property` or `@contextmanager`. */
const REGISTRATION = /^\s*@[A-Za-z_][\w]*(?:\.[A-Za-z_]\w*)+\s*\(/;

/**
 * The code behind a node's links that the index has no edge to. Words in linked prose, in order of mention:
 *   a code-like name (snake_case, camelCase)  -> the module-level function or class of that name
 *   any word                                  -> its registered handler: a module-level function
 *                                                under a registration decorator, named `word` or `prefix_word`
 *   a registered handler, named or linked     -> the `.word(...)` method it delegates to
 * A word naming more than MAX_NAMED definitions names nothing.
 */
function namedOrDelegated(snapshot, semantic, links, symbols) {
  const all = (semantic?.symbols || []).filter((s) => isDefinition(s) && snapshot.files.has(s.file));
  const isLinked = (s) => links.some((link) => overlaps(s, link));
  const defs = all.filter((s) => !isLinked(s));
  const topLevel = defs.filter((s) => symbols.get(s.parent)?.kind === "module");
  const isHandler = (s) => s.kind === "function" && symbols.get(s.parent)?.kind === "module" && REGISTRATION.test(linesOf(snapshot, s.file)[s.startLine - 1] || "");
  const handlers = topLevel.filter(isHandler);
  const methods = defs.filter((s) => s.kind === "function" && symbols.get(s.parent)?.kind === "class");
  const found = [];
  const take = (s, why) => { if (!found.some((f) => f.symbol.id === s.id)) found.push({ symbol: s, why }); };
  const delegate = (handler, word) => {
    const body = linesOf(snapshot, handler.file).slice(handler.startLine - 1, handler.endLine).join("\n");
    if (!new RegExp(`\\.${word}\\s*\\(`).test(body)) return;
    const delegates = methods.filter((s) => s.name === word);
    if (delegates.length && delegates.length <= MAX_NAMED) for (const s of delegates) take(s, `the .${word}() that handler ${handler.name} delegates to`);
  };
  for (const handler of all.filter((s) => isLinked(s) && isHandler(s))) delegate(handler, handler.name.replace(/^[a-z0-9]+_(?=\w)/i, ""));
  const words = [];
  for (const link of links) {
    const text = linesOf(snapshot, link.file).slice(link.startLine - 1, link.endLine).join("\n");
    for (const word of proseOf(link.file, text).match(/[A-Za-z_][A-Za-z0-9_]{2,}/g) || []) if (!words.some((w) => w.toLowerCase() === word.toLowerCase())) words.push(word);
  }
  for (const word of words) {
    const lower = word.toLowerCase();
    const exact = CODE_LIKE.test(word) ? topLevel.filter((s) => s.name === word) : [];
    if (exact.length && exact.length <= MAX_NAMED) for (const s of exact) take(s, `named "${word}" in linked text`);
    const forWord = new RegExp(`^(?:[a-z0-9]+_)?${lower}$`);
    const handled = handlers.filter((s) => forWord.test(s.name.toLowerCase()));
    if (!handled.length || handled.length > MAX_NAMED) continue;
    for (const handler of handled) {
      take(handler, `registered handler for "${lower}" named in linked text`);
      delegate(handler, lower);
    }
  }
  return found;
}

const PACKAGE_HEAD_CHARS = 2000;
const PACKAGE_NAMES = 10;

const isWhole = (snapshot, link) => link.startLine === 1 && link.endLine === linesOf(snapshot, link.file).length;

/** The directory packages a node links to by whole file: a component drawn from the package map. */
function openedPackages(snapshot, packages, links) {
  return packages.filter((pkg) => pkg.name.endsWith("/") && links.some((link) => pkg.files.includes(link.file) && isWhole(snapshot, link)));
}

/**
 * Every file of an opened package, before anything outside it: its opening lines
 * and the names it defines, so the modules along each path can be told apart;
 * the whole file is read when its module is opened.
 */
function addPackage(c, snapshot, semantic, symbols, pkg) {
  for (const file of pkg.files) {
    const lines = linesOf(snapshot, file);
    const defined = (semantic?.symbols || []).filter((s) => s.file === file && (s.kind === "function" || s.kind === "class") && !s.name.startsWith("<") && symbols.get(s.parent)?.kind === "module").map((s) => s.name);
    const names = defined.length ? `; defines ${defined.slice(0, PACKAGE_NAMES).join(", ")}${defined.length > PACKAGE_NAMES ? ` and ${defined.length - PACKAGE_NAMES} more` : ""}` : "";
    c.add({ ...wholeFile(snapshot, file), label: `package ${pkg.name} file ${file} (its opening lines${names})`, text: head(lines, 1, lines.length, PACKAGE_HEAD_CHARS) });
  }
}

/**
 * Evidence for opening a node: the spans it links to, the definitions their prose
 * names (so a step described by instructions still reaches the code behind them),
 * then what all of those call, reference and import.
 * With `packages` (a component's open), a whole-file link into a directory package
 * opens that package: every file of it first, then the edges between its files,
 * then what the package calls, references and imports outside itself.
 */
export function nodeEvidence(snapshot, semantic, links, { packages = null } = {}) {
  if (!Array.isArray(links) || !links.length) throw new Error("a node needs at least one source link to open");
  const c = collector(snapshot);
  const symbols = new Map((semantic?.symbols || []).map((s) => [s.id, s]));
  const opened = packages ? openedPackages(snapshot, packages, links) : [];
  const inOpened = (link) => opened.some((pkg) => pkg.files.includes(link.file) && isWhole(snapshot, link));
  for (const pkg of opened) addPackage(c, snapshot, semantic, symbols, pkg);
  const spans = links.filter((link) => !inOpened(link));
  for (const link of spans) {
    addSpan(c, snapshot, semantic, link, link.symbol ? `linked ${link.symbol}` : `linked ${link.file}`, link.symbol || null);
  }
  const named = namedOrDelegated(snapshot, semantic, spans, symbols);
  for (const { symbol, why } of named) {
    const lines = linesOf(snapshot, symbol.file);
    const text = numbered(lines, symbol.startLine, symbol.endLine);
    const owner = symbols.get(symbol.parent);
    const name = owner?.kind === "class" ? `${owner.name}.${symbol.name}` : symbol.name;
    c.add({ file: symbol.file, startLine: symbol.startLine, endLine: symbol.endLine, symbol: symbol.name, label: `${symbol.kind} ${name} (${why})`, text: text.length <= FILE_CHARS ? text : head(lines, symbol.startLine, symbol.endLine) });
  }
  const seeds = [...links, ...opened.flatMap((pkg) => pkg.files.map((file) => wholeFile(snapshot, file))), ...named.map(({ symbol }) => symbol)];
  const read = (semantic?.symbols || []).filter((s) => seeds.some((seed) => overlaps(s, seed))).map((s) => s.id);
  const readSet = new Set(read);
  const counts = new Map();
  for (const edge of semantic?.edges || []) {
    if (!FOLLOW.has(edge.kind) || !readSet.has(edge.source) || readSet.has(edge.target)) continue;
    const target = symbols.get(edge.target);
    if (!target || !snapshot.files.has(target.file) || seeds.some((seed) => within(target, seed))) continue;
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
  return opened.length ? { blocks: c.blocks, map: opened.map((pkg) => renderFileEdges(pkg, fileEdges(semantic, pkg.files))).join("\n\n") } : { blocks: c.blocks };
}

/**
 * The evidence as prompt text: each block with its ref and location (blocks past
 * the budget by location only), then the map, which names the listed blocks by ref.
 */
export function renderEvidence(evidence) {
  const blocks = evidence.blocks.filter((b) => !b.listed).map((b) => `[${b.ref}] ${b.file}:${b.startLine}-${b.endLine} ${b.label}\n${b.text == null ? "(not shown: cite by ref; it is read when this part is opened)" : b.text}`);
  return [...blocks, ...(evidence.map ? [evidence.map] : [])].join("\n\n");
}

/** Content hash of what a call reads: the same evidence gives the same key. */
export function evidenceHash(evidence) {
  return createHash("sha256").update(JSON.stringify([evidence.blocks.map((b) => [b.file, b.startLine, b.endLine, b.label, b.text]), evidence.map || null])).digest("hex");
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
