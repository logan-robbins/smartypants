/**
 * Flow steps: where each box sits on the path data takes through its level, from in to out.
 *
 *   explainer answer (step 1..N per level) ─> explain-design (childStep labels) ─> applyDesign
 *     ─> saveDesign ─> numberSteps ─> design.json node.step  ─> canvas badge + step-ordered layout
 *
 * A label is "#N" at the top level (the system's components) and "#N.M" for the M-th
 * child of the box labelled #N; the system itself is "#0". numberSteps keeps every
 * level contiguous (1..k, in the order the labels already give, unlabelled boxes last)
 * and re-nests every label under its parent's, so a removal, a move to a new parent or
 * a re-numbered parent never leaves a gap, a duplicate or a stale prefix.
 */

const LABEL = /^#(\d+)((?:\.\d+)*)$/;

/** True for "#N" or "#N.M…". */
export function isStep(value) {
  return typeof value === "string" && LABEL.test(value);
}

/** The numbers of a label ("#3.2" -> [3, 2]), or null for anything else. */
export function stepPath(value) {
  if (!isStep(value)) return null;
  return value.slice(1).split(".").map(Number);
}

/** The label of the `ordinal`-th child of a box labelled `parent`; a null parent is the system. */
export function childStep(parent, ordinal) {
  return parent ? `${parent}.${ordinal}` : `#${ordinal}`;
}

/** A box's position among its siblings: the last number of its label, unlabelled last. */
function ordinalOf(node) {
  const path = stepPath(node.step);
  return path ? path[path.length - 1] : Infinity;
}

/**
 * The design with every node's step label renumbered: roots "#0", "#1"…; children of a root
 * "#1".."#k"; children of any other box "<its label>.1".."<its label>.k". Siblings keep the
 * order their labels give (ties and unlabelled boxes by their place in design.nodes).
 * Returns the same design when nothing changes.
 */
export function numberSteps(design) {
  const nodes = Array.isArray(design?.nodes) ? design.nodes : [];
  const ids = new Set(nodes.map((n) => n.id));
  const children = new Map();
  nodes.forEach((node, index) => {
    const parent = node.parentId && ids.has(node.parentId) && node.parentId !== node.id ? node.parentId : null;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push({ node, index });
  });
  const ordered = (list) => list.slice().sort((a, b) => ordinalOf(a.node) - ordinalOf(b.node) || a.index - b.index);
  const label = new Map();
  const roots = new Set();
  ordered(children.get(null) || []).forEach(({ node }, i) => {
    label.set(node.id, `#${i}`);
    roots.add(node.id);
  });
  const queue = [...roots];
  while (queue.length) {
    const id = queue.shift();
    ordered(children.get(id) || []).forEach(({ node }, i) => {
      if (label.has(node.id)) return;
      label.set(node.id, childStep(roots.has(id) ? null : label.get(id), i + 1));
      queue.push(node.id);
    });
  }
  // A parent cycle reaches no root: number it as roots after the others.
  let next = roots.size;
  for (const node of nodes) if (!label.has(node.id)) label.set(node.id, `#${next++}`);
  if (nodes.every((n) => n.step === label.get(n.id))) return design;
  return { ...design, nodes: nodes.map((n) => (n.step === label.get(n.id) ? n : { ...n, step: label.get(n.id) })) };
}

