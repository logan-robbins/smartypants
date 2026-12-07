import path from "node:path";
import { materializeSnapshot, verifyTrace } from "./replay.js";
import { scanProject } from "./scan.js";
import { replayInvestigationStep, verifyInvestigationClaims } from "./investigation.js";
import { replayTurnStep } from "./turnend.js";

export async function replayInvestigation(root, id) {
  let project;
  function prepare(snapshot, context) {
    if (!context.scan) {
      project = materializeSnapshot(snapshot, context.trace.projectName || path.basename(root));
      context.scan = scanProject(project.root, { files: [...snapshot.files.keys()] });
      context.semantic = context.scan.semantic;
    }
    return context;
  }
  try {
    return await verifyTrace(root, id,
      (snapshot, step, context) => {
        prepare(snapshot, context);
        if (step.tool === "turn-context") return replayTurnStep(snapshot, step, context.semantic);
        return replayInvestigationStep(snapshot, step, context);
      },
      (snapshot, trace, context) => verifyInvestigationClaims(snapshot, trace, prepare(snapshot, context)));
  } finally {
    project?.cleanup();
  }
}
