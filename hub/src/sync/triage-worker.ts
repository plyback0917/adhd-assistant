import type { Store } from "../db.js";
import type { Llm } from "../agent/llm.js";
import { applyTriage } from "../agent/apply-triage.js";
import type { Alerts } from "./alerts.js";
import { recordCommitments } from "../memory/commitments.js";

/**
 * Sends mail that passed the pre-filter to the local model, a few at a time, and turns what
 * it finds into tasks. Runs at background priority so the plan never waits behind it.
 */
export async function drainMailTriage(
  store: Store,
  llm: Llm,
  alerts: Alerts,
  limit: number,
  now: () => Date = () => new Date(),
): Promise<number> {
  const items = store.itemsPendingTriage(limit);
  let done = 0;
  for (const item of items) {
    const text = [`From: ${item.sender ?? "?"}`, `Subject: ${item.title}`, "", item.body || item.snippet || ""].join("\n");
    const result = await llm
      .triage(
        { source: "gmail", occurred_at: item.occurred_at, app: "Gmail", window: item.title, url: item.url, text },
        // "Tomorrow" in a mail means the day after it was sent.
        item.occurred_at,
      )
      .catch(() => null);
    // Mark it either way so one bad message never blocks the queue.
    store.setItemTriage(item.id, result ?? { error: "triage failed" });
    done++;
    if (!result) continue;
    const ids = applyTriage(store, result, { source: "gmail", refBase: `gmail:${item.ext_id}`, url: item.url, now: now(), said_at: item.occurred_at, sender: item.sender });
    // Mail asks things of Scott: remember who asked, linked to the same tasks.
    recordCommitments(store, result.tasks, ids, {
      source: "mail",
      direction: "asked",
      said_at: item.occurred_at,
      item_id: item.id,
      who: item.sender?.replace(/\s*<.*>$/, "").slice(0, 120) ?? null,
    });
    const recent = now().getTime() - new Date(item.occurred_at).getTime() < 48 * 3600_000;
    if (result.category === "needs_you_today" && recent) {
      alerts.raise({
        kind: "triage",
        severity: "normal",
        title: (result.tasks[0]?.title ?? item.title).slice(0, 160),
        body: result.reason.slice(0, 300),
        url: item.url,
        item_id: item.id,
        dedupe_key: `mail:${item.thread_id ?? item.ext_id}:triage`,
      });
    }
  }
  if (done) alerts.checkDueToday();
  return done;
}
