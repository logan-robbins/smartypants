/**
 * What the explainer may read: source code inside the configured `include`
 * paths, and infrastructure code (Helm, Dockerfiles, compose, k8s, Terraform)
 * anywhere in the project. Tests, fixtures, benchmarks, docs, scripts,
 * examples and every other auxiliary file never reach a model or a link.
 *
 * Manifests are read locally to find entry points (console scripts, bins) but
 * are never sent to a model: they are neither source nor infrastructure.
 */
import { lookupConfig } from "./config.js";
import { captureSnapshot } from "./replay.js";
import { isAux, isInfraFile, isManifest, isSourceFile, isTestFile, listProjectFiles, scanProject } from "./scan.js";

/** Directory names that hold tooling around the system, not the system. */
const TOOLING_SEGMENT = /^(?:scripts?|tools?|tooling|bench|benchmarks?|benches|eval|evals|hack|devtools?)$/i;

/** A test, doc, benchmark, script, example or other file that is not part of the running system. */
export function isAuxiliary(file) {
  return isAux(file) || isTestFile(file) || file.split("/").slice(0, -1).some((part) => TOOLING_SEGMENT.test(part)) || /\.(?:md|mdx|rst|txt|adoc)$/i.test(file);
}

function included(file, include) {
  return !include || include.some((dir) => file === dir || file.startsWith(`${dir}/`));
}

/**
 * The explainer's file sets for a project.
 * source: source files in `include` (the whole project without it).
 * infra: infrastructure files anywhere in the project.
 * manifests: package manifests, read locally for entry points only.
 */
export function explainScope(root, files = listProjectFiles(root)) {
  const include = lookupConfig(root)?.include || null;
  const kept = files.filter((file) => !isAuxiliary(file));
  const source = kept.filter((file) => isSourceFile(file) && included(file, include));
  const sourceSet = new Set(source);
  const infra = kept.filter((file) => !sourceSet.has(file) && !isManifest(file) && isInfraFile(file));
  const manifests = kept.filter((file) => isManifest(file));
  return { source, infra, manifests, include };
}

/** May this file's content reach a model or a link? */
export function inExplainScope(scope, file) {
  return scope.source.includes(file) || scope.infra.includes(file);
}

/**
 * The project as the explainer sees it: a snapshot of exactly the source and
 * infrastructure files (the only text a prompt can contain), and the semantic
 * index over them, with manifests added so console scripts and bins resolve.
 * A `previous` load of the same unchanged snapshot lends its index.
 */
export function loadExplainSource(root, previous = null) {
  const scope = explainScope(root);
  if (!scope.source.length) throw new Error(`no source files in the explainer's scope under ${root} (include: ${JSON.stringify(scope.include)})`);
  const snapshot = captureSnapshot(root, [...scope.source, ...scope.infra]);
  const semantic = previous?.snapshot.id === snapshot.id
    ? previous.semantic
    : scanProject(root, { files: [...scope.source, ...scope.infra, ...scope.manifests] }).semantic;
  return { scope, snapshot, semantic };
}
