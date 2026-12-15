/** Read-only, source-first symbol and reference graph. No project code is executed. */
import fs from "node:fs";
import path from "node:path";
import Parser from "tree-sitter";
import JS from "tree-sitter-javascript";
import TS from "tree-sitter-typescript";
import Python from "tree-sitter-python";
import Go from "tree-sitter-go";
import Ruby from "tree-sitter-ruby";
import CSharp from "tree-sitter-c-sharp";
import Rust from "tree-sitter-rust";
import C from "tree-sitter-c";
import Java from "tree-sitter-java";

const posix = path.posix;
const grammar = new Map(
  Object.entries({
    js: JS,
    jsx: JS,
    mjs: JS,
    cjs: JS,
    ts: TS.typescript,
    tsx: TS.tsx,
    mts: TS.typescript,
    cts: TS.typescript,
    py: Python,
    go: Go,
    rb: Ruby,
    cs: CSharp,
    rs: Rust,
    c: C,
    h: C,
    java: Java,
  }),
);
const sourceExtension =
  /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|kts|rb|php|cs|fs|scala|ex|exs|swift|dart|svelte|vue|astro|c|cc|cpp|cxx|h|hh|hpp|hxx|m|mm|zig|lua|clj|erl|hs|ml|nim|cr|groovy|pl|r|sql|prisma|proto|graphql|gql)$/i;
const aux =
  /(?:^|\/)(?:examples?|samples?|demos?|fixtures?|__fixtures__|testdata|test-data|__mocks__|mocks?|e2e|tests?|testing|__tests__|specs?|integration[-_]?tests?|benchmarks?|benches|eval|docs?|documentation|\.github|\.gitlab|\.circleci|\.devcontainer|fuzz|fuzzing)(?:\/|$)|(?:\.test\.|\.spec\.|_test\.go$|(?:^|\/)test_[^/]+\.py$)/i;
const schemaExt = /\.(sql|prisma|proto)$/i;
const fileExt = (file) => posix.extname(file).slice(1).toLowerCase();
const js = (file) => /\.[cm]?[jt]sx?$/i.test(file);
const callable =
  /^(?:function_declaration|function_definition|function_item|method_declaration|method_definition|method|local_function_statement|constructor_declaration|arrow_function|function_expression|lambda_expression|lambda|closure_expression|anonymous_function|func_literal|generator_function_declaration|generator_function)$/;
const classType =
  /^(?:class_declaration|class_definition|class_specifier|struct_item|struct_specifier|impl_item|interface_declaration|record_declaration)$/;
const callType =
  /^(?:call_expression|call|invocation_expression|new_expression|object_creation_expression|macro_invocation)$/;
const memberType =
  /^(?:member_expression|attribute|selector_expression|member_access_expression|field_expression|scoped_identifier)$/;
const stringType =
  /^(?:string|string_literal|interpreted_string_literal|raw_string_literal|template_string|verbatim_string_literal|concatenated_string|char_literal|raw_string)$/;
const identifier =
  /^(?:identifier|property_identifier|field_identifier|type_identifier|constant|namespace_identifier)$/;
const comment = /comment/;
const span = (file, node, symbol) => ({
  file,
  startLine: node.startPosition.row + 1,
  endLine: node.endPosition.row + (node.endPosition.column ? 1 : 0) || 1,
  symbol,
});
const child = (node, ...names) =>
  names.map((name) => node?.childForFieldName(name)).find(Boolean);
