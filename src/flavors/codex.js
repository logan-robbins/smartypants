import { buildFlavorRequest } from "../prompts.js";
import { parseModelPayload } from "../parse.js";

const SDK = {
  package: "@openai/agents",
  api: "run",
};

export function buildRequest(input) {
  return buildFlavorRequest({
    ...input,
    flavor: "codex",
    sdk: SDK,
    model: input.model ?? input.config?.model ?? null,
    reasoningEffort: input.reasoningEffort ?? input.config?.reasoningEffort ?? null,
  });
}

export async function invoke(request) {
  const { Agent, run } = await import("@openai/agents");
  const model = request.model || "gpt-4.1";
  const effort = /^gpt-4(?:[.o-]|$)/.test(model) ? null : request.reasoningEffort;
  const agent = new Agent({
    name: "Smartypants",
    instructions: request.instructions,
    model,
    outputType: {
      type: "json_schema",
      name: "smartypants_result",
      strict: false,
      schema: request.schema,
    },
    ...(effort
      ? { modelSettings: { reasoning: { effort } } }
      : {}),
  });
  const result = await run(agent, request.prompt, { maxTurns: 1 });
  const responses = result.rawResponses || [];
  request.usage = {
    model, effort: effort || null, calls: responses.length,
    inputTokens: responses.reduce((sum, r) => sum + (r.usage?.inputTokens || 0), 0),
    outputTokens: responses.reduce((sum, r) => sum + (r.usage?.outputTokens || 0), 0),
  };
  return parseModelPayload(result?.finalOutput ?? result);
}
