import type pg from "pg";
import { buildAuditInsert, type AuditRow, type ConsumeMessage, type ConsumerHandle, type Logger } from "@perm/shared";

/**
 * Write-heavy audit path: messages are accumulated and inserted in multi-row batches, then acked.
 * If the insert fails the whole batch is requeued; decision ids make redelivery idempotent.
 */
export class AuditIngestor {
  private pending: { msg: ConsumeMessage; row: AuditRow; h: ConsumerHandle }[] = [];
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  ingested = 0;

  constructor(
    private readonly pool: pg.Pool,
    private readonly log: Logger,
    private readonly batchSize = 500,
    private readonly maxWaitMs = 1000,
  ) {}

  onMessage = (msg: ConsumeMessage, h: ConsumerHandle) => {
    let row: AuditRow;
    try {
      row = JSON.parse(msg.content.toString()) as AuditRow;
      if (!row.decisionId || !row.principalId) throw new Error("missing fields");
    } catch (err) {
      this.log.error({ err: (err as Error).message }, "discarding malformed audit message");
      h.ack(msg);
      return;
    }
    this.pending.push({ msg, row, h });
    if (this.pending.length >= this.batchSize) void this.flush();
    else if (!this.timer) this.timer = setTimeout(() => void this.flush(), this.maxWaitMs);
  };

  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.doFlush().finally(() => {
      this.flushing = null;
      if (this.pending.length >= this.batchSize) void this.flush();
    });
    return this.flushing;
  }

  private async doFlush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const batch = this.pending.splice(0, this.batchSize);
    if (batch.length === 0) return;
    try {
      const q = buildAuditInsert(batch.map((b) => b.row));
      await this.pool.query(q.text, q.values);
      for (const b of batch) b.h.ack(b.msg);
      this.ingested += batch.length;
    } catch (err) {
      this.log.error({ err: (err as Error).message, count: batch.length }, "audit batch insert failed, requeueing");
      await new Promise((r) => setTimeout(r, 1000));
      for (const b of batch) b.h.nack(b.msg, true);
    }
    if (this.pending.length > 0 && !this.timer) this.timer = setTimeout(() => void this.flush(), this.maxWaitMs);
  }
}