const children = (node) => node?.namedChildren || [];
const nameOf = (node) => child(node, "name", "declarator")?.text || "";
const literal = (node) => {
  if (node?.type === "argument") node = children(node)[0];
  if (node?.type === "simple_symbol") return node.text.slice(1);
  if (!node || !stringType.test(node.type)) return null;
  if (
    children(node).some((c) =>
      /interpolation|substitution|escape_sequence/.test(c.type),
    )
  )
    return null;
  const m = node.text.match(/^(?:[rRuUbBfF@]+)?(["'`])([\s\S]*)\1$/);
  return m && !m[2].startsWith(m[1].repeat(2)) ? m[2] : null;
};
const nodeKey = (node) => `${node.startIndex}:${node.endIndex}`;
const stable = (items) => [...new Set(items)];
function readFile(root, file) {
  try {
    const full = path.join(root, file);
    const stat = fs.lstatSync(full);
    if (!stat.isFile()) return null;
    const text = fs.readFileSync(full, "utf8");
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}
function ownerOf(file, units) {
  return (
    units
      .filter(
        (u) =>
          u.path === "." || file === u.path || file.startsWith(`${u.path}/`),
      )
      .sort((a, b) => b.path.length - a.path.length)[0]?.path || "."
  );
}
function walk(node, visit, stop = () => false) {
  if (!node || comment.test(node.type)) return;
  if (visit(node) === false || stop(node)) return;
  for (const c of children(node)) walk(c, visit, stop);
}
function callInfo(node) {
  const fn = child(node, "function", "constructor", "type", "method", "macro");
  let args = child(node, "arguments", "argument_list");
  if (!args)
    args = children(node).find((c) =>
      /^(arguments|argument_list)$/.test(c.type),
    );
  const receiver =
    child(node, "receiver") ||
    child(fn, "object", "operand", "expression", "value", "scope");
  const method =
    child(fn, "property", "attribute", "field", "name")?.text || fn?.text || "";
  return {
    name:
      receiver && node.type === "call"
        ? `${receiver.text}.${method}`
        : fn?.text || "",
    method,
    receiver,
    fn,
    args: children(args)
      .map((a) => (a.type === "argument" ? children(a)[0] : a))
      .filter(Boolean),
  };
}
function unparen(node) {
  while (
    node &&
    /parenthesized_expression|parenthesized_expression_pattern/.test(node.type)
  )
    node = children(node)[0];
  return node;
}
function truth(node) {
  const n = unparen(node);
  if (!n) return null;
  if (/^(false|False|nil|null|None|0)$/.test(n.text)) return false;
  if (/^(true|True|1)$/.test(n.text)) return true;
  return null;
}
function parseJson(text) {
  try {
    return JSON.parse(text) || {};
  } catch {
    return {};
  }
}
function namedText(node) {
  return children(node)
    .filter((n) => identifier.test(n.type))
    .map((n) => n.text);
}
function packageEntries(value) {
  if (typeof value === "string") return [value];
  if (value && typeof value === "object")
    return Object.entries(value)
      .filter(([key]) => !/^(types|typings)$/.test(key))
      .flatMap(([, v]) => packageEntries(v));
  return [];
}

/** The same literal/comment-aware tokenizer is used for schema and SQL call facts. */
function schemaTokens(text) {
  const tokens = [];
  // SQL identifiers in quotes are recognized only in identifier positions. Strings are opaque.
  const lexer =
    /--[^\n]*|\/\*[\s\S]*?\*\/|\/\/[^\n]*|#[^\n]*|(\$[A-Za-z_0-9]*\$)[\s\S]*?\1|'(?:''|\\.|[^'])*'|"(?:""|\\.|[^"])*"|`[^`]*`|\[[^\]]*\]|[A-Za-z_][\w$]*|[{}().;]|\S/g;
  let line = 1,
    off = 0;
  for (const m of text.matchAll(lexer)) {
    line += (text.slice(off, m.index).match(/\n/g) || []).length;
    const end = line + (m[0].match(/\n/g) || []).length;
    if (!/^(?:--|\/\*|\/\/|#)/.test(m[0]))
      tokens.push({ value: m[0], startLine: line, endLine: end });
    line = end;
    off = m.index + m[0].length;
  }
  return tokens;
}

function schemaIdentifier(token) {
  const value = token?.value || "";
  return /^[`"\[]?[A-Za-z_][\w$]*[`"\]]?$/.test(value)
    ? value.replace(/^[`"\[]|[`"\]]$/g, "")
    : null;
}

/** Parse declarative schema tokens, ignoring comments/quoted data, not source snippets. */
function schemaDeclarations(file, text) {
  const ext = fileExt(file),
    tokens = schemaTokens(text),
    declarations = [];
  const words = (i) => tokens[i]?.value?.toLowerCase();
  const ident = (i) => schemaIdentifier(tokens[i]);
  for (let i = 0; i < tokens.length; i++) {
    let name,
      kind,
      j = i;
    if (ext === "sql" && words(i) === "create" && words(i + 1) === "table") {
      j = i + 2;
      if (
        words(j) === "if" &&
        words(j + 1) === "not" &&
        words(j + 2) === "exists"
      )
        j += 3;
      if (words(j + 1) === ".") j += 2;
      name = ident(j);
      kind = "table";
    } else if (
      ext === "prisma" &&
      words(i) === "model" &&
      words(i + 2) === "{"
    ) {
      name = ident(i + 1);
      kind = "table";
      j = i + 2;
    } else if (
      ext === "proto" &&
      words(i) === "service" &&
      words(i + 2) === "{"
    ) {
      name = ident(i + 1);
      kind = "rpc-service";
      j = i + 2;
    }
    if (!name) continue;
    let end = j,
      depth = 0;
    for (; end < tokens.length; end++) {
      const t = words(end);
      if (t === "{" || t === "(") depth++;
      if (t === "}" || t === ")") {
        depth--;
        if (depth === 0 && ext !== "sql") break;
      }
      if (ext === "sql" && t === ";" && depth === 0) break;
    }
    declarations.push({
      kind,
      name,
      startLine: tokens[i].startLine,
      endLine: tokens[Math.min(end, tokens.length - 1)].endLine,
      ...(kind === "rpc-service"
        ? {
            rpcs: tokens
              .slice(j, end)
              .flatMap((token, offset) =>
                token.value === "rpc"
                  ? [ident(j + offset + 1)].filter(Boolean)
                  : [],
              ),
          }
        : {}),
    });
    i = Math.max(i, end);
  }
  return declarations;
}

function sqlAccess(text) {
  const tokens = schemaTokens(text),
    accessed = [];
  for (let i = 0; i < tokens.length; i++) {
    const operation = tokens[i].value.toUpperCase();
    if (!/^(?:FROM|JOIN|INTO|UPDATE)$/.test(operation)) continue;
    const schema = schemaIdentifier(tokens[i + 1]);
    if (!schema) continue;
    const table =
      tokens[i + 2]?.value === "." ? schemaIdentifier(tokens[i + 3]) : schema;
    if (table) accessed.push(table);
  }
  return stable(accessed);
}

/** All statically recognizable symbols are retained; only the reachable subset supports running-system claims. */
export function buildSemanticIndex(
  root,
  {
    files = [],
    units = [{ path: ".", name: "" }],
    readSource = (file) => readFile(root, file),
    maxRead = Infinity,
  } = {},
) {
  const sourceFiles = files.filter(
    (file) => sourceExtension.test(file) && !aux.test(file),
  );
  const textBy = new Map();
  const textOf = (file) => {
    if (!textBy.has(file)) {
      try {
        textBy.set(file, readSource(file));
      } catch {
        textBy.set(file, null);
      }
    }
    return textBy.get(file);
  };
  const coverage = {
    files: sourceFiles.length,
    parsed: 0,
    unsupported: [],
    failed: [],
    omitted: [],
    reachable: 0,
    unresolved: 0,
    unrooted: [],
    entryGaps: [],
    inferredEntries: 0,
    languageCoverage: {
      javascript:
        "imports, callbacks, package and framework entry points, route/data/messaging call sites",
      typescript: "JavaScript coverage, static path aliases and JSX",
      python: "imports, CLI/decorator/setup and configured Django entry points",
      go: "package main, imports and common HTTP calls",
      ruby: "Rails routes and declared schema",
      csharp: "top-level minimal APIs",
      rust: "main/library declarations; partial module resolution",
      c: "main and local includes; incomplete build/link and pointer resolution",
      java: "syntax only; reflection, annotations and classpath resolution incomplete",
      schemas: "SQL/Prisma/Protobuf declarations",
    },
    limitations: [
      "Static reachability; dynamic dispatch, reflection, indirect runtime values and unsupported framework conventions are not proven.",
      "Syntax coverage is not full type or data-flow analysis. Unresolved links are not architectural facts.",
    ],
  };
  const symbols = [],
    entries = [],
    edges = [],
    facts = [],
    unresolved = [];
  const symBy = new Map(),
    modules = new Map(),
    allFacts = [],
    allUnresolved = [],
    edgeKeys = new Set();
  let parsed = 0;
  const addSymbol = (file, name, kind, range, extra = {}) => {
    const id = `${file}:${range.startLine}:${range.startColumn ?? 0}:${name}`;
    if (symBy.has(id)) return symBy.get(id);
    const sym = {
      id,
      name,
      kind,
      file,
      startLine: range.startLine,
      endLine: range.endLine,
      unit: ownerOf(file, units),
      reachable: false,
      ...extra,
    };
    symbols.push(sym);
    symBy.set(id, sym);
    return sym;
  };
  const symSpan = (s) => ({
    file: s.file,
    startLine: s.startLine,
    endLine: s.endLine,
    symbol: s.id,
  });
  const addEdge = (source, target, kind, evidence = symSpan(source)) => {
    if (!source || !target || source.id === target.id) return;
    const key = `${source.id}|${kind}|${target.id}|${evidence.startLine}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({
      id: `edge:${key}`,
      kind,
      source: source.id,
      target: target.id,
      evidence: [evidence],
    });
  };
  const addEntry = (target, kind, source = symSpan(target)) => {
    if (
      !target ||
      entries.some((e) => e.target === target.id && e.kind === kind)
    )
      return;
    entries.push({
      id: `entry:${kind}:${target.id}`,
      kind,
      target: target.id,
      source,
      inferred:
        /^(?:server-bootstrap|frontend-bootstrap|python-bootstrap|python-main-guard|shebang-executable|language-main(?:-symbol)?)$/.test(
          kind,
        ),
    });
  };
  const addFact = (sym, kind, value, source = symSpan(sym), extra = {}) => {
    if (value == null || value === "") return;
    allFacts.push({
      id: `fact:${kind}:${source.file}:${source.startLine}:${value}`,
      kind,
      value,
      source,
      evidence: [source],
      unit: sym.unit,
      ...extra,
    });
  };
  const gap = (sym, kind, detail, source = symSpan(sym)) =>
    allUnresolved.push({ kind, detail, source });
  const parser = new Parser();
  for (const file of sourceFiles) {
    if (parsed >= maxRead) {
      coverage.omitted.push(file);
      continue;
    }
    if (!grammar.has(fileExt(file)) && !schemaExt.test(file)) {
      coverage.unsupported.push(file);
      continue;
    }
    const text = textOf(file);
    if (typeof text !== "string") {
      coverage.failed.push({ file, reason: "Unreadable or non-text source" });
      continue;
    }
    if (text.length > 2_000_000) {
      coverage.omitted.push(file);
      continue;
    }
    parsed++;
    if (schemaExt.test(file)) {
      const schema = schemaDeclarations(file, text);
      const mod = addSymbol(
        file,
        "<schema>",
        "module",
        { startLine: 1, endLine: text.split("\n").length },
        { readable: false },
      );
      modules.set(file, {
        file,
        mod,
        schema,
        exports: new Map(),
        local: new Map(),
        imports: new Map(),
        symbols: [],
      });
      for (const d of schema) {
        const s = addSymbol(file, d.name, "schema", d);
        addEdge(mod, s, "declaration");
        addFact(
          s,
          d.kind,
          d.name,
          symSpan(s),
          d.rpcs ? { rpcs: d.rpcs, configured: true } : { configured: true },
        );
      }
      coverage.parsed++;
      continue;
    }
    parser.setLanguage(grammar.get(fileExt(file)));
    let tree;
    try {
      tree = parser.parse(text, null, {
        bufferSize: Math.max(32768, Buffer.byteLength(text, "utf8") + 1024),
      });
    } catch (error) {
      coverage.failed.push({ file, reason: `Parser failed: ${error.message}` });
      continue;
    }
    const top = tree.rootNode;
    if (top.hasError) {
      coverage.failed.push({ file, reason: "Syntax parser reported errors" });
      continue;
    }
    coverage.parsed++;
    const mod = addSymbol(
      file,
      "<module>",
      "module",
      { startLine: 1, endLine: text.split("\n").length },
      { readable: false },
    );
    const ctx = {
      file,
      mod,
      top,
      exports: new Map(),
      local: new Map(),
      imports: new Map(),
      symbols: [],
      nodeSymbols: new Map(),
      initializers: new Map(),
      scopedLocal: new Map(),
      scopedInitializers: new Map(),
      starExports: [],
      calls: [],
    };
    modules.set(file, ctx);
    const symbolFor = (node, name, kind, parent = null) => {
      const s = addSymbol(
        file,
        name,
        kind,
        { ...span(file, node, ""), startColumn: node.startPosition.column },
        { parent: parent?.id },
      );
      ctx.symbols.push({ node, s });
      ctx.nodeSymbols.set(nodeKey(node), s);
      return s;
    };
    const local = (name, s, parent = mod) => {
      if (!name) return;
      if (parent.id === mod.id) {
        if (!ctx.local.has(name)) ctx.local.set(name, s);
        return;
      }
      if (!ctx.scopedLocal.has(parent.id))
        ctx.scopedLocal.set(parent.id, new Map());
      ctx.scopedLocal.get(parent.id).set(name, s);
    };
    function register(
      node,
      parent = mod,
      topLevel = true,
      wrapper = node,
      exported = false,
    ) {
      if (comment.test(node.type)) return;
      if (node.type === "export_statement") {
        const decl = child(node, "declaration"),
          val = child(node, "value");
        if (decl) register(decl, parent, topLevel, node, true);
        else if (val && callable.test(val.type)) {
          const s = symbolFor(node, "default", "function", parent);
          ctx.exports.set("default", s);
        } else {
          const s = symbolFor(
            node,
            `export@${node.startPosition.row + 1}`,
            "statement",
            parent,
          );
          addEdge(parent, s, "initialization");
          if (val) ctx.exports.set("default", val.text);
        }
        return;
      }
      if (node.type === "decorated_definition") {
        const decl = child(node, "definition");
        if (decl) register(decl, parent, topLevel, node, exported);
        return;
      }
      if (callable.test(node.type) || classType.test(node.type)) {
        const name = nameOf(node) || `anonymous@${node.startPosition.row + 1}`;
        const kind = classType.test(node.type) ? "class" : "function";
        const s = symbolFor(wrapper, name, kind, parent);
        ctx.nodeSymbols.set(nodeKey(node), s);
        if (
          topLevel ||
          parent.kind === "function" ||
          parent.kind === "statement"
        )
          local(name, s, parent);
        if (exported) {
          ctx.exports.set(name, s);
          if (/^export\s+default\b/.test(wrapper.text))
            ctx.exports.set("default", s);
        }
        if (fileExt(file) === "py" && topLevel && kind === "class")
          addEdge(mod, s, "class-definition");
        if (kind === "class") {
          const body = child(node, "body");
          for (const c of children(body)) {
            if (callable.test(c.type) || classType.test(c.type))
              register(c, s, false);
            else if (c.type === "decorated_definition")
              register(c, s, false);
          }
        }
        return;
      }
      if (
        topLevel &&
        /^(lexical_declaration|variable_declaration)$/.test(node.type) &&
        js(file)
      ) {
        for (const decl of children(node).filter(
          (c) => c.type === "variable_declarator",
        )) {
          const n = child(decl, "name"),
            value = child(decl, "value"),
            name = n?.text || `binding@${decl.startPosition.row + 1}`;
          const s = symbolFor(
            decl,
            name,
            callable.test(value?.type || "") ? "function" : "binding",
            parent,
          );
          local(name, s);
          if (value) {
            ctx.initializers.set(name, value);
            if (callable.test(value.type))
              ctx.nodeSymbols.set(nodeKey(value), s);
            else addEdge(mod, s, "initialization");
          }
          if (exported) ctx.exports.set(name, s);
        }
        return;
      }
      const s = symbolFor(
        wrapper,
        `<${node.type}@${node.startPosition.row + 1}>`,
        "statement",
        parent,
      );
      // Python/Ruby bare module docstrings are never executable evidence.
      const first = children(node)[0];
      if (
        node.type === "expression_statement" &&
        stringType.test(first?.type || "")
      ) {
        s.readable = false;
        return;
      }
      if (
        fileExt(file) === "py" &&
        topLevel &&
        node.type === "if_statement" &&
        /__name__\s*==\s*['"]__main__['"]/.test(
          child(node, "condition")?.text || "",
        )
      ) {
        s.mainGuard = true;
        return;
      }
      addEdge(parent, s, "initialization");
    }
    for (const n of children(top)) register(n);
    // Collect named nested functions as separate executable scopes. Merely defining a
    // closure does not activate its body; a resolved call/registration does.
    for (let i = 0; i < ctx.symbols.length; i++) {
      const { node, s } = ctx.symbols[i];
      function nested(n) {
        if (n !== node) {
          const prior = ctx.nodeSymbols.get(nodeKey(n));
          if (prior && prior.id !== s.id) return;
          if (
            !prior &&
            /^(?:function_declaration|function_definition|local_function_statement|generator_function_declaration)$/.test(
              n.type,
            )
          ) {
            register(n, s, false);
            return;
          }
          if (
            !prior &&
            js(file) &&
            n.type === "variable_declarator" &&
            callable.test(child(n, "value")?.type || "")
          ) {
            const name =
              child(n, "name")?.text || `closure@${n.startPosition.row + 1}`;
            const closure = symbolFor(n, name, "function", s);
            local(name, closure, s);
            ctx.nodeSymbols.set(nodeKey(child(n, "value")), closure);
            return;
          }
        }
        for (const c of children(n)) nested(c);
      }
      if (s.kind !== "module" && s.kind !== "class") nested(node);
    }
  }

  const allFiles = new Set(files);
  const packageUnits = new Map();
  for (const unit of units) {
    const manifest =
      unit.path === "." ? "package.json" : `${unit.path}/package.json`;
    const pkg = parseJson(textOf(manifest));
    if (pkg.name) packageUnits.set(pkg.name, { unit, pkg, manifest });
  }
  function resolvePath(base) {
    base = posix.normalize(base).replace(/^\.\//, "");
    const options = [
      base,
      ...[
        ".js",
        ".ts",
        ".tsx",
        ".jsx",
        ".mjs",
        ".cjs",
        ".mts",
        ".cts",
        ".py",
        ".rb",
        ".go",
        ".rs",
        ".c",
        ".h",
        ".cs",
        ".java",
        ".sql",
        ".prisma",
        ".proto",
      ].map((ext) => base + ext),
      ...[
        /\.[cm]?js$/i.test(base) ? base.replace(/\.[cm]?js$/i, ".ts") : "",
        /\.jsx?$/i.test(base) ? base.replace(/\.jsx?$/i, ".tsx") : "",
      ],
      ...[
        "index.js",
        "index.ts",
        "index.tsx",
        "index.mjs",
        "index.cjs",
        "__init__.py",
        "mod.rs",
      ].map((name) => `${base}/${name}`),
    ];
    return options.map((f) => modules.get(f)).find(Boolean) || null;
  }
  function importedModule(ctx, spec) {
    if (!spec) return null;
    if (js(ctx.file)) {
      if (spec.startsWith("."))
        return resolvePath(posix.join(posix.dirname(ctx.file), spec));
      for (const [name, p] of packageUnits)
        if (spec === name || spec.startsWith(`${name}/`)) {
          const sub = spec === name ? "." : `./${spec.slice(name.length + 1)}`;
          const raw =
            p.pkg.exports &&
            typeof p.pkg.exports === "object" &&
            Object.keys(p.pkg.exports).some((k) => k.startsWith("."))
              ? p.pkg.exports[sub]
              : sub === "."
                ? p.pkg.exports
                : undefined;
          for (const dest of [
            ...packageEntries(raw),
            ...(sub === "."
              ? [p.pkg.module, p.pkg.main, "index.js"].filter(Boolean)
              : [sub]),
          ]) {
            const found = resolvePath(posix.join(p.unit.path, dest));
            if (found) return found;
          }
        }
      // Explicit TS project aliases rather than path guesses.
      const dir = ctx.mod.unit,
        config = parseJson(textOf(posix.join(dir, "tsconfig.json")));
      for (const [alias, targets] of Object.entries(
        config.compilerOptions?.paths || {},
      )) {
        const pattern = alias.split("*");
        if (
          (pattern.length === 1 && alias !== spec) ||
          (pattern.length === 2 &&
            (!spec.startsWith(pattern[0]) || !spec.endsWith(pattern[1])))
        )
          continue;
        const middle =
          pattern.length === 2
            ? spec.slice(pattern[0].length, spec.length - pattern[1].length)
            : "";
        for (const target of targets) {
          const found = resolvePath(
            posix.join(
              dir,
              config.compilerOptions?.baseUrl || ".",
              target.replace("*", middle),
            ),
          );
          if (found) return found;
        }
      }
    } else if (fileExt(ctx.file) === "py") {
      const rel = spec.match(/^\.+/)?.[0].length || 0;
      const rest = spec.slice(rel).replaceAll(".", "/");
      let base = posix.dirname(ctx.file);
      for (let i = 1; i < rel; i++) base = posix.dirname(base);
      for (const candidate of rel
        ? [posix.join(base, rest)]
        : [
            posix.join(ctx.mod.unit, rest),
            posix.join(ctx.mod.unit, "src", rest),
            posix.join(base, rest),
          ]) {
        const found = resolvePath(candidate);
        if (found) return found;
      }
    } else if (fileExt(ctx.file) === "go") {
      const goMod = textOf(posix.join(ctx.mod.unit, "go.mod")) || "",
        mod = goMod.match(/^module\s+(\S+)/m)?.[1];
      if (mod && (spec === mod || spec.startsWith(`${mod}/`)))
        return [...modules.values()].find(
          (m) =>
            fileExt(m.file) === "go" &&
            posix.dirname(m.file) ===
              posix.join(ctx.mod.unit, spec.slice(mod.length)),
        );
    } else if (
      fileExt(ctx.file) === "c" ||
      fileExt(ctx.file) === "h" ||
      fileExt(ctx.file) === "rb"
    )
      return resolvePath(posix.join(posix.dirname(ctx.file), spec));
    return null;
  }
  function importBinding(ctx, sym, spec, local, exportName, node) {
    const target = importedModule(ctx, spec);
    if (local) ctx.imports.set(local, { spec, target, exportName });
    if (target) {
      addEdge(sym, target.mod, "import", span(ctx.file, node, sym.id));
      return;
    }
    if (spec && (spec.startsWith(".") || allFiles.has(spec)))
      gap(
        sym,
        "import",
        `Unresolved local import ${spec}`,
        span(ctx.file, node, sym.id),
      );
  }
  // Import binding pass: source literals are read only in actual import syntax.
  for (const ctx of modules.values()) {
    if (!ctx.top) continue;
    for (const { node, s } of ctx.symbols) {
      if (js(ctx.file)) {
        if (
          node.type === "import_statement" ||
          node.type === "export_statement"
        ) {
          if (/^(?:import|export)\s+type\b/.test(node.text)) continue;
          const spec = literal(child(node, "source"));
          if (spec) {
            let count = 0;
            walk(node, (n) => {
              if (
                n.type === "import_specifier" ||
                n.type === "export_specifier"
              ) {
                if (/^type\s/.test(n.text)) return false;
                const exported = child(n, "name")?.text,
                  alias = child(n, "alias")?.text || exported;
                if (node.type === "export_statement")
                  ctx.exports.set(alias, {
                    spec,
                    exportName: exported,
                    target: importedModule(ctx, spec),
                  });
                else importBinding(ctx, s, spec, alias, exported, n);
                count++;
                return false;
              }
              if (n.type === "namespace_import") {
                importBinding(ctx, s, spec, namedText(n)[0], "*", n);
                count++;
                return false;
              }
              if (n.type === "import_clause")
                for (const c of children(n).filter(
                  (c) => c.type === "identifier",
                )) {
                  importBinding(ctx, s, spec, c.text, "default", c);
                  count++;
                }
            });
            if (
              node.type === "export_statement" &&
              /^export\s+\*\s+from\b/.test(node.text)
            ) {
              const target = importedModule(ctx, spec);
              if (target) ctx.starExports.push(target);
            }
            if (!count || node.type === "export_statement")
              importBinding(ctx, s, spec, null, null, node);
          } else if (node.type === "export_statement")
            walk(node, (n) => {
              if (n.type === "export_specifier") {
                const name = child(n, "name")?.text;
                ctx.exports.set(child(n, "alias")?.text || name, name);
                return false;
              }
            });
        }
        if (node.type === "variable_declarator") {
          const val = child(node, "value");
          const c = val && callInfo(val);
          if (c?.name === "require") {
            const spec = literal(c.args[0]);
            if (spec) {
              const n = child(node, "name");
              if (n.type === "identifier")
                importBinding(ctx, s, spec, n.text, "*", node);
              else
                walk(n, (p) => {
                  if (
                    /shorthand_property_identifier_pattern|pair_pattern/.test(
                      p.type,
                    )
                  ) {
                    const field = child(p, "key")?.text || p.text;
                    const alias = child(p, "value")?.text || field;
                    importBinding(ctx, s, spec, alias, field, p);
                    return false;
                  }
                });
            } else
              gap(
                s,
                "dynamic-import",
                "require argument is not a static module specifier",
                span(ctx.file, node, s.id),
              );
          }
        }
      } else if (
        fileExt(ctx.file) === "py" &&
        /^(import_statement|import_from_statement)$/.test(node.type)
      ) {
        const module = child(node, "module_name")?.text;
        const names = node.childrenForFieldName("name");
        for (const n of names) {
          const name = child(n, "name")?.text || n.text,
            alias = child(n, "alias")?.text || name.split(".")[0];
          importBinding(ctx, s, module || name, alias, module ? name : "*", n);
        }
      } else if (
        fileExt(ctx.file) === "go" &&
        node.type === "import_declaration"
      )
        walk(node, (n) => {
          if (n.type === "import_spec") {
            const spec = literal(child(n, "path"));
            if (spec)
              importBinding(
                ctx,
                s,
                spec,
                child(n, "name")?.text || spec.split("/").at(-1),
                "*",
                n,
              );
            return false;
          }
        });
      else if (node.type === "preproc_include") {
        const spec = literal(child(node, "path"));
        if (spec) importBinding(ctx, s, spec, null, null, node);
      }
    }
    // Collect initializers from syntax, preserving lexical ownership. Local names
    // shadow imported names rather than inheriting their framework provenance.
    for (const { node, s } of ctx.symbols) {
      const scope = s.kind === "function" ? s : ctx.mod;
      walk(
        node,
        (n) => {
          if (n !== node) {
            const owner = ctx.nodeSymbols.get(nodeKey(n));
            if (owner && owner.id !== s.id) return false;
          }
          if (
            n.type === "assignment" ||
            n.type === "short_var_declaration" ||
            n.type === "variable_declarator"
          ) {
            let names = child(n, "left", "name"),
              vals = child(n, "right", "value");
            if (!vals && n.type === "variable_declarator")
              vals = children(n).find((c) => callType.test(c.type));
            if (names?.type === "expression_list") names = children(names)[0];
            if (vals?.type === "expression_list") vals = children(vals)[0];
            if (names && identifier.test(names.type)) {
              if (scope.id === ctx.mod.id) {
                if (!ctx.local.has(names.text) && !js(ctx.file))
                  ctx.local.set(names.text, s);
                ctx.initializers.set(names.text, vals || null);
              } else {
                if (!ctx.scopedInitializers.has(scope.id))
                  ctx.scopedInitializers.set(scope.id, new Map());
                ctx.scopedInitializers
                  .get(scope.id)
                  .set(names.text, vals || null);
              }
            }
          }
        },
        (n) =>
          n !== node &&
          callable.test(n.type) &&
          ctx.nodeSymbols.get(nodeKey(n))?.id !== s.id,
      );
    }
  }

  function exportedSymbol(ctx, name, seen = new Set()) {
    if (!ctx || seen.has(`${ctx.file}:${name}`)) return null;
    seen.add(`${ctx.file}:${name}`);
    const value = ctx.exports.get(name);
    if (value?.id) return value;
    if (typeof value === "string")
      return ctx.local.get(value) || resolveReference(ctx, value, seen);
    if (value?.target)
      return exportedSymbol(value.target, value.exportName, seen);
    for (const target of ctx.starExports || []) {
      const resolved = exportedSymbol(target, name, seen);
      if (resolved) return resolved;
    }
    if (!js(ctx.file)) return ctx.local.get(name) || null;
    if (name === "default" && ctx.local.has("default"))
      return ctx.local.get("default");
    return null;
  }
  function scopedBinding(ctx, base, scope) {
    for (
      let owner = scope;
      owner && owner.id !== ctx.mod.id;
      owner = symBy.get(owner.parent)
    ) {
      const bound = ctx.scopedLocal.get(owner.id)?.get(base),
        inits = ctx.scopedInitializers.get(owner.id);
      if (bound || inits?.has(base) || owner.paramNames?.includes(base))
        return { bound, initializer: inits?.get(base), owner, local: true };
    }
    return {
      bound: ctx.local.get(base),
      initializer: ctx.initializers.get(base),
      owner: ctx.mod,
      local: false,
    };
  }
  function resolveReference(ctx, name, seen = new Set(), scope = null) {
    const [base, ...rest] = name.split(/[.:]+/),
      local = scopedBinding(ctx, base, scope),
      binding = local.local ? null : ctx.imports.get(base);
    const refKey = `reference:${ctx.file}:${scope?.id || ""}:${name}`;
    if (seen.has(refKey)) return null;
    seen.add(refKey);
    if (binding?.target) {
      const ext = fileExt(ctx.file);
      if (binding.exportName === "*")
        return rest.length
          ? exportedSymbol(binding.target, rest[0], seen)
          : binding.target.mod;
      return (
        exportedSymbol(binding.target, binding.exportName, seen) ||
        (ext === "py"
          ? importedModule(binding.target, `.${binding.exportName}`)?.mod
          : null)
      );
    }
    if (
      rest.length &&
      local.initializer &&
      callType.test(local.initializer.type)
    ) {
      const init = callInfo(local.initializer);
      const klass = resolveReference(ctx, init.name, seen, scope);
      if (klass?.kind === "class") {
        const method = symbols.find(
          (m) => m.parent === klass.id && m.name === rest[0],
        );
        if (method) return method;
      }
    }
    if (local.bound || local.local) return local.bound || null;
    if ((base === "this" || base === "self") && rest.length) {
      let owner = scope;
      while (owner && owner.kind !== "class") owner = symBy.get(owner.parent);
      if (owner)
        return (
          symbols.find((m) => m.parent === owner.id && m.name === rest[0]) ||
          null
        );
    }
    if (fileExt(ctx.file) === "go" || fileExt(ctx.file) === "c")
      return (
        [...modules.values()]
          .filter(
            (m) =>
              m !== ctx && posix.dirname(m.file) === posix.dirname(ctx.file),
          )
          .map((m) => m.local.get(base))
          .find(Boolean) || null
      );
    return null;
  }
  const parameterProvenance = new Map();
  function provenance(ctx, name, seen = new Set(), scope = null) {
    const base = name.split(/[.:]+/)[0];
    if (seen.has(base)) return "";
    seen.add(base);
    const local = scopedBinding(ctx, base, scope);
    if (local.owner?.paramNames?.includes(base)) {
      const vals = parameterProvenance.get(`${local.owner.id}:${base}`);
      return vals?.size === 1 ? [...vals][0] : "";
    }
    if (!local.local && ctx.imports.has(base)) {
      const b = ctx.imports.get(base);
      return b.target ? "" : `${b.spec}:${b.exportName || ""}`;
    }
    const init = local.initializer;
    if (init) {
      if (callType.test(init.type)) {
        const c = callInfo(init);
        let target = c.receiver;
        while (target && callType.test(target.type)) {
          const nested = callInfo(target);
          if (!nested.receiver)
            return provenance(ctx, nested.name, seen, scope) || nested.name;
          target = nested.receiver;
        }
        return provenance(ctx, target?.text || c.name, seen, scope) || c.name;
      }
      if (identifier.test(init.type) || memberType.test(init.type))
        return provenance(ctx, init.text, seen, scope);
    }
    return "";
  }
  const routeFramework =
    /^(?:(?:express|fastify|koa|@koa\/router|koa-router|@hapi\/hapi|hono|fastapi|flask|starlette|sanic|litestar|github\.com\/(?:gin-gonic\/gin|labstack\/echo|gofiber\/fiber|go-chi\/chi|gorilla\/mux))(?=[:/]|$)|@nestjs\/|WebApplication\.)/i;
  const dbFramework =
    /^(?:pg|postgres|mysql|better-sqlite3|sqlite3|@prisma\/client|drizzle-orm|typeorm|sequelize|knex|sqlalchemy|psycopg|sqlite3|asyncpg|gorm|database\/sql|sqlx)/i;
  const messaging =
    /^(?:bullmq|bull|kafkajs|kafka|confluent_kafka|pika|amqplib|nats|@aws-sdk\/client-(?:sqs|sns)|celery|rq|sidekiq|redis)/i;
  const transport =
    /^(?:axios|got|undici|node-fetch|requests|httpx|urllib|aiohttp|http|https|net\/http)/i;
  const nodeHttp = /^(?:node:)?https?(?=:|$)/;
  const externalProvider =
    /^(?:stripe|braintree|@paypal\/|@aws-sdk\/|aws-sdk|boto3|@google-cloud\/|@azure\/|openai|@anthropic-ai\/|anthropic|@google\/genai|twilio|@sendgrid\/|nodemailer|resend|ioredis|elasticsearch|mongodb|mongoose|pymongo)/i;
  const host = (s) => {
    try {
      const u = new URL(s);
      return /^https?:$/.test(u.protocol) ? u.hostname : null;
    } catch {
      return null;
    }
  };
  const property = (node, key) =>
    children(node).find(
      (c) =>
        /^(pair|keyword_argument|property_assignment)$/.test(c.type) &&
        child(c, "key", "name")?.text.replace(/^['"]|['"]$/g, "") === key,
    );
  const propString = (node, key) =>
    literal(child(property(node, key), "value"));
  const routeVerb =
    /^(?:get|post|put|patch|delete|all|route|api_route|websocket|head|options|GET|POST|PUT|PATCH|DELETE|Get|Post|Put|Patch|Delete|MapGet|MapPost|MapPut|MapPatch|MapDelete|Handle|HandleFunc)$/;
  const routeCandidates = [];
  function factCall(ctx, s, node, c) {
    const at = span(ctx.file, node, s.id),
      method = c.method,
      first = literal(c.args[0]);
    const receiver =
      c.receiver?.text || c.name.split(".").slice(0, -1).join(".");
    const prov =
      provenance(ctx, receiver || c.name, new Set(), s) ||
      provenance(ctx, c.name, new Set(), s);
    if (routeVerb.test(method)) {
      const valid =
        routeFramework.test(prov) ||
        (/^Map[A-Z]/.test(method) &&
          fileExt(ctx.file) === "cs" &&
          prov.startsWith("WebApplication")) ||
        (/^Handle(?:Func)?$/.test(method) &&
          fileExt(ctx.file) === "go" &&
          receiver === "http");
      if (
        valid &&
        first !== null &&
        (/^(?:[A-Z]+\s+)?\//.test(first) || first === "")
      ) {
        const verb = /^Handle/.test(method)
          ? /^[A-Z]+\s/.test(first)
            ? first.split(/\s+/)[0]
            : "ANY"
          : /^(?:all|route|api_route)$/.test(method)
            ? "ANY"
            : method.replace(/^Map/, "").toUpperCase();
        const value = `${verb} ${first.replace(/^[A-Z]+\s+/, "") || "/"}`;
        routeCandidates.push({ ctx, s, node, c, receiver, prov, value, at });
      } else if (valid && first == null)
        gap(s, "dynamic-route", `${c.name} path is not statically literal`, at);
    }
    if (
      /^(?:path|re_path)$/.test(method) &&
      fileExt(ctx.file) === "py" &&
      /^django\.urls:/.test(provenance(ctx, method)) &&
      first != null
    )
      addFact(
        s,
        "route",
        `ANY /${first.replace(/^\^|\$$/g, "").replace(/^\//, "")}`,
        at,
      );
    if (
      /^(?:get|post|put|patch|delete|match|resources?)$/.test(method) &&
      fileExt(ctx.file) === "rb" &&
      /(^|\/)config\/routes\.rb$/.test(ctx.file) &&
      first
    )
      addFact(
        s,
        "route",
        /^resources?$/.test(method)
          ? `RESOURCES /${first}`
          : `${method.toUpperCase()} ${first}`,
        at,
      );
    if (method === "create_table" && fileExt(ctx.file) === "rb" && first)
      addFact(s, "table", first, at);
    if (
      (dbFramework.test(prov) ||
        (/^(?:pgTable|mysqlTable|sqliteTable)$/.test(method) &&
          /^drizzle-orm/.test(provenance(ctx, method)))) &&
      first
    ) {
      if (/^(?:pgTable|mysqlTable|sqliteTable)$/.test(method))
        addFact(s, "table", first, at);
      if (/^(?:query|execute|exec|raw|prepare)$/.test(method))
        for (const table of sqlAccess(first))
          addFact(s, "table-access", table, at);
    }
    if (messaging.test(prov) || messaging.test(provenance(ctx, c.name))) {
      const topic =
        c.args
          .map((a) => propString(a, "topic") || propString(a, "queue"))
          .find(Boolean) ||
        (/^(?:Worker|Queue|QueueEvents|KafkaConsumer|subscribe|publish|produce|send)$/.test(
          method,
        )
          ? first
          : null);
      if (topic) {
        addFact(s, "topic", topic, at);
        if (/^(?:send|publish|produce)$/.test(method))
          addFact(s, "publishes", topic, at);
        if (/^(?:subscribe|KafkaConsumer|Worker)$/.test(method))
          addFact(s, "consumes", topic, at);
      }
    }
    if (
      (method === "fetch" && (!receiver || receiver === "globalThis")) ||
      (transport.test(prov) &&
        /^(?:fetch|get|post|put|patch|delete|request|urlopen)$/i.test(method))
    ) {
      const dest = host(first || propString(c.args[0], "url") || "");
      if (dest) {
        addFact(s, "host", dest, at);
        addFact(s, "calls", dest, at);
      }
    }
    if (
      /^(?:os\.getenv|os\.environ\.get|os\.Getenv|os\.LookupEnv|System\.getenv|Environment\.GetEnvironmentVariable|Deno\.env\.get|env::var|ENV\.fetch|getenv)$/.test(
        c.name,
      ) &&
      first &&
      /^[A-Z][A-Z0-9_]+$/.test(first)
    )
      addFact(s, "env", first, at);
    if (
      /^(?:import|require|importlib\.import_module|__import__)$/.test(c.name)
    ) {
      if (first) {
        const target = importedModule(ctx, first);
        if (target) addEdge(s, target.mod, "dynamic-import", at);
        else if (first.startsWith("."))
          gap(s, "import", `Unresolved import ${first}`, at);
      } else
        gap(
          s,
          "dynamic-import",
          `${c.name} has a nonliteral module specifier`,
          at,
        );
    }
    if (
      prov &&
      !routeFramework.test(prov) &&
      /(?:query|execute|send|publish|subscribe|put_object|connect|fetch|request|create|invoke|run|start|read|write|set|get|del|delete|insert|update|select|produce|consume)$/i.test(
        method,
      )
    ) {
      const lib = prov.split(":")[0];
      if (lib.includes("/") || /^[\w@.-]+$/.test(lib)) {
        addFact(s, "external-call", `${lib}.${method}`, at);
        if (
          prov.includes(":") &&
          (externalProvider.test(prov) ||
            dbFramework.test(prov) ||
            messaging.test(prov) ||
            transport.test(prov))
        )
          addFact(s, "calls", `${lib}.${method}`, at);
      }
    }
  }

  // Follow references only inside executable syntax. Constant false branches and statements after
  // unconditional exits do not become runtime edges. Nested callable bodies are distinct symbols.
  for (const ctx of modules.values()) {
    if (!ctx.top) continue;
    for (const { node, s } of [...ctx.symbols]) {
      if (s.readable === false) continue;
      const current = node;
      const words = new Set();
      const localShadows = new Set();
      const params =
        child(node, "parameters") ||
        child(child(node, "value", "declaration", "definition"), "parameters");
      const directParam =
        child(node, "parameter") ||
        child(child(node, "value", "declaration", "definition"), "parameter");
      const paramName = (n) =>
        identifier.test(n.type)
          ? n.text
          : child(n, "pattern", "name")?.text || namedText(n)[0] || "";
      s.paramNames = children(params).map(paramName).filter(Boolean);
      if (directParam) s.paramNames.push(paramName(directParam));
      for (const name of s.paramNames) localShadows.add(name);
      function reference(n, kind = "reference") {
        const base = n.text.split(/[.:]+/)[0];
        if (localShadows.has(base)) return;
        const target = resolveReference(ctx, n.text, new Set(), s);
        if (target && (kind !== "reference" || target.kind !== "function"))
          addEdge(s, target, kind, span(ctx.file, n, s.id));
      }
      function visit(n, parent = null) {
        if (!n || comment.test(n.type) || n.type === "ERROR") return;
        const separate = ctx.nodeSymbols.get(nodeKey(n));
        if (n !== current && separate && separate.id !== s.id) return;
        if (
          n !== current &&
          (!separate || separate.id !== s.id) &&
          callable.test(n.type)
        ) {
          // Inline callbacks are reachable only as arguments to calls or as immediately invoked expressions.
          if (
            parent &&
            /^(?:arguments|argument_list|argument|call_expression|invocation_expression|call)$/.test(
              parent.type,
            )
          ) {
            for (const c of children(n)) visit(c, n);
          }
          return;
        }
        if (
          n.type === "if_statement" ||
          n.type === "conditional_expression" ||
          n.type === "ternary_expression"
        ) {
          const test = child(n, "condition"),
            result = truth(test);
          if (result !== null) {
            visit(test, n);
            visit(child(n, result ? "consequence" : "alternative"), n);
            return;
          }
        }
        if (/^(?:statement_block|block|body_statement)$/.test(n.type)) {
          for (const c of children(n)) {
            visit(c, n);
            if (
              /^(?:return_statement|throw_statement|raise_statement|break_statement|continue_statement)$/.test(
                c.type,
              )
            )
              break;
          }
          return;
        }
        if (identifier.test(n.type)) words.add(n.text);
        if (callType.test(n.type)) {
          const c = callInfo(n);
          ctx.calls.push({ s, node: n, c });
          if (
            /^(?:import|require|importlib\.import_module|__import__)$/.test(
              c.name,
            )
          ) {
            const spec = literal(c.args[0]),
              target = spec && importedModule(ctx, spec);
            if (target)
              addEdge(s, target.mod, "dynamic-import", span(ctx.file, n, s.id));
          }
          if (c.fn) reference(c.fn, "call");
          for (const arg of c.args)
            if (identifier.test(arg.type) || memberType.test(arg.type))
              reference(arg, "callback-or-argument");
          if (c.fn && /subscript|element_access/.test(c.fn.type))
            gap(
              s,
              "dynamic-dispatch",
              `Computed call ${c.fn.text.slice(0, 120)}`,
              span(ctx.file, n, s.id),
            );
        }
        if (stringType.test(n.type)) {
          // Template interpolations are code; quoted contents are not parsed as code.
          for (const c of children(n))
            if (/interpolation|substitution/.test(c.type)) visit(c, n);
          return;
        }
        if (
          memberType.test(n.type) ||
          /subscript|element_access_expression/.test(n.type)
        ) {
          const env =
            n.text.match(
              /^(?:process\.env\.|import\.meta\.env\.)([A-Z][A-Z0-9_]+)$/,
            ) ||
            n.text.match(
              /^(?:process\.env|os\.environ|ENV)\[\s*['"]([A-Z][A-Z0-9_]+)['"]\s*\]$/,
            );
          if (env) addFact(s, "env", env[1], span(ctx.file, n, s.id));
          if (memberType.test(n.type)) reference(n);
        }
        if (
          identifier.test(n.type) &&
          !/(?:import|parameter|declarator|declaration|specifier|property|attribute|field|assignment|pair)/.test(
            parent?.type || "",
          )
        )
          reference(n);
        if (/^jsx_(?:opening|self_closing)_element$/.test(n.type)) {
          const tag = child(n, "name");
          if (tag) reference(tag, "call");
        }
        // Python schema mappings are recognized in actual class declarations, not strings.
        if (
          n.type === "assignment" &&
          child(n, "left")?.text === "__tablename__"
        ) {
          const v = literal(child(n, "right"));
          if (v) addFact(s, "table", v, span(ctx.file, n, s.id));
        }
        if (
          n.type === "class_definition" &&
          /\bmodels\.Model\b/.test(child(n, "superclasses")?.text || "")
        )
          addFact(s, "table", nameOf(n), span(ctx.file, n, s.id));
        if (
          n.type === "assignment_expression" &&
          js(ctx.file) &&
          /^(?:module\.exports|exports\.\w+)$/.test(
            child(n, "left")?.text || "",
          )
        ) {
          const rhs = child(n, "right");
          if (rhs && identifier.test(rhs.type)) reference(rhs, "export");
        }
        for (const c of children(n)) visit(c, n);
      }
      visit(node);
      s.terms = [...words];
    }
  }

  function entryModule(ctx, kind, source, expose = false) {
    if (!ctx) return;
    addEntry(ctx.mod, kind, source || symSpan(ctx.mod));
    if (expose) {
      const exportNames = (m, seen = new Set()) => {
        if (seen.has(m.file)) return [];
        seen.add(m.file);
        return [
          ...m.exports.keys(),
          ...(m.starExports || []).flatMap((t) =>
            exportNames(t, seen).filter((n) => n !== "default"),
          ),
        ];
      };
      for (const name of stable(exportNames(ctx))) {
        const exported = exportedSymbol(ctx, name);
        if (exported)
          addEntry(exported, `${kind}-export`, source || symSpan(exported));
      }
      if (!js(ctx.file))
        for (const s of ctx.local.values())
          if (!s.name.startsWith("_") && ["function", "class"].includes(s.kind))
            addEntry(s, `${kind}-export`, source || symSpan(s));
    }
  }
  function configSpan(file, needle) {
    const text = textOf(file) || "",
      line = text.split("\n").findIndex((l) => l.includes(needle));
    return {
      file,
      startLine: Math.max(1, line + 1),
      endLine: Math.max(1, line + 1),
      symbol: "",
    };
  }
  function missingEntry(unit, file, declared) {
    const source = configSpan(file, declared);
    coverage.entryGaps.push({ unit, declared, source });
    unresolved.push({
      kind: "unresolved-entry",
      detail: `Configured launch/export could not be resolved: ${declared}`,
      source,
    });
  }
  function commandEntries(command, dir, file) {
    if (!command) return;
    // Only actual runtime invocations, not paths printed or mentioned by arbitrary commands.
    const normalized = String(command)
      .replace(/^\s*(?:CMD|ENTRYPOINT)\s+/i, " ")
      .replace(/^[\w-]+:\s+/, " ")
      .replace(/["'\[\],]/g, " ");
    for (const segment of normalized.split(/&&|;|\|\|/)) {
      const m = segment.match(
        /(?:^|\s)(?:node|nodejs|tsx|ts-node|bun(?:\s+run)?|deno\s+run|python(?:3(?:\.\d+)?)?|ruby|go\s+run)\s+(?:--?[^ ]+\s+)*((?:\.\.?\/)?[\w./@-]+\.(?:[cm]?[jt]sx?|py|go|rs|rb|cs|java|c|h))(?=$|\s)/,
      );
      if (!m || /^(?:\s*echo|\s*printf)\b/.test(segment)) continue;
      const target = resolvePath(posix.join(dir, m[1]));
      if (target) entryModule(target, "launch-command", configSpan(file, m[1]));
      else missingEntry(dir, file, m[1]);
    }
    for (const m of String(command).matchAll(
      /(?:uvicorn|gunicorn|hypercorn|flask\s+--app|celery\s+-A)\s+([\w.]+)(?::([\w.]+))?/g,
    )) {
      const target = resolvePath(posix.join(dir, m[1].replaceAll(".", "/")));
      if (target) {
        entryModule(target, "launch-module", configSpan(file, m[1]));
        const exp = target.local.get(m[2]);
        if (exp) addEntry(exp, "launch-symbol", configSpan(file, m[1]));
        else if (m[2]) missingEntry(dir, file, `${m[1]}:${m[2]}`);
      } else missingEntry(dir, file, m[1]);
    }
  }
  const runtimeCommands =
    /^(?:start|serve|dev|worker|preview|cli|run|web)(?::|$)/;
  for (const unit of units) {
    const prefix = unit.path === "." ? "" : `${unit.path}/`,
      own = [...modules.values()].filter((m) => m.mod.unit === unit.path),
      file = `${prefix}package.json`,
      pkg = parseJson(textOf(file));
    for (const p of packageEntries(pkg.bin)) {
      const target = resolvePath(posix.join(unit.path, p));
      if (target) entryModule(target, "package-bin", configSpan(file, p));
      else missingEntry(unit.path, file, p);
    }
    for (const p of stable([
      ...packageEntries(pkg.exports),
      ...[pkg.main, pkg.module].filter(Boolean),
    ])) {
      const target = resolvePath(posix.join(unit.path, p));
      if (target)
        entryModule(target, "package-export", configSpan(file, p), true);
      else missingEntry(unit.path, file, p);
    }
    // npm defaults to index.js only for packages intended for import, not private workspace shells.
    if (
      pkg.name &&
      !pkg.private &&
      !pkg.workspaces &&
      !pkg.exports &&
      !pkg.main &&
      !pkg.bin
    )
      entryModule(
        resolvePath(`${prefix}index.js`),
        "package-default",
        configSpan(file, "name"),
        true,
      );
    for (const [key, cmd] of Object.entries(pkg.scripts || {}))
      if (runtimeCommands.test(key)) commandEntries(cmd, unit.path, file);
    const pyproject = allFiles.has(`${prefix}pyproject.toml`)
      ? textOf(`${prefix}pyproject.toml`)
      : null;
    if (pyproject) {
      let section = "";
      for (const line of pyproject.split("\n")) {
        const header = line.match(/^\s*\[([^\]]+)\]/);
        if (header) section = header[1];
        if (/^(?:project\.scripts|tool\.poetry\.scripts)$/.test(section)) {
          const m = line.match(/=\s*['"]([\w.]+):([\w.]+)['"]/);
          if (m) {
            const target =
              resolvePath(posix.join(unit.path, m[1].replaceAll(".", "/"))) ||
              resolvePath(
                posix.join(unit.path, "src", m[1].replaceAll(".", "/")),
              );
            if (target) {
              entryModule(
                target,
                "python-console-script",
                configSpan(`${prefix}pyproject.toml`, m[0]),
              );
              const s = target.local.get(m[2]);
              if (s)
                addEntry(
                  s,
                  "python-console-symbol",
                  configSpan(`${prefix}pyproject.toml`, m[0]),
                );
              else
                missingEntry(
                  unit.path,
                  `${prefix}pyproject.toml`,
                  `${m[1]}:${m[2]}`,
                );
            } else
              missingEntry(
                unit.path,
                `${prefix}pyproject.toml`,
                `${m[1]}:${m[2]}`,
              );
          }
        }
      }
    }
    for (const file of files.filter(
      (f) =>
        ownerOf(f, units) === unit.path &&
        !aux.test(f) &&
        /(^|\/)(?:Dockerfile|Containerfile|Procfile)(?:\.[^/]*)?$/.test(f),
    )) {
      const text = textOf(file) || "";
      for (const line of text.split("\n"))
        if (/^(?:\s*(?:CMD|ENTRYPOINT)\s|[\w-]+:\s)/i.test(line))
          commandEntries(line, unit.path, file);
    }
    const explicitLaunch =
      coverage.entryGaps.some((gap) => gap.unit === unit.path) ||
      entries.some(
        (entry) =>
          symBy.get(entry.target)?.unit === unit.path &&
          /^(?:package-bin|package-export|launch-command|launch-module|launch-symbol|python-console-script|python-console-symbol)$/.test(
            entry.kind,
          ),
      );
    const deps = new Set(
      [
        ...Object.keys(pkg.dependencies || {}),
        ...Object.keys(pkg.devDependencies || {}),
        ...(unit.deps || []),
      ].map((d) => d.toLowerCase()),
    );
    const djangoModules = new Set();
    const djangoApps = new Set();
    if (deps.has("django"))
      for (const config of own.filter((m) =>
        /(^|\/)settings(?:\/[^/]+)?\.py$/.test(m.file),
      )) {
        const url = literal(config.initializers?.get("ROOT_URLCONF"));
        if (url) djangoModules.add(url.replaceAll(".", "/"));
        const installed = config.initializers?.get("INSTALLED_APPS");
        for (const item of children(installed)) {
          const name = literal(item);
          if (name && !name.startsWith("django."))
            djangoApps.add(
              name.replace(/\.apps\.\w+$/, "").replaceAll(".", "/"),
            );
        }
      }
    for (const ctx of own) {
      const rel = ctx.file.slice(prefix.length),
        ext = fileExt(ctx.file);
      if (ctx.schema) {
        if (
          /(?:^|\/)(?:schema\.sql|schema\.prisma|migrations\/|proto\/|protos\/)/.test(
            rel,
          ) ||
          (ext === "proto" && deps.has("grpc"))
        )
          entryModule(ctx, "schema-declaration");
        continue;
      }
      if (
        js(ctx.file) &&
        deps.has("next") &&
        /^(?:src\/)?(?:app\/(?:.*\/)?(?:page|layout|route|loading|error|not-found)\.[jt]sx?|pages\/.*\.[jt]sx?)$/.test(
          rel,
        )
      ) {
        entryModule(ctx, "next-file-convention", undefined, true);
        if (/(?:^|\/)route\.[jt]sx?$/.test(rel)) {
          const route =
            "/" +
            rel
              .replace(/^(?:src\/)?app\//, "")
              .replace(/(?:^|\/)route\.[jt]sx?$/, "")
              .split("/")
              .filter((part) => part && !/^\(.+\)$/.test(part))
              .join("/");
          for (const method of [
            "GET",
            "POST",
            "PATCH",
            "PUT",
            "DELETE",
            "HEAD",
            "OPTIONS",
          ]) {
            const handler = exportedSymbol(ctx, method);
            if (handler)
              addFact(handler, "route", `${method} ${route}`, symSpan(handler));
          }
        }
      }
      if (
        js(ctx.file) &&
        ["@remix-run/react", "@sveltejs/kit", "nuxt", "astro"].some((d) =>
          deps.has(d),
        ) &&
        /^(?:src\/|app\/)?(?:pages|routes)\/.*\.[jt]sx?$/.test(rel)
      )
        entryModule(ctx, "framework-file-convention", undefined, true);
      if (
        !explicitLaunch &&
        js(ctx.file) &&
        /^(?:src\/)?(?:main|index)\.[jt]sx?$/.test(rel) &&
        ctx.calls.some(({ c }) =>
          /^(?:createRoot|hydrateRoot|ReactDOM\.render|bootstrapApplication)$/.test(
            c.name,
          ),
        )
      )
        entryModule(ctx, "frontend-bootstrap");
      if (
        !explicitLaunch &&
        ext === "py" &&
        /(^|\/)(?:main|app|server|worker|wsgi|asgi|__main__|manage)\.py$/.test(
          rel,
        )
      ) {
        if (
          [...ctx.initializers].some(
            ([name]) =>
              routeFramework.test(provenance(ctx, name)) ||
              messaging.test(provenance(ctx, name)),
          ) ||
          ctx.top.namedChildren.some(
            (n) =>
              n.type === "if_statement" &&
              /__name__\s*==\s*['"]__main__['"]/.test(
                child(n, "condition")?.text || "",
              ),
          ) ||
          rel.endsWith("/__main__.py")
        )
          entryModule(ctx, "python-bootstrap");
      }
      if (ext === "py" && deps.has("django")) {
        const moduleName = rel.replace(/\.py$/, "").replace(/^src\//, "");
        if (djangoModules.has(moduleName))
          entryModule(ctx, "django-root-urlconf");
        if (
          [...djangoApps].some(
            (app) =>
              moduleName === `${app}/models` ||
              moduleName.startsWith(`${app}/models/`),
          )
        ) {
          entryModule(ctx, "django-installed-app");
          for (const s of ctx.local.values())
            if (s.kind === "class") addEntry(s, "django-model");
        }
      }
      if (
        !explicitLaunch &&
        ext === "py" &&
        ctx.file.endsWith(".py") &&
        ctx.top.namedChildren.some(
          (n) =>
            n.type === "if_statement" &&
            /__name__\s*==\s*['"]__main__['"]/.test(
              child(n, "condition")?.text || "",
            ),
        )
      )
        entryModule(ctx, "python-main-guard");
      if (
        !explicitLaunch &&
        ((ext === "go" &&
          ctx.top.namedChildren.some(
            (n) => n.type === "package_clause" && /\bmain\b/.test(n.text),
          )) ||
          ext === "rs" ||
          ext === "c")
      ) {
        const main = ctx.local.get("main");
        if (main) {
          entryModule(ctx, "language-main");
          addEntry(main, "language-main-symbol");
        }
      }
      if (
        ext === "rs" &&
        rel === "src/lib.rs" &&
        unit.manifests?.includes("Cargo.toml")
      ) {
        entryModule(ctx, "cargo-library");
        for (const { node, s } of ctx.symbols)
          if (/^pub\b/.test(node.text)) addEntry(s, "cargo-public-export");
      }
      if (
        !explicitLaunch &&
        ext === "cs" &&
        ctx.top.namedChildren.some((n) => n.type === "global_statement")
      )
        entryModule(ctx, "dotnet-top-level");
      if (
        ext === "rb" &&
        /^(?:config\/routes\.rb|config\/application\.rb|db\/schema\.rb)$/.test(
          rel,
        ) &&
        deps.has("rails")
      )
        entryModule(ctx, "rails-convention");
      if (
        !explicitLaunch &&
        js(ctx.file) &&
        ctx.calls.some(
          ({ s, c }) =>
            s.parent === ctx.mod.id &&
            s.kind !== "function" &&
            /^(?:listen|serve)$/.test(c.method) &&
            (routeFramework.test(provenance(ctx, c.receiver?.text || c.name)) ||
              nodeHttp.test(provenance(ctx, c.receiver?.text || c.name))),
        )
      )
        entryModule(ctx, "server-bootstrap");
      if (!explicitLaunch && js(ctx.file) && textOf(ctx.file)?.startsWith("#!"))
        entryModule(ctx, "shebang-executable");
    }
  }

  for (const ctx of modules.values())
    if (
      entries.some(
        (entry) =>
          entry.target === ctx.mod.id &&
          /^(?:launch-command|python-main-guard)$/.test(entry.kind),
      )
    ) {
      for (const { s } of ctx.symbols)
        if (s.mainGuard) addEdge(ctx.mod, s, "main-guard", symSpan(s));
    }

  // Registration is distinct from declaration. Router callbacks are activated by a concrete mount;
  // decorators in Python act at import time but an unmounted APIRouter is not an exposed endpoint.
  function reach() {
    const outgoing = new Map();
    for (const e of edges) {
      if (!outgoing.has(e.source)) outgoing.set(e.source, []);
      outgoing.get(e.source).push(e.target);
    }
    const traverse = (queue) => {
      const seen = new Set();
      for (let i = 0; i < queue.length; i++) {
        const id = queue[i];
        if (seen.has(id)) continue;
        seen.add(id);
        for (const t of outgoing.get(id) || []) queue.push(t);
      }
      return seen;
    };
    const seen = traverse(entries.map((e) => e.target));
    const configured = traverse(
      entries.filter((e) => !e.inferred).map((e) => e.target),
    );
    for (const s of symbols) {
      s.reachable = seen.has(s.id);
      s.reachability = configured.has(s.id)
        ? "configured-entry"
        : seen.has(s.id)
          ? "inferred-entry-candidate"
          : "unrooted";
    }
  }
  reach();
  // Argument provenance propagates concrete framework/client allocations across resolved calls.
  // Only reached callers contribute; conflicting provenance stays unresolved.
  for (let pass = 0; pass < symbols.length; pass++) {
    let changed = false;
    for (const ctx of modules.values())
      for (const { s, c } of ctx.calls || []) {
        if (!s.reachable || !c.fn) continue;
        const target = resolveReference(ctx, c.fn.text, new Set(), s);
        if (target?.kind !== "function") continue;
        for (const [i, name] of (target.paramNames || []).entries()) {
          if (!c.args[i]) continue;
          const prov = provenance(ctx, c.args[i].text, new Set(), s);
          if (!prov) continue;
          const key = `${target.id}:${name}`;
          if (!parameterProvenance.has(key))
            parameterProvenance.set(key, new Set());
          const values = parameterProvenance.get(key);
          if (!values.has(prov)) {
            values.add(prov);
            changed = true;
          }
        }
      }
    if (!changed) break;
  }
  for (const ctx of modules.values())
    for (const { s, node, c } of ctx.calls || []) factCall(ctx, s, node, c);
  // Mounts bind an actual router object to a reachable receiver, including its path prefix.
  const mounted = new Map();
  for (const ctx of modules.values())
    for (const { s, c, node } of ctx.calls || [])
      if (
        s.reachable &&
        /^(?:use|register|include_router|mount|add_router)$/.test(c.method) &&
        routeFramework.test(
          provenance(ctx, c.receiver?.text || c.name, new Set(), s),
        )
      )
        for (const arg of c.args) {
          if (
            !arg ||
            (!identifier.test(arg.type) && !memberType.test(arg.type))
          )
            continue;
          const ref = resolveReference(ctx, arg.text, new Set(), s);
          if (!ref) continue;
          const prefix =
            literal(c.args[0]) ||
            c.args
              .map(
                (a) =>
                  propString(a, "prefix") ||
                  (a.type === "keyword_argument" &&
                  child(a, "name")?.text === "prefix"
                    ? literal(child(a, "value"))
                    : null),
              )
              .find(Boolean) ||
            "";
          const receiver = resolveReference(
            ctx,
            c.receiver?.text || "",
            new Set(),
            s,
          );
          const receiverInit = scopedBinding(
            ctx,
            c.receiver?.text || "",
            s,
          ).initializer;
          const requiresParentMount = /\b(?:Router|APIRouter)$/.test(
            receiverInit ? callInfo(receiverInit).name : "",
          );
          const at = span(ctx.file, node, s.id);
          if (!mounted.has(ref.id)) mounted.set(ref.id, []);
          mounted.get(ref.id).push({
            prefix,
            receiver: receiver?.id,
            requiresParentMount,
            source: at,
          });
          addEdge(s, ref, "registers", at);
        }
  function mountPaths(target, visited = new Set()) {
    if (!target || visited.has(target)) return [];
    const selected = mounted.get(target) || [];
    return selected.flatMap((mount) => {
      const parents = mountPaths(mount.receiver, new Set([...visited, target]));
      if (mount.requiresParentMount && !parents.length) return [];
      return (parents.length ? parents : [{ prefix: "", evidence: [] }]).map(
        (parent) => ({
          prefix: `${parent.prefix}/${mount.prefix}`
            .replace(/\/+/g, "/")
            .replace(/\/$/, ""),
          evidence: [...parent.evidence, mount.source],
        }),
      );
    });
  }

  // Core Node servers have no framework registration DSL. Interpret only predicates
  // on the actual request received by an active createServer callback.
  function coreHttpRoutes() {
    for (const ctx of modules.values()) {
      for (const { s, c, node } of ctx.calls || []) {
        if (
          !s.reachable ||
          c.method !== "createServer" ||
          !nodeHttp.test(
            provenance(ctx, c.receiver?.text || c.name, new Set(), s),
          )
        )
          continue;
        const listeners = ctx.calls.filter(
          ({ s: caller, c: listen }) =>
            caller.reachable &&
            listen.method === "listen" &&
            (resolveReference(
              ctx,
              listen.receiver?.text || "",
              new Set(),
              caller,
            )?.id === s.id ||
              (caller.id === s.id && listen.receiver?.text === node.text)),
        );
        if (!listeners.length) continue;
        const at = span(ctx.file, node, s.id),
          listenerSpan = span(ctx.file, listeners[0].node, listeners[0].s.id);
        let handler = c.args.find((arg) => callable.test(arg.type)),
          owner = ctx,
          handlerSymbol = s;
        if (!handler) {
          for (const arg of c.args) {
            const target = resolveReference(ctx, arg.text, new Set(), s);
            if (target?.kind !== "function") continue;
            const targetModule = modules.get(target.file),
              item = targetModule?.symbols.find(
                (entry) => entry.s.id === target.id,
              );
            if (!item) continue;
            handler =
              child(item.node, "value", "definition", "declaration") ||
              item.node;
            owner = targetModule;
            handlerSymbol = target;
            addEdge(s, target, "registers", at);
            break;
          }
        }
        const request =
          children(child(handler, "parameters"))[0]?.text ||
          child(handler, "parameter")?.text;
        const body = child(handler, "body");
        if (!request || !body) {
          gap(
            s,
            "unresolved-http-dispatch",
            "Active HTTP server handler is not statically resolved",
            at,
          );
          continue;
        }
        const urlNames = new Set([`${request}.url`]),
          methodNames = new Set([`${request}.method`]);
        const identifyAlias = (n) => {
          if (n.type !== "variable_declarator") return;
          const name = child(n, "name")?.text;
          let value = unparen(child(n, "value"));
          if (
            value?.type === "binary_expression" &&
            /^(?:\|\||\?\?)$/.test(child(value, "operator")?.text || "")
          )
            value = unparen(child(value, "left"));
          if (urlNames.has(value?.text)) urlNames.add(name);
          if (methodNames.has(value?.text)) methodNames.add(name);
        };
        const predicate = (n) => {
          n = unparen(n);
          if (!n) return {};
          if (n.type === "binary_expression") {
            const operator = child(n, "operator")?.text,
              left = unparen(child(n, "left")),
              right = unparen(child(n, "right"));
            if (operator === "&&") {
              const a = predicate(left),
                b = predicate(right);
              if ((a.path && b.path) || (a.verb && b.verb))
                return { ambiguous: true };
              return {
                ...a,
                ...b,
                conditional: Boolean(a.conditional || b.conditional),
                ambiguous: Boolean(a.ambiguous || b.ambiguous),
              };
            }
            if (/^(?:===|==)$/.test(operator || "")) {
              for (const [value, expected] of [
                [left, right],
                [right, left],
              ]) {
                const constant = literal(expected);
                if (urlNames.has(value?.text))
                  return constant?.startsWith("/")
                    ? { path: constant, match: "exact" }
                    : { ambiguous: true };
                if (methodNames.has(value?.text))
                  return /^[A-Z]+$/.test(constant || "")
                    ? { verb: constant }
                    : { ambiguous: true };
              }
            }
          }
          if (callType.test(n.type)) {
            const condition = callInfo(n);
            if (
              condition.method === "startsWith" &&
              urlNames.has(condition.receiver?.text)
            ) {
              const value = literal(condition.args[0]);
              return value?.startsWith("/")
                ? { path: value, match: "prefix" }
                : { ambiguous: true };
            }
          }
          if (
            [...urlNames, ...methodNames].some((name) => n.text.includes(name))
          )
            return { ambiguous: true };
          return { conditional: true };
        };
        let matched = 0;
        function inspect(n) {
          if (
            !n ||
            comment.test(n.type) ||
            stringType.test(n.type) ||
            (n !== body && callable.test(n.type))
          )
            return;
          identifyAlias(n);
          if (n.type === "if_statement") {
            const condition = child(n, "condition"),
              result = truth(condition);
            if (result !== null) {
              inspect(child(n, result ? "consequence" : "alternative"));
              return;
            }
            const found = predicate(condition);
            const evidence = span(owner.file, condition, handlerSymbol.id);
            if (found.ambiguous)
              gap(
                handlerSymbol,
                "unresolved-http-dispatch",
                "Mixed or dynamically determined request predicate",
                evidence,
              );
            else if (found.path) {
              const value = `${found.verb || "ANY"} ${found.path}${found.match === "prefix" ? " [prefix]" : ""}`;
              addFact(handlerSymbol, "route", value, evidence, {
                match: found.match,
                conditional: Boolean(found.conditional),
                evidence: [evidence, at, listenerSpan],
              });
              matched++;
            }
          }
          if (
            n.type === "switch_statement" &&
            [...urlNames, ...methodNames].some((name) => n.text.includes(name))
          ) {
            gap(
              handlerSymbol,
              "unresolved-http-dispatch",
              "Request dispatch switch is not statically resolved",
              span(owner.file, n, handlerSymbol.id),
            );
          }
          for (const part of children(n)) {
            inspect(part);
            if (
              /^(?:statement_block|block)$/.test(n.type) &&
              /^(?:return_statement|throw_statement)$/.test(part.type)
            )
              break;
          }
        }
        inspect(body);
        if (!matched)
          gap(
            handlerSymbol,
            "unresolved-http-dispatch",
            "Active HTTP handler has no statically resolved path predicates",
            at,
          );
      }
    }
  }
  coreHttpRoutes();
  for (const r of routeCandidates) {
    const ref = resolveReference(r.ctx, r.receiver, new Set(), r.s);
    const init = scopedBinding(r.ctx, r.receiver, r.s).initializer;
    const initializer = init && callInfo(init);
    const isRouter =
      /\b(?:Router|APIRouter)$/.test(initializer?.name || "") ||
      /:(?:Router|APIRouter)$/.test(r.prov);
    const paths = mountPaths(ref?.id).concat(mountPaths(r.ctx.mod.id));
    if (isRouter && !paths.length) {
      if (
        r.s.reachable ||
        (r.ctx.mod.reachable && r.node.parent?.type === "decorator")
      ) {
        const owner = r.s.reachable ? r.s : r.ctx.mod;
        gap(
          owner,
          "unmounted-router",
          `${r.receiver} registration has no static mount`,
          { ...r.at, symbol: owner.id },
        );
      }
      continue;
    }
    if (r.node.parent?.type === "decorator" && r.ctx.mod.reachable)
      addEdge(r.ctx.mod, r.s, "decorator-registration", r.at);
    const [verb, ...segments] = r.value.split(" ");
    for (const registration of paths.length
      ? paths
      : [{ prefix: "", evidence: [] }]) {
      const route = `${registration.prefix}/${segments.join(" ")}`.replace(
        /\/+/g,
        "/",
      );
      addFact(r.s, "route", `${verb} ${route}`, r.at, {
        evidence: [r.at, ...registration.evidence],
      });
    }
  }
  reach();
  // Conventional model modules in a running SQLAlchemy app require explicit import; declarations
  // remain indexed but do not become facts of that app simply because the file exists.
  for (const f of allFacts)
    if (
      symBy.get(f.source.symbol)?.reachable &&
      !facts.some((old) => old.id === f.id)
    )
      facts.push({
        ...f,
        inferred:
          symBy.get(f.source.symbol).reachability ===
          "inferred-entry-candidate",
      });
  for (const u of allUnresolved)
    if (
      symBy.get(u.source.symbol)?.reachable &&
      !unresolved.some(
        (old) =>
          old.kind === u.kind &&
          old.detail === u.detail &&
          old.source.file === u.source.file &&
          old.source.startLine === u.source.startLine,
      )
    )
      unresolved.push(u);
  for (const ctx of modules.values())
    if (ctx.mod.reachable && !ctx.schema)
      for (const b of ctx.imports.values())
        if (!b.target && /^(?:\.|@\/|~\/)/.test(b.spec)) {
          const s = ctx.mod;
          const u = {
            kind: "unresolved-local-import",
            detail: b.spec,
            source: symSpan(s),
          };
          if (
            !unresolved.some(
              (x) => x.detail === u.detail && x.source.file === u.source.file,
            )
          )
            unresolved.push(u);
        }
  coverage.reachable = symbols.filter((s) => s.reachable).length;
  coverage.inferredEntries = entries.filter((entry) => entry.inferred).length;
  coverage.unrooted = [...modules.values()]
    .filter((m) => !m.mod.reachable)
    .map((m) => m.file);
  coverage.unresolved = unresolved.length;
  return { entries, symbols, edges, facts, coverage, unresolved };
}
