import type { Redis } from "ioredis";
import { CACHE_PREFIX, resourceIndexKey, type Decision } from "@perm/shared";

export interface CachedDecision {
  decision: Decision;
  decisionId: string;
  policyVersion: string;
  modelVersion: number;
  revision: number;
  reasons: string[];
}

/** Written by the invalidation worker: decisions evaluated before this revision are stale. */
export const MIN_REVISION_KEY = `${CACHE_PREFIX}:minrev`;

/**
 * Atomic "set if still fresh". Closes the race where the PDP evaluates at revision N while a
 * change N+1 is being invalidated: the stale result is refused instead of cached after the purge.
 */
const SET_IF_FRESH = `
local minrev = tonumber(redis.call('GET', KEYS[3]) or '0')
if tonumber(ARGV[3]) < minrev then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
redis.call('SADD', KEYS[2], KEYS[1])
redis.call('EXPIRE', KEYS[2], ARGV[4])
return 1`;

export class DecisionCache {
  constructor(
    private readonly redis: Redis,
    private readonly maxTtlSeconds: number,
  ) {
    redis.defineCommand("authzSetIfFresh", { numberOfKeys: 3, lua: SET_IF_FRESH });
  }

  async get(key: string): Promise<CachedDecision | null> {
    const raw = await this.redis.get(key);
    return raw ? (JSON.parse(raw) as CachedDecision) : null;
  }

  async set(key: string, resource: string, value: CachedDecision, ttlSeconds: number): Promise<boolean> {
    const ttl = Math.min(ttlSeconds, this.maxTtlSeconds);
    if (ttl <= 0) return false;
    const res = await (this.redis as unknown as {
      authzSetIfFresh(k1: string, k2: string, k3: string, v: string, ttl: number, rev: number, idxTtl: number): Promise<number>;
    }).authzSetIfFresh(key, resourceIndexKey(resource), MIN_REVISION_KEY, JSON.stringify(value), ttl, value.revision, this.maxTtlSeconds * 2);
    return res === 1;
  }
}

/**
 * Tiny per-node L1 cache in front of Redis. Entries live for a few seconds and the whole L1 is
 * dropped whenever a policy event arrives on this node's fanout queue.
 */
export class LocalCache<V> {
  private map = new Map<string, { value: V; expires: number }>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
  ) {}

  get(key: string): V | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (e.expires < Date.now()) {
      this.map.delete(key);
      return undefined;
    }
    return e.value;
  }

  set(key: string, value: V, ttlMs: number) {
    if (this.ttlMs <= 0) return;
    if (this.map.size >= this.maxEntries) this.map.delete(this.map.keys().next().value!);
    this.map.set(key, { value, expires: Date.now() + Math.min(ttlMs, this.ttlMs) });
  }

  clear() {
    this.map.clear();
  }

  get size() {
    return this.map.size;
  }
}
