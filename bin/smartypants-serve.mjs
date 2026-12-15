#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { lookupConfig } from "../src/config.js";
import { canvasModel, loadDesign, placeNode, releaseNode, saveDesign } from "../src/model.js";
import { loadCatchup } from "../src/catchup.js";
import { createExplainer } from "../src/explain.js";
import { loadIntent, renderIntent, intentTokens } from "../src/intent.js";
import { toMermaid } from "../src/mermaid.js";
import { handleHook } from "../src/pipeline.js";
import { drain, enqueue } from "../src/queue.js";
import { loadStats } from "../src/stats.js";
import { startWatcher } from "../src/watch.js";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const webRoot = path.join(packageRoot, "web");
const rootEnv = process.env.SMARTYPANTS_ROOT || process.env.SMARTPANTS_ROOT;
const projectRoot = rootEnv ? path.resolve(rootEnv) : process.cwd();
const portFlag = process.argv.indexOf("--port");
// SMARTPANTS_* (sic) is the original spelling; both are read.
const askedPort = portFlag !== -1 ? process.argv[portFlag + 1] : process.env.SMARTYPANTS_PORT || process.env.SMARTPANTS_PORT;
if (askedPort != null && !(Number(askedPort) > 0 && Number(askedPort) < 65536)) {
  console.error(`smartypants: --port needs a number from 1 to 65535, got ${askedPort}`);
  process.exit(2);
}
let port = Number(askedPort || 4173);
const host = "127.0.0.1";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res, status, body, type) {
  res.writeHead(status, {
    "Content-Type": type,
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function safeFile(urlPath) {
  const decoded = decodeURIComponent(urlPath.split("?")[0]);
  const relative = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  const file = path.resolve(webRoot, relative);
  if (file !== webRoot && !file.startsWith(`${webRoot}${path.sep}`)) return null;
  return file;
}

/** Every write goes through the project queue, so the server and hook workers never race. */
function submit(event) {
  enqueue(projectRoot, event);
  return drain(projectRoot, (next) => handleHook({ cwd: projectRoot, event: next, timeoutMs: 120000 }));
}

function currentModel() {
  const design = loadDesign(projectRoot);
  const config = lookupConfig(projectRoot);
  return {
    ...canvasModel(design, config?.depth || design.floor),
    ...(design.level ? { level: design.level } : {}),
    ...(design.unmappedPositions ? { unmappedPositions: design.unmappedPositions } : {}),
  };
}

const JSON_TYPE = "application/json; charset=utf-8";
let pending = 0;

/**
 * Explanation levels open in the background: a request waits briefly (a cached
 * level answers at once), otherwise it gets 202 and polls the same URL.
 */
let explainer = null;
const explaining = new Map();
const EXPLAIN_WAIT_MS = 300;

function explainJob(ids) {
  const key = ids.join("/");
  let job = explaining.get(key);
  if (!job) {
    explainer ||= createExplainer(projectRoot);
    job = { state: "running", startedAt: Date.now() };
    job.promise = explainer.open(ids).then(
      (result) => Object.assign(job, { state: "done", result }),
      (error) => Object.assign(job, { state: "error", error: error instanceof Error ? error.message : String(error) }),
    );
    explaining.set(key, job);
  }
  return { key, job };
}

async function serveExplain(url, res) {
  const raw = new URL(url, "http://localhost").searchParams.get("path") || "";
  const ids = raw.split("/").filter(Boolean);
  let started;
  try {
    started = explainJob(ids);
  } catch (error) {
    send(res, 400, JSON.stringify({ state: "error", error: error.message }), JSON_TYPE);
    return;
  }
  const { key, job } = started;
  await Promise.race([job.promise, new Promise((resolve) => setTimeout(resolve, EXPLAIN_WAIT_MS))]);
  if (job.state === "running") {
    send(res, 202, JSON.stringify({ state: "running", path: ids, seconds: Math.round((Date.now() - job.startedAt) / 1000) }), JSON_TYPE);
    return;
  }
  // A finished job is answered once; the next open re-reads the cache, so an edit is seen.
  explaining.delete(key);
  if (job.state === "error") send(res, 500, JSON.stringify({ state: "error", path: ids, error: job.error }), JSON_TYPE);
  else send(res, 200, JSON.stringify({ state: "done", root: projectRoot, ...job.result }), JSON_TYPE);
}

const server = http.createServer((req, res) => {
  const url = req.url || "/";
  if (url.startsWith("/design.json")) {
    const catchup = loadCatchup(projectRoot);
    send(res, 200, JSON.stringify({ ...currentModel(), busy: pending > 0 || catchup?.state === "running", ...(catchup ? { catchup } : {}) }), JSON_TYPE);
    return;
  }
  if (url.startsWith("/explain.json")) {
    serveExplain(url, res).catch((error) => send(res, 500, JSON.stringify({ state: "error", error: error.message }), JSON_TYPE));
    return;
  }
  if (url.startsWith("/design.mmd")) {
    send(res, 200, toMermaid(currentModel()), "text/plain; charset=utf-8");
    return;
  }
  if (url.startsWith("/intent.json")) {
    const intent = loadIntent(projectRoot);
    send(res, 200, JSON.stringify({ text: renderIntent(intent), atoms: intent.atoms, tokens: intentTokens(intent) }), JSON_TYPE);
    return;
  }
  if (url.startsWith("/stats.json")) {
    send(res, 200, JSON.stringify(loadStats(projectRoot)), JSON_TYPE);
    return;
  }
  if (req.method === "POST" && url.startsWith("/catchup")) {
    pending += 1;
    submit({ type: "catchup" }).catch((error) => console.error(`smartypants: ${error.message}`)).finally(() => { pending -= 1; });
    send(res, 202, JSON.stringify({ ok: true }), JSON_TYPE);
    return;
  }
  if (req.method === "POST" && url.startsWith("/deeper")) {
    readBody(req)
      .then((raw) => {
        const body = JSON.parse(raw || "{}");
        const target = String(body.id || body.target || "").trim();
        if (!target) throw new Error("missing target");
        pending += 1;
        submit({ type: "deeper", target })
          .catch((error) => console.error(`smartypants: ${error.message}`))
          .finally(() => { pending -= 1; });
        send(res, 202, JSON.stringify({ ok: true, target }), JSON_TYPE);
      })
      .catch(() => send(res, 400, "Bad deeper request", "text/plain; charset=utf-8"));
    return;
  }
  if (req.method === "POST" && url.startsWith("/positions")) {
    readBody(req)
      .then((raw) => {
        const body = JSON.parse(raw || "{}");
        const moves = body.reset ? [] : Array.isArray(body.moves) ? body.moves : [body];
        let design = loadDesign(projectRoot);
        let changed = false;
        if (body.reset) {
          design = { ...design, nodes: design.nodes.map(({ x, y, ...node }) => node), unmappedPositions: [] };
          changed = true;
        }
        for (const move of moves) {
          const moved = move.unset ? releaseNode(design, move.id) : placeNode(design, move.id, Number(move.x), Number(move.y));
          design = moved.design;
          changed = changed || moved.changed;
        }
        if (changed) saveDesign(projectRoot, design);
        send(res, 200, JSON.stringify({ ok: true, changed }), "application/json; charset=utf-8");
      })
      .catch(() => send(res, 400, "Bad position", "text/plain; charset=utf-8"));
    return;
  }
  const file = safeFile(url);
  if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    send(res, 404, "Not found", "text/plain; charset=utf-8");
    return;
  }
  const ext = path.extname(file);
  send(res, 200, fs.readFileSync(file), TYPES[ext] || "application/octet-stream");
});

// A chosen port must be free; the default walks to the next free one so a
// second project's canvas does not collide with the first.
server.on("error", (error) => {
  if (error.code === "EADDRINUSE" && askedPort == null && port < 4173 + 20) {
    port += 1;
    server.listen(port, host);
    return;
  }
  console.error(error.code === "EADDRINUSE" ? `smartypants: port ${port} is in use; try --port <free port>` : `smartypants: ${error.message}`);
  process.exit(1);
});

server.listen(port, host);
server.on("listening", () => {
  console.log(`Smartypants canvas at http://${host}:${port}`);
  console.log(`Design root: ${projectRoot}`);
  const watch = lookupConfig(projectRoot)?.watch;
  if (watch) {
    startWatcher(projectRoot, watch, (text) => submit({ type: "user", text }));
    console.log(`Watching ${watch.host} ${watch.home ? "session home" : "session"}: ${watch.home || watch.session}`);
  }
});
