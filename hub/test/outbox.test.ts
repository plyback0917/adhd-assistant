import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the phone app
import { createOutbox, memoryStore } from "../web/phone/outbox.js";

describe("phone outbox", () => {
  it("keeps things in order while the Mac is unreachable, then sends them all", async () => {
    let online = false;
    const sent: string[] = [];
    const ob = createOutbox({
      store: memoryStore(),
      send: async (_m: string, path: string, body: { text?: string }) => {
        if (!online) throw new Error("offline");
        sent.push(`${path}:${body?.text ?? ""}`);
        return 200;
      },
    });
    await ob.add("POST", "/captures", { text: "one" });
    await ob.add("POST", "/captures", { text: "two" });
    await ob.flush();
    expect((await ob.pending()).length).toBe(2);
    online = true;
    await ob.flush();
    expect(sent).toEqual(["/captures:one", "/captures:two"]);
    expect((await ob.pending()).length).toBe(0);
  });

  it("drops what the Mac refuses, retries what failed on its side, and skips pauses that already ended", async () => {
    const statuses = [400, 503];
    const t = new Date("2026-12-17T05:00:00Z");
    const ob = createOutbox({ store: memoryStore(), now: () => t, send: async () => statuses.shift() ?? 200 });
    await ob.add("POST", "/captures", { text: "bad" });
    await ob.flush();
    expect((await ob.pending()).length).toBe(0);
    await ob.add("POST", "/captures", { text: "later" });
    await ob.flush();
    const [kept] = await ob.pending();
    expect(kept.tries).toBe(1);
    await ob.flush();
    expect((await ob.pending()).length).toBe(0);
    // A 15-minute pause queued an hour ago means nothing now.
    const calls: string[] = [];
    const store = memoryStore();
    await store.put({ id: "p", seq: 0, method: "POST", path: "/capture/pause", body: { minutes: 15 }, created_at: "2026-12-17T04:00:00.000Z", tries: 0 });
    const ob3 = createOutbox({ store, now: () => t, send: async (_m: string, p: string) => (calls.push(p), 200) });
    await ob3.flush();
    expect(calls).toEqual([]);
    expect((await ob3.pending()).length).toBe(0);
  });
});
