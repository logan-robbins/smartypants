import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const web = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), "web");

// `git ls-tree -r 23e3fa3 web/`: the canvas frontend the explainer mechanics sit behind,
// plus two approved app.js changes: the fix that clears a stale empty message after a failed poll,
// and the Remove action Logan asked for (a Remove button beside Center, Delete/Backspace, Cmd+Z undo).
// The mechanics that find code, build the diagram and write the blurbs change; this does not.
const FROZEN = {
  "app.css": "7e8abe5db234ff50da243f32dd26fe7ee5ec153a",
  "app.js": "567701e80807e064e43ab14c6d785e0d0d9df214",
  "history.cjs": "f0546edc70993ce8bf6160d2bd9705364df9885b",
  "index.html": "b6bb47295dfd94c22f2a5a29455e4fc4b5d81952",
  "route.cjs": "ebf4207f47c25bc32b839a5a9644a2f02d979fb9",
  "scene.cjs": "e3ea0e5fc1dbf63935d15bc74fbc5e1fac261215",
  "space.cjs": "3f0eb8167128d06292911220540ed9970ebd8315",
};

function blobId(bytes) {
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

test("web/ is byte-identical to the approved canvas", () => {
  assert.deepEqual(fs.readdirSync(web).sort(), Object.keys(FROZEN).sort());
  for (const [file, id] of Object.entries(FROZEN)) assert.equal(blobId(fs.readFileSync(path.join(web, file))), id, `web/${file} changed`);
});
