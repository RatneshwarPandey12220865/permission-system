import type { Redis } from "ioredis";
import type pg from "pg";
import { CACHE_PREFIX, resourceIndexKey, type Logger, type PermissionUpdatedEvent } from "@perm/shared";

export const MIN_REVISION_KEY = `${CACHE_PREFIX}:minrev`;

const RAISE_MIN_REVISION = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
if tonumber(ARGV[1]) > current then redis.call('SET', KEYS[1], ARGV[1]) end
return current`;

export interface InvalidationResult {
  flushed: boolean;
  objects: number;
  keys: number;
}

/**
 * Turns a policy change into the minimal set of stale cache entries.
 *
 * A decision check(U, action, X) can only depend on a tuple (S, r, O) if X is O or is reachable
 * from O by following tuples in which O appears as the subject (O is a parent folder of X, a
 * team with a role on X, ...). So the *downstream closure* of the changed objects covers every
 * affected decision; each object's cached decisions are found through its reverse index set.
 */
export class Invalidator {
  constructor(
    private readonly redis: Redis,
    private readonly pool: pg.Pool,
    private readonly log: Logger,
    private readonly maxClosure = 50_000,
  ) {}

  async handle(ev: PermissionUpdatedEvent): Promise<InvalidationResult> {
    // First mark older evaluations stale, so in-flight PDP results can't be cached after the purge.
    await this.redis.eval(RAISE_MIN_REVISION, 1, MIN_REVISION_KEY, String(ev.revision));

    if (ev.flushAll) return { flushed: true, objects: 0, keys: await this.flushAll() };

    const closure = await this.downstream(ev.objects);
    if (closure.length >= this.maxClosure) {
      this.log.warn({ revision: ev.revision, closure: closure.length }, "closure too large, flushing entire cache");
      return { flushed: true, objects: closure.length, keys: await this.flushAll() };
    }

    let keys = 0;
    for (let i = 0; i < closure.length; i += 500) {
      const chunk = closure.slice(i, i + 500);
      const indexKeys = chunk.map(resourceIndexKey);
      const members = await this.redis.pipeline(indexKeys.map((k) => ["smembers", k])).exec();
      const decisionKeys = (members ?? []).flatMap(([err, v]) => (err ? [] : (v as string[])));
      const toDelete = [...decisionKeys, ...indexKeys];
      for (let j = 0; j < toDelete.length; j += 1000) await this.redis.unlink(...toDelete.slice(j, j + 1000));
      keys += decisionKeys.length;
    }
    return { flushed: false, objects: closure.length, keys };
  }

  async downstream(objects: string[]): Promise<string[]> {
    if (objects.length === 0) return [];
    const { rows } = await this.pool.query(
      `WITH RECURSIVE downstream(obj) AS (
         SELECT unnest($1::text[])
         UNION
         SELECT t.object_key FROM tuples t JOIN downstream d ON t.subject_key = d.obj
          WHERE t.deleted_revision IS NULL
       )
       SELECT obj FROM downstream LIMIT $2`,
      [objects, this.maxClosure],
    );
    return rows.map((r) => r.obj as string);
  }

  private async flushAll(): Promise<number> {
    let cursor = "0";
    let deleted = 0;
    do {
      const [next, keys] = await this.redis.scan(cursor, "MATCH", `${CACHE_PREFIX}:[di]*:*`, "COUNT", 1000);
      cursor = next;
      if (keys.length) {
        await this.redis.unlink(...keys);
        deleted += keys.length;
      }
    } while (cursor !== "0");
    return deleted;
  }
}
