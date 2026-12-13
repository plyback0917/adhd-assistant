import { z } from "zod";
import { TriageResult, TRIAGE_SYSTEM, triageUserMessage } from "../src/agent/triage.js";
const model = process.argv[2];
const schema = z.toJSONSchema(TriageResult);
const ev = (text: string, app: string) => ({ source: "test", occurred_at: "2026-12-13T02:55:00Z", app, window: null, url: null, text });
for (const e of [ev("Sam: hey can you send me the week 9 slides before tonight? thx", "Messages"), ev("From Library: Your loan of Algorithms (Cormen) is due back on 16 December.", "Mail")]) {
  const t0 = Date.now();
  const r = await fetch("http://127.0.0.1:11434/api/chat", { method: "POST", body: JSON.stringify({ model, stream: false, think: false, format: schema, options: { temperature: 0, num_ctx: 8192, num_predict: 1024 }, messages: [{ role: "system", content: TRIAGE_SYSTEM }, { role: "user", content: triageUserMessage(e as any, "2026-12-13T02:55:00Z") }] }) });
  const b: any = await r.json();
  console.log(model, ((Date.now() - t0) / 1000).toFixed(1) + "s", "tok", b.eval_count, "tok/s", (b.eval_count / (b.eval_duration / 1e9)).toFixed(1), "prompt_s", (b.prompt_eval_duration / 1e9).toFixed(1), "thinking?", !!b.message.thinking);
  console.log("  ", b.message.content.replace(/\s+/g, " ").slice(0, 400));
}
