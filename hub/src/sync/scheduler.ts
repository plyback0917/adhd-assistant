import type { Connector, SyncContext } from "../connectors/types.js";

export interface ConnectorStatus {
  id: string;
  enabled: boolean;
  last_run: string | null;
  last_ok: string | null;
  last_result: string | null;
  last_error: string | null;
  next_run: string | null;
}

/**
 * Polls each connector on its own timer: one run at a time per connector, small jitter,
 * exponential backoff on errors (capped at an hour), and an immediate catch-up after the
 * Mac wakes from sleep (detected as a long gap between ticks).
 */
export class Scheduler {
  private status = new Map<string, ConnectorStatus>();
  private running = new Set<string>();
  private failures = new Map<string, number>();
  private nextAt = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private lastTick = Date.now();

  constructor(
    private readonly connectors: Connector[],
    private readonly ctx: SyncContext,
    private readonly afterPoll: (id: string) => Promise<void> = async () => {},
  ) {
    for (const c of connectors) {
      this.status.set(c.id, {
        id: c.id,
        enabled: false,
        last_run: null,
        last_ok: null,
        last_result: null,
        last_error: null,
        next_run: null,
      });
    }
  }

  start(tickMs = 30_000) {
    for (const c of this.connectors) this.nextAt.set(c.id, Date.now() + Math.random() * 5000);
    this.timer = setInterval(() => void this.tick(), tickMs);
    void this.tick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  async tick() {
    const now = Date.now();
    const woke = now - this.lastTick > 5 * 60_000;
    this.lastTick = now;
    await Promise.all(
      this.connectors.map((c) => {
        if (woke || (this.nextAt.get(c.id) ?? 0) <= now) return this.run(c);
        return Promise.resolve();
      }),
    );
  }

  /** Poll every enabled connector now (e.g. right after Google is connected). */
  runAll() {
    return Promise.all(this.connectors.map((c) => this.run(c)));
  }

  private async run(c: Connector) {
    const s = this.status.get(c.id)!;
    s.enabled = c.enabled();
    if (!s.enabled || this.running.has(c.id)) return;
    this.running.add(c.id);
    s.last_run = new Date().toISOString();
    try {
      s.last_result = await c.poll(this.ctx);
      s.last_ok = s.last_run;
      s.last_error = null;
      this.failures.set(c.id, 0);
      this.nextAt.set(c.id, Date.now() + c.intervalMs * (0.9 + Math.random() * 0.2));
      this.ctx.log.info(`${c.id}: ${s.last_result}`);
      await this.afterPoll(c.id);
    } catch (err) {
      const n = (this.failures.get(c.id) ?? 0) + 1;
      this.failures.set(c.id, n);
      s.last_error = String((err as Error).message ?? err).slice(0, 300);
      this.nextAt.set(c.id, Date.now() + Math.min(3600_000, c.intervalMs * 2 ** Math.min(n, 6)));
      this.ctx.log.warn({ err }, `${c.id} poll failed`);
    } finally {
      s.next_run = new Date(this.nextAt.get(c.id) ?? Date.now()).toISOString();
      this.running.delete(c.id);
    }
  }

  snapshot(): ConnectorStatus[] {
    for (const c of this.connectors) this.status.get(c.id)!.enabled = c.enabled();
    return [...this.status.values()];
  }
}
