import type pg from "pg";
import { buildAuditInsert, EXCHANGES, type AmqpClient, type AuditRow, type Logger } from "@perm/shared";
import type { AuditSink } from "./decider.js";

/**
 * Non-blocking audit sink. Records are buffered and shipped to RabbitMQ in small batches so the
 * decision path never waits on audit I/O. If the broker is unavailable the batch is written
 * straight to Postgres instead; decision ids make both paths idempotent.
 */
export class QueuedAuditSink implements AuditSink {
  private buffer: AuditRow[] = [];
  private flushing = false;
  private timer: NodeJS.Timeout;
  dropped = 0;

  constructor(
    private readonly amqp: AmqpClient,
    private readonly pool: pg.Pool,
    private readonly log: Logger,
    private readonly maxBuffer = 50_000,
  ) {
    this.timer = setInterval(() => void this.flush(), 200);
    this.timer.unref();
  }

  record(row: AuditRow): void {
    if (this.buffer.length >= this.maxBuffer) {
      this.dropped++;
      return;
    }
    this.buffer.push(row);
    if (this.buffer.length >= 500) void this.flush();
  }

  async flush(): Promise<void> {
    if (this.flushing || this.buffer.length === 0) return;
    this.flushing = true;
    const batch = this.buffer.splice(0, 1000);
    try {
      if (!this.amqp.connected) throw new Error("broker unavailable");
      await Promise.all(batch.map((r) => this.amqp.publish(EXCHANGES.audit, "decision", r)));
    } catch (err) {
      try {
        const q = buildAuditInsert(batch);
        await this.pool.query(q.text, q.values);
        this.log.warn({ err: (err as Error).message, count: batch.length }, "audit written directly to database");
      } catch (dbErr) {
        this.log.error({ err: dbErr }, "audit delivery failed, re-buffering");
        this.buffer.unshift(...batch);
      }
    } finally {
      this.flushing = false;
    }
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    await this.flush();
  }
}
