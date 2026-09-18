import amqp from "amqplib";
import { EXCHANGES, QUEUES } from "./events.js";

type Connection = Awaited<ReturnType<typeof amqp.connect>>;
type ConfirmChannel = Awaited<ReturnType<Connection["createConfirmChannel"]>>;
type ConsumeMessage = NonNullable<Parameters<Parameters<ConfirmChannel["consume"]>[1]>[0]>;

export interface Logger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

export interface ConsumerHandle {
  channel: ConfirmChannel;
  ack(msg: ConsumeMessage): void;
  nack(msg: ConsumeMessage, requeue?: boolean): void;
}

type ConsumerSpec = {
  queue: string | (() => Promise<string>);
  prefetch: number;
  onMessage: (msg: ConsumeMessage, h: ConsumerHandle) => void | Promise<void>;
};

/** Declares the exchanges/queues every service relies on. Idempotent. */
export async function assertTopology(ch: ConfirmChannel): Promise<void> {
  await ch.assertExchange(EXCHANGES.policy, "fanout", { durable: true });
  await ch.assertExchange(EXCHANGES.audit, "direct", { durable: true });
  await ch.assertQueue(QUEUES.cacheInvalidation, { durable: true });
  await ch.bindQueue(QUEUES.cacheInvalidation, EXCHANGES.policy, "");
  await ch.assertQueue(QUEUES.audit, { durable: true });
  await ch.bindQueue(QUEUES.audit, EXCHANGES.audit, "decision");
}

/**
 * RabbitMQ connection that reconnects with exponential backoff and re-establishes consumers.
 * Publishing uses confirm channels, so a resolved publish means the broker has the message.
 */
export class AmqpClient {
  private conn: Connection | null = null;
  private channel: ConfirmChannel | null = null;
  private consumers: ConsumerSpec[] = [];
  private closing = false;
  private connecting: Promise<void> | null = null;

  constructor(
    private readonly url: string,
    private readonly log: Logger,
    private readonly name = "amqp",
  ) {}

  get connected(): boolean {
    return this.channel !== null;
  }

  /** Resolves once connected; keeps retrying in the background after later disconnects. */
  start(): Promise<void> {
    if (!this.connecting) this.connecting = this.connectLoop();
    return this.connecting;
  }

  private async connectLoop(): Promise<void> {
    let attempt = 0;
    while (!this.closing) {
      try {
        const conn = await amqp.connect(this.url, { clientProperties: { connection_name: this.name } });
        const ch = await conn.createConfirmChannel();
        await assertTopology(ch);
        conn.on("error", (err: Error) => this.log.warn({ err }, "amqp connection error"));
        conn.on("close", () => this.onClose());
        ch.on("error", (err: Error) => this.log.warn({ err }, "amqp channel error"));
        this.conn = conn;
        this.channel = ch;
        for (const c of this.consumers) await this.attach(c);
        this.log.info({ name: this.name }, "amqp connected");
        return;
      } catch (err) {
        attempt++;
        const delay = Math.min(30_000, 500 * 2 ** Math.min(attempt, 6));
        this.log.warn({ err: (err as Error).message, attempt, delay }, "amqp connect failed, retrying");
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  private onClose() {
    this.channel = null;
    this.conn = null;
    if (this.closing) return;
    this.log.warn({ name: this.name }, "amqp connection closed, reconnecting");
    this.connecting = this.connectLoop();
  }

  async publish(exchange: string, routingKey: string, body: unknown): Promise<void> {
    const ch = this.channel;
    if (!ch) throw new Error("amqp not connected");
    const payload = Buffer.from(JSON.stringify(body));
    await new Promise<void>((resolve, reject) => {
      ch.publish(exchange, routingKey, payload, { persistent: true, contentType: "application/json" }, (err) =>
        err ? reject(err) : resolve(),
      );
    });
  }

  /** Registers a consumer; it is (re)attached on every successful connection. */
  async consume(spec: ConsumerSpec): Promise<void> {
    this.consumers.push(spec);
    if (this.channel) await this.attach(spec);
  }

  private async attach(spec: ConsumerSpec) {
    const ch = this.channel!;
    const queue = typeof spec.queue === "function" ? await spec.queue() : spec.queue;
    await ch.prefetch(spec.prefetch);
    const handle: ConsumerHandle = {
      channel: ch,
      ack: (m) => ch.ack(m),
      nack: (m, requeue = true) => ch.nack(m, false, requeue),
    };
    await ch.consume(queue, (msg) => {
      if (!msg) return;
      Promise.resolve(spec.onMessage(msg, handle)).catch((err) => {
        this.log.error({ err }, "amqp handler failed");
        ch.nack(msg, false, true);
      });
    });
  }

  /** Server-named, exclusive queue bound to the policy fanout (one per node, e.g. for L1 caches). */
  async declareNodeQueue(): Promise<string> {
    const ch = this.channel!;
    const q = await ch.assertQueue("", { exclusive: true, autoDelete: true });
    await ch.bindQueue(q.queue, EXCHANGES.policy, "");
    return q.queue;
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.channel?.close().catch(() => {});
    await this.conn?.close().catch(() => {});
  }
}

export type { ConsumeMessage };
