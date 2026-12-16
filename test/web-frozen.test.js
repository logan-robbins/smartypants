import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const web = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), "web");

// `git ls-tree -r 23e3fa3 web/`: the canvas frontend the explainer mechanics sit behind,
// plus approved changes: the fix that clears a stale empty message after a failed poll,
// the Remove action Logan asked for (a Remove button beside Center, Delete/Backspace, Cmd+Z undo),
// and the flow steps Logan approved for that feature only: a small "#1"/"#1.2" badge in each box's upper
// right corner (app.js nodeSvg + one app.css rule) and step-ordered placement (scene.cjs: boxes in a row,
// the flow layout's roots, and the parts inside a box as one wrapped run, follow the numbered steps).
// The mechanics that find code, build the diagram and write the blurbs change; this does not.
const FROZEN = {
  "app.css": "c31f16188510caaec755c1a8da48c4e69281e283",
  "app.js": "cb485e366e087a8592b0ed19fbd173f88e1edecc",
  "history.cjs": "f0546edc70993ce8bf6160d2bd9705364df9885b",
  "index.html": "b6bb47295dfd94c22f2a5a29455e4fc4b5d81952",
  "route.cjs": "ebf4207f47c25bc32b839a5a9644a2f02d979fb9",
  "scene.cjs": "ca59defa69dc7360d2931ca9401674d14385dc94",
  "space.cjs": "3f0eb8167128d06292911220540ed9970ebd8315",
};

function blobId(bytes) {
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

test("web/ is byte-identical to the approved canvas", () => {
  assert.deepEqual(fs.readdirSync(web).sort(), Object.keys(FROZEN).sort());
  for (const [file, id] of Object.entries(FROZEN)) assert.equal(blobId(fs.readFileSync(path.join(web, file))), id, `web/${file} changed`);
});
