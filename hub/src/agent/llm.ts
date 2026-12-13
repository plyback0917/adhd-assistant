import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { CaptureEvent } from "../db.js";
import { config } from "../config.js";
import { TRIAGE_SYSTEM, TriageResult, triageEvent, triageUserMessage } from "./triage.js";
import { PLAN_SYSTEM, type PlanInput, buildPlanPrompt, writeMorningPlan } from "./plan.js";

/** The two jobs the hub gives a model. Swap providers without touching the routes. */
export interface Llm {
  name: string;
  triage(event: CaptureEvent, nowIso: string): Promise<TriageResult | null>;
  plan(input: PlanInput): Promise<string>;
}

/** Claude through the Anthropic API (needs ANTHROPIC_API_KEY or `ant auth login`). */
export function anthropicLlm(client: Anthropic, triageModel: string, planModel: string): Llm {
  return {
    name: `anthropic (${triageModel} / ${planModel})`,
    triage: (event, nowIso) => triageEvent(client, triageModel, event, nowIso),
    plan: (input) => writeMorningPlan(client, planModel, input),
  };
}

/**
 * A model running on this Mac through Ollama (free, nothing leaves the laptop).
 * Uses Ollama's native /api/chat with a JSON schema so small models return valid triage output.
 */
export function ollamaLlm(baseUrl: string, triageModel: string, planModel: string, fetchImpl: typeof fetch = fetch): Llm {
  const triageSchema = z.toJSONSchema(TriageResult);

  // One request at a time: a laptop model is faster run in series than all at once.
  let queue: Promise<unknown> = Promise.resolve();
  function chat(model: string, system: string, user: string, format?: unknown, numPredict = 1024): Promise<string> {
    const run = queue.then(() => chatNow(model, system, user, format, numPredict));
    queue = run.catch(() => undefined);
    return run;
  }

  async function chatNow(model: string, system: string, user: string, format?: unknown, numPredict = 1024): Promise<string> {
    const res = await fetchImpl(new URL("/api/chat", baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        stream: false,
        think: false,
        // Unload after 5 minutes idle so the RAM is free for everything else.
        keep_alive: "5m",
        format,
        options: { temperature: 0, num_ctx: 8192, num_predict: numPredict },
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
    });
    if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()}`);
    const body = (await res.json()) as { message?: { content?: string } };
    return (body.message?.content ?? "").trim();
  }

  return {
    name: `ollama (${triageModel} / ${planModel})`,
    async triage(event, nowIso) {
      const raw = await chat(triageModel, TRIAGE_SYSTEM, triageUserMessage(event, nowIso), triageSchema);
      const parsed = TriageResult.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    },
    plan: (input) => chat(planModel, PLAN_SYSTEM, buildPlanPrompt(input), undefined, 600),
  };
}

/** Picks the provider from LLM_PROVIDER (default: ollama, the free local option). */
export function defaultLlm(): Llm {
  if (config.llmProvider === "anthropic") {
    return anthropicLlm(new Anthropic(), config.triageModel, config.planModel);
  }
  return ollamaLlm(config.ollamaUrl, config.ollamaTriageModel, config.ollamaPlanModel);
}
