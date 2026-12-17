import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { CaptureEvent } from "../db.js";
import { config } from "../config.js";
import { TRIAGE_SYSTEM, TriageResult, triageEvent, triageUserMessage } from "./triage.js";
import { PLAN_SYSTEM, type PlanInput, buildPlanPrompt, writeMorningPlan } from "./plan.js";

/** The two jobs the hub gives a model. Swap providers without touching the routes. */
export interface Llm {
  name: string;
  triage(event: CaptureEvent, nowIso: string): Promise<TriageResult | null>;
  plan(input: PlanInput): Promise<string>;
  /** Any small structured job (e.g. guessing what Scott is doing). Runs behind urgent work. */
  json<T>(system: string, user: string, schema: z.ZodType<T>, opts?: JsonOpts): Promise<T | null>;
}

export interface JsonOpts {
  /** "urgent" jumps ahead of background work (someone is waiting for the answer). */
  priority?: "urgent" | "background";
  maxTokens?: number;
}

/** Claude through the Anthropic API (needs ANTHROPIC_API_KEY or `ant auth login`). */
export function anthropicLlm(client: Anthropic, triageModel: string, planModel: string): Llm {
  return {
    name: `anthropic (${triageModel} / ${planModel})`,
    triage: (event, nowIso) => triageEvent(client, triageModel, event, nowIso),
    plan: (input) => writeMorningPlan(client, planModel, input),
    async json(system, user, schema, opts) {
      const response = await client.messages.parse({
        model: triageModel,
        max_tokens: opts?.maxTokens ? Math.max(opts.maxTokens, 1000) : 2000,
        system,
        messages: [{ role: "user", content: user }],
        output_config: { format: zodOutputFormat(schema as z.ZodType<unknown> as never) },
      });
      if (response.stop_reason === "refusal") return null;
      const parsed = schema.safeParse(response.parsed_output);
      return parsed.success ? parsed.data : null;
    },
  };
}

/**
 * A model running on this Mac through Ollama (free, nothing leaves the laptop).
 * Uses Ollama's native /api/chat with a JSON schema so small models return valid triage output.
 */
export function ollamaLlm(baseUrl: string, triageModel: string, planModel: string, fetchImpl: typeof fetch = fetch): Llm {
  const triageSchema = z.toJSONSchema(TriageResult);

  // One request at a time: a laptop model is faster run in series than all at once.
  // Urgent jobs (the plan someone is waiting for) jump ahead of background triage.
  const urgent: Array<() => Promise<void>> = [];
  const background: Array<() => Promise<void>> = [];
  let running = false;
  async function drain() {
    if (running) return;
    running = true;
    try {
      for (let job = urgent.shift() ?? background.shift(); job; job = urgent.shift() ?? background.shift()) {
        await job();
      }
    } finally {
      running = false;
    }
  }
  function chat(
    model: string,
    system: string,
    user: string,
    format?: unknown,
    numPredict = 1024,
    priority: "urgent" | "background" = "background",
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      (priority === "urgent" ? urgent : background).push(() =>
        chatNow(model, system, user, format, numPredict).then(resolve, reject),
      );
      void drain();
    });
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
    plan: (input) => chat(planModel, PLAN_SYSTEM, buildPlanPrompt(input), undefined, 600, "urgent"),
    async json(system, user, schema, opts) {
      const raw = await chat(triageModel, system, user, z.toJSONSchema(schema), opts?.maxTokens ?? 400, opts?.priority ?? "background");
      try {
        const parsed = schema.safeParse(JSON.parse(raw));
        return parsed.success ? parsed.data : null;
      } catch {
        return null;
      }
    },
  };
}

/** Picks the provider from LLM_PROVIDER (default: ollama, the free local option). */
export function defaultLlm(): Llm {
  if (config.llmProvider === "anthropic") {
    return anthropicLlm(new Anthropic(), config.triageModel, config.planModel);
  }
  return ollamaLlm(config.ollamaUrl, config.ollamaTriageModel, config.ollamaPlanModel);
}
