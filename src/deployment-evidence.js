import path from "node:path";
import { isMap, isSeq, LineCounter, parseAllDocuments } from "yaml";

// Bind effective inventory values to YAML syntax in the selected deployment files.
// A declaration establishes configuration; it cannot prove that a service ran.
export function deploymentFacts(infra, units, readFile) {
  const facts = new Map();
  const cache = new Map();
  function documents(file) {
    if (!cache.has(file)) {
      const lineCounter = new LineCounter();
      const docs = parseAllDocuments(readFile(file), { lineCounter, logLevel: "silent" });
      cache.set(file, { lineCounter, docs: docs.filter((doc) => !doc.errors.length) });
    }
    return cache.get(file);
  }
  function span(file, node) {
    const counter = documents(file).lineCounter;
    return { file, startLine: counter.linePos(node.range[0]).line,
      endLine: counter.linePos(Math.max(node.range[0], node.range[1] - 1)).line };
  }
  function emit(file, scope, subject, kind, value, nodes, unitPath) {
    if (!nodes.length || nodes.some((node) => !node?.range)) return;
    const id = JSON.stringify([scope, subject, kind, value]);
    const original = facts.get(id);
    const evidence = nodes.map((node) => span(file, node));
    if (original) {
      for (const s of evidence) if (!original.evidence.some((old) => old.file === file && old.startLine === s.startLine && old.endLine === s.endLine)) original.evidence.push(s);
      return;
    }
    const owner = units.filter((u) => u.path === "." || file.startsWith(u.path + "/")).sort((a, b) => b.path.length - a.path.length)[0];
    facts.set(id, { id: "config:" + id, kind, subject: scope + ":" + subject, value, configured: true, unit: unitPath || owner?.path || ".",
      source: evidence[0], evidence });
  }
  for (const project of infra.compose) {
    for (const file of project.files || [project.file]) {
      const doc = documents(file).docs[0];
      const services = doc?.get("services", true);
      if (!isMap(services)) continue;
      for (const { key, value: service } of services.items) {
        const name = String(key.value);
        const effective = project.services.find((s) => s.name === name);
        if (!effective || !isMap(service)) continue;
        const unit = effective.build && units.find((u) => u.path === path.posix.normalize(path.posix.join(path.posix.dirname(project.file), effective.build)));
        const scope = "compose:" + project.file;
        const add = (kind, val, details = []) => emit(file, scope, name, kind, val, [key, ...details], unit?.path);
        add("declares-service", name);
        const image = service.get("image", true);
        if (image?.value && effective.image === String(image.value)) add("configures-image", effective.image, [image]);
        for (const [field, merged, kind] of [["depends_on", effective.dependsOn, "declares-dependency"], ["networks", effective.networks, "configures-network"]]) {
          const block = service.get(field, true);
          const names = isMap(block) ? block.items.map((p) => p.key) : isSeq(block) ? block.items : [];
          for (const item of names) if (item?.value && merged.includes(String(item.value))) add(kind, String(item.value), [item]);
        }
      }
    }
  }
  for (const file of new Set(infra.k8s.map((resource) => resource.file))) {
    const selected = infra.k8s.filter((resource) => resource.file === file);
    for (const doc of documents(file).docs) {
      const items = doc.get("items", true);
      const resources = doc.get("kind") === "List" && isSeq(items) ? items.items : [doc.contents];
      for (const resource of resources.filter(isMap)) {
        const kind = resource.get("kind", true);
        const name = resource.getIn(["metadata", "name"], true);
        const ns = resource.getIn(["metadata", "namespace"], true);
        if (!selected.some((r) => r.kind === kind?.value && r.name === name?.value && (r.namespace || "") === (ns?.value || ""))) continue;
        const subject = kind.value + "/" + name.value;
        const scope = "k8s:" + file + ":" + (ns?.value || "(current namespace)");
        emit(file, scope, subject, "declares-resource", subject, [kind, name]);
        if (ns?.value) emit(file, scope, subject, "configures-namespace", String(ns.value), [kind, name, ns]);
        const containers = resource.getIn(["spec", "template", "spec", "containers"], true);
        if (isSeq(containers)) for (const container of containers.items.filter(isMap)) {
          const image = container.get("image", true);
          if (image?.value) emit(file, scope, subject, "configures-image", String(image.value), [name, image]);
        }
      }
    }
  }
  return [...facts.values()];
}
