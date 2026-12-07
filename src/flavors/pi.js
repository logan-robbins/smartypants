import os from "node:os";
import path from "node:path";
import { buildFlavorRequest } from "../prompts.js";
import { collectText, parseModelPayload } from "../parse.js";

const SDK = {
  package: "@earendil-works/pi-coding-agent",
  api: "createAgentSession",
};

export function buildRequest(input) {
  return buildFlavorRequest({
    ...input,
    flavor: "pi",
    sdk: SDK,
    model: input.model ?? input.config?.model ?? null,
    reasoningEffort: input.reasoningEffort ?? input.config?.reasoningEffort ?? null,
  });
}

/**
 * Same directory Pi's getAgentDir() uses. DefaultResourceLoader always
 * resolvePath()s agentDir, and that throws when the value is missing.
 */
export function piAgentDir() {
  const override = process.env.PI_CODING_AGENT_DIR;
  if (typeof override === "string" && override.trim()) return path.resolve(override.trim());
  return path.join(os.homedir(), ".pi", "agent");
}

/**
 * The builder session must not discover `.pi/extensions`, or `session.prompt()`
 * re-enters this hook through the smartypants `input` listener.
 * All provider-native tools and project context are disabled.
 */
export function piBuilderPlan(cwd) {
  const agentDir = piAgentDir();
  return {
    cwd,
    loader: {
      cwd,
      agentDir,
      noExtensions: true,
      noSkills: true,
      noContextFiles: true,
      noPromptTemplates: true,
      disabledBuiltinExtensions: ["mcp"],
    },
    tools: [],
  };
}

export async function invoke(request) {
  const { createAgentSession, DefaultResourceLoader, SessionManager } = await import(
    "@earendil-works/pi-coding-agent"
  );
  const plan = piBuilderPlan(request.cwd || process.cwd());
  const resourceLoader = new DefaultResourceLoader({ ...plan.loader, systemPrompt: request.instructions });
  if (typeof resourceLoader.reload === "function") await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: plan.cwd,
    sessionManager: SessionManager.inMemory(plan.cwd),
    resourceLoader,
    tools: plan.tools,
    ...(request.reasoningEffort ? { thinkingLevel: request.reasoningEffort === "none" ? "off" : request.reasoningEffort === "max" ? "xhigh" : request.reasoningEffort } : {}),
  });
  let text = "";
  const unsubscribe = session.subscribe?.((event) => {
    if (event?.type === "message_end" && event.message?.role === "assistant") {
      text += collectText(event.message);
    }
  });
  let timer;
  const started = Date.now();
  try {
    if (typeof session.getActiveToolNames !== "function" || session.getActiveToolNames().length) throw new Error("Pi did not establish a tool-free builder session");
    if (request.model && request.model !== session.model?.id && request.model !== `${session.model?.provider}/${session.model?.id}`) {
      const available = await session.modelRuntime.getAvailable();
      const models = available.filter((model) => request.model === model.id || request.model === `${model.provider}/${model.id}`);
      if (models.length !== 1) throw new Error(`Pi model ${request.model} was missing or ambiguous`);
      await session.setModel(models[0], { persist: false });
    }
    if (request.timeoutMs) timer = setTimeout(() => session.abort(), request.timeoutMs);
    const result = await session.prompt(`${request.instructions}\nReturn a single JSON object matching this schema: ${JSON.stringify(request.schema)}\n\n${request.prompt}`);
    const stats = session.getSessionStats();
    const actual = session.routedModel || { model: session.model, thinkingLevel: session.thinkingLevel };
    request.reasoningEffort = actual.thinkingLevel || "host-selected (unreported)";
    request.usage = { calls: 1, model: actual.model ? `${actual.model.provider}/${actual.model.id}` : "pi-host-selected", inputTokens: stats.tokens.input + stats.tokens.cacheRead + stats.tokens.cacheWrite, outputTokens: stats.tokens.output, cachedTokens: stats.tokens.cacheRead, cost: stats.cost, elapsedMs: Date.now() - started };
    if (!text) text = collectText(result);
    return parseModelPayload(text);
  } finally {
    clearTimeout(timer);
    if (typeof unsubscribe === "function") unsubscribe();
    session.dispose?.();
  }
}
