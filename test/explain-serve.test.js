import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { fakeExplainClaude, shopProject } from "./helpers.js";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AUX_MARKERS = ["TEST_MARKER", "FIXTURE_MARKER", "DOCS_MARKER", "README_MARKER", "SCRIPT_MARKER", "BENCH_MARKER"];

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function poll(url) {
  for (let i = 0; i < 100; i++) {
    const res = await fetch(url);
    if (res.status !== 202) return { status: res.status, body: await res.json() };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`still running: ${url}`);
}

test("the canvas server explains the top level and an opened capability through the claude CLI", async () => {
  const root = shopProject();
  const fake = fakeExplainClaude();
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(packageRoot, "bin/smartypants-serve.mjs")], {
    env: { ...process.env, SMARTPANTS_ROOT: root, SMARTPANTS_PORT: String(port), SMARTYPANTS_CLAUDE_BIN: fake.bin },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("server did not start")), 5000);
      child.stdout.on("data", (chunk) => { if (String(chunk).includes("Smartypants canvas")) { clearTimeout(timer); resolve(); } });
      child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`server exited ${code}`)); });
    });
    const page = await fetch(`http://127.0.0.1:${port}/explain.html`);
    assert.equal(page.status, 200);
    assert.equal((await page.text()).includes("explain.js"), true);

    const top = await poll(`http://127.0.0.1:${port}/explain.json?path=`);
    assert.equal(top.status, 200, JSON.stringify(top.body));
    assert.equal(top.body.root, root);
    assert.deepEqual(top.body.trail, ["Shop"]);
    assert.deepEqual(top.body.level.items[0].links, [{ file: "src/shop/cli.py", startLine: 7, endLine: 14 }]);

    const cap = await poll(`http://127.0.0.1:${port}/explain.json?path=${encodeURIComponent("place-order")}`);
    assert.equal(cap.status, 200, JSON.stringify(cap.body));
    assert.deepEqual(cap.body.trail, ["Shop", "An order gets placed and paid"]);
    assert.equal(cap.body.level.items[0].links[0].file, "src/shop/orders.py");
    assert.equal(fake.calls().length, 2);

    const again = await poll(`http://127.0.0.1:${port}/explain.json?path=place-order`);
    assert.equal(again.body.level.cached, true);
    assert.equal(fake.calls().length, 2, "a second open is served from the cache");

    const missing = await poll(`http://127.0.0.1:${port}/explain.json?path=nope`);
    assert.equal(missing.status, 500);
    assert.match(missing.body.error, /no part "nope"/);

    const [first, second] = fake.calls();
    assert.equal(first.input.includes("ORDER_ENGINE_MARKER"), false);
    assert.equal(second.input.includes("ORDER_ENGINE_MARKER"), true);
    for (const { input } of fake.calls()) for (const marker of AUX_MARKERS) assert.equal(input.includes(marker), false, marker);
  } finally {
    child.kill("SIGTERM");
  }
});

test("smartypants explain prints a level and its code links", () => {
  const root = shopProject();
  const fake = fakeExplainClaude();
  const run = spawnSync(process.execPath, [path.join(packageRoot, "bin/smartypants.mjs"), "explain", "place-order"], {
    env: { ...process.env, SMARTPANTS_ROOT: root, SMARTYPANTS_CLAUDE_BIN: fake.bin }, encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Shop > An order gets placed and paid/);
  assert.match(run.stdout, /\[check\] Check the order/);
  assert.match(run.stdout, /limit: At most 10/);
  assert.match(run.stdout, /code: src\/shop\/orders\.py:9-17/);
  assert.equal(fake.calls().length, 2);
});
