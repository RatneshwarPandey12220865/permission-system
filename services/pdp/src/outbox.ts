import { EXCHANGES, type AmqpClient, type Logger, type PermissionUpdatedEvent } from "@perm/shared";
import type { ChangeRow, Store } from "./store.js";

export function toEvent(row: ChangeRow): PermissionUpdatedEvent {
  return {
    type: "permission.updated",
    eventId: `rev-${row.revision}`,
    change: row.change,
    objects: row.objects,
    flushAll: row.details.flushAll === true,
    revision: row.revision,
    actor: row.actor,
    at: row.createdAt,
  };
}

/**
 * Transactional outbox relay. Every policy change is committed together with its changelog row;
 * this relay guarantees each row is eventually published as a `permission.updated` event, even if
 * the process crashed between commit and publish.
 */
export class OutboxRelay {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly store: Store,
    private readonly amqp: AmqpClient,
    private readonly log: Logger,
    private readonly intervalMs = 2000,
  ) {}

  start() {
    this.timer = setInterval(() => void this.sweep(), this.intervalMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Fast path right after a commit. Failure is fine: the sweep will retry. */
  async publishNow(revision: number): Promise<void> {
    try {
      const row = await this.store.getChange(revision);
      if (!row || row.publishedAt) return;
      await this.amqp.publish(EXCHANGES.policy, "", toEvent(row));
      await this.store.markPublished([revision]);
    } catch (err) {
      this.log.warn({ err: (err as Error).message, revision }, "immediate publish failed; relay will retry");
    }
  }

  private async sweep() {
    if (this.running || !this.amqp.connected) return;
    this.running = true;
    try {
      const rows = await this.store.claimUnpublished(this.intervalMs);
      const done: number[] = [];
      for (const row of rows) {
        await this.amqp.publish(EXCHANGES.policy, "", toEvent(row));
        done.push(row.revision);
      }
      await this.store.markPublished(done);
      if (done.length) this.log.info({ count: done.length }, "outbox relay published pending changes");
    } catch (err) {
      this.log.warn({ err: (err as Error).message }, "outbox sweep failed");
    } finally {
      this.running = false;
    }
  }
}
