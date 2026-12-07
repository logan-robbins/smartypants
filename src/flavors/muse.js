import { buildFlavorRequest } from "../prompts.js";
import { parseModelPayload } from "../parse.js";

const SDK = {
  package: "@muse-code/sdk",
  api: "MuseClient.spawn",
};

export function buildRequest(input) {
  return buildFlavorRequest({ ...input, flavor: "muse", sdk: SDK, model: input.model ?? input.config?.model ?? null });
}

/** The SDK's sessionless model/complete method exposes no native agent tools. */
export async function invoke(request) {
  const { MuseClient } = await import("@muse-code/sdk");
  const started = Date.now();
  const timeout = Math.min(request.timeoutMs || 45000, 45000);
  const client = await MuseClient.spawn({
    museBin: process.env.MUSE_BIN || "muse", args: ["serve"], cwd: request.cwd || process.cwd(),
    clientInfo: { name: "smartypants", version: "0.1.0" }, signal: AbortSignal.timeout(timeout),
  });
  let unsubscribe;
  let timer;
  try {
    if (typeof client.command !== "function" || typeof client.onNotification !== "function") throw new Error("Muse SDK must support sessionless model/complete for tool-free requests");
    let id;
    const pending = new Map();
    let resolveCompletion;
    const completed = new Promise((resolve, reject) => {
      resolveCompletion = resolve;
      timer = setTimeout(() => reject(new Error("Muse model/complete timed out")), Math.max(1, timeout - (Date.now() - started)));
    });
    // A completion notification can reach the listener before the ack returns.
    unsubscribe = client.onNotification((event) => {
      if (event.method !== "model/completed") return;
      pending.set(event.params.commandId, event.params);
      if (event.params.commandId === id) resolveCompletion(event.params);
    });
    completed.catch(() => {});
    const ack = await client.command("model/complete", {
      system: `${request.instructions}\nReturn a single JSON object conforming to this schema: ${JSON.stringify(request.schema)}`,
      messages: [{ role: "user", text: request.prompt }], maxTokens: 1024,
    });
    id = ack.commandId;
    if (pending.has(id)) resolveCompletion(pending.get(id));
    const result = await completed;
    if (result.outcome !== "completed" || result.stopReason === "maxTokens") throw new Error(`Muse model/complete ${result.stopReason === "maxTokens" ? "hit its 1024-token output limit" : `${result.outcome}: ${result.message || "no answer"}`}`);
    // This MSP method routes on the host's configured model, and does not
    // accept an effort override. Preserve the actual served model and report
    // the host-selected effort rather than claiming that a knob was applied.
    request.reasoningEffort = "host-selected (unreported)";
    request.usage = { ...(result.usage || {}), calls: 1, elapsedMs: Date.now() - started, model: result.modelId || "muse-host-selected" };
    if (request.model && result.modelId && request.model !== result.modelId) throw new Error(`Muse tool-free completion selected ${result.modelId}; requested ${request.model}`);
    return parseModelPayload(result.text);
  } finally {
    clearTimeout(timer);
    unsubscribe?.();
    await client.close();
  }
}
