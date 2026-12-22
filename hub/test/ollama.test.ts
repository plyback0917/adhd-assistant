import { describe, expect, it } from "vitest";
import { ollamaLlm } from "../src/agent/llm.js";

describe("ollama provider", () => {
  it("sends the triage schema and parses the reply", async () => {
    let sent: any;
    const fakeFetch = (async (_url: unknown, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      const content = JSON.stringify({
        category: "needs_you_today",
        reason: "Sam asks for slides.",
        tasks: [{ title: "Send Sam the slides", due_at: null, evidence: "send the slides" }],
      });
      return new Response(JSON.stringify({ message: { content } }), { status: 200 });
    }) as typeof fetch;
    const llm = ollamaLlm("http://localhost:11434", "qwen3:4b", "qwen3:4b", fakeFetch);
    const t = await llm.triage(
      { source: "mac.screen", occurred_at: "2026-12-13T10:00:00Z", app: "Messages", window: null, url: null, text: "Sam: send the slides" },
      "2026-12-13T10:00:00Z",
    );
    expect(sent.model).toBe("qwen3:4b");
    expect(sent.format.properties.category).toBeDefined();
    expect(t?.tasks[0].title).toBe("Send Sam the slides");
  });
});
