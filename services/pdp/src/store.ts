import pg from "pg";
import {
  AuthorizationModelSchema,
  parseObject,
  parseSubject,
  validateModel,
  validateTupleAgainstModel,
  type AuthorizationModel,
  type PolicyChange,
  type StoredTuple,
  type TupleKey,
} from "@perm/shared";
import type { DirectTuple, TupleReader } from "./engine.js";

// BIGINT (revisions) fit comfortably in a JS number for this system's lifetime.
pg.types.setTypeParser(20, (v) => Number.parseInt(v, 10));
pg.types.setTypeParser(1700, (v) => Number.parseFloat(v));

/** Serialises writers so revisions commit in order and "as of revision N" snapshots are consistent. */
const WRITE_LOCK = 4242;

export class ValidationError extends Error {
  constructor(
    message: string,
    public readonly details: string[] = [],
  ) {
    super(message);
  }
}

export class NotFoundError extends Error {}

export interface Snapshot {
  revision: number;
  modelVersion: number;
}

export interface ChangeRow {
  revision: number;
  change: PolicyChange;
  objects: string[];
  details: Record<string, unknown>;
  actor: string | null;
  createdAt: string;
  publishedAt: string | null;
}

export interface TupleFilter {
  object?: string;
  objectType?: string;
  relation?: string;
  subject?: string;
  includeDeleted?: boolean;
  onlyExpiring?: boolean;
  limit?: number;
  offset?: number;
}

export interface WriteRequest {
  writes?: TupleKey[];
  deletes?: TupleKey[];
  actor?: string | null;
  reason?: string | null;
}

export interface AuditFilter {
  principal?: string;
  resource?: string;
  action?: string;
  decision?: "ALLOW" | "DENY";
  from?: string;
  to?: string;
  includeSimulated?: boolean;
  limit?: number;
  before?: number; // keyset pagination on id
}

const TUPLE_COLUMNS = `id, object_key, relation, subject_type, subject_id, subject_relation, expires_at,
  created_at, created_revision, deleted_revision, created_by, reason`;

function toStoredTuple(r: Record<string, any>): StoredTuple {
  return {
    id: r.id,
    object: r.object_key,
    relation: r.relation,
    subject: `${r.subject_type}:${r.subject_id}${r.subject_relation ? `#${r.subject_relation}` : ""}`,
    expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
    createdAt: new Date(r.created_at).toISOString(),
    createdRevision: r.created_revision,
    deletedRevision: r.deleted_revision,
    createdBy: r.created_by,
    reason: r.reason,
  };
}

export class Store {
  private models = new Map<number, AuthorizationModel>(); // model versions are immutable

  constructor(readonly pool: pg.Pool) {}

  // ---------------------------------------------------------------- snapshot & model

  /** One round trip: the latest committed revision and model version. */
  async snapshot(): Promise<Snapshot> {
    const { rows } = await this.pool.query(
      `SELECT (SELECT COALESCE(MAX(revision), 0) FROM changelog) AS revision,
              (SELECT COALESCE(MAX(version), 0) FROM authorization_models) AS model_version`,
    );
    return { revision: rows[0].revision, modelVersion: rows[0].model_version };
  }

  async getModel(version: number): Promise<AuthorizationModel> {
    const cached = this.models.get(version);
    if (cached) return cached;
    const { rows } = await this.pool.query("SELECT model FROM authorization_models WHERE version = $1", [version]);
    if (!rows[0]) throw new NotFoundError(`model version ${version} not found`);
    const model = AuthorizationModelSchema.parse(rows[0].model);
    this.models.set(version, model);
    return model;
  }

  async activeModel(): Promise<{ version: number; model: AuthorizationModel } | null> {
    const { modelVersion } = await this.snapshot();
    if (modelVersion === 0) return null;
    return { version: modelVersion, model: await this.getModel(modelVersion) };
  }

  async listModels() {
    const { rows } = await this.pool.query(
      "SELECT version, comment, created_by, created_at FROM authorization_models ORDER BY version DESC",
    );
    return rows.map((r) => ({ version: r.version, comment: r.comment, createdBy: r.created_by, createdAt: r.created_at }));
  }

  async putModel(input: unknown, actor: string | null, comment: string | null) {
    const parsed = AuthorizationModelSchema.safeParse(input);
    if (!parsed.success) {
      throw new ValidationError(
        "invalid model",
        parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      );
    }
    const errors = validateModel(parsed.data);
    if (errors.length) throw new ValidationError("invalid model", errors);

    return this.tx(async (c) => {
      const { rows } = await c.query("SELECT COALESCE(MAX(version), 0) + 1 AS v FROM authorization_models");
      const version: number = rows[0].v;
      await c.query("INSERT INTO authorization_models (version, model, comment, created_by) VALUES ($1, $2, $3, $4)", [
        version,
        JSON.stringify(parsed.data),
        comment,
        actor,
      ]);
      const revision = await this.appendChange(c, "model.updated", [], { modelVersion: version, flushAll: true }, actor);
      return { version, revision };
    });
  }

  // ---------------------------------------------------------------- tuples

  /** A reader bound to an immutable snapshot: tuples live at `revision` and not expired at `at`. */
  reader(revision: number, at: Date): TupleReader {
    const memo = new Map<string, Promise<DirectTuple[]>>();
    return {
      read: (objectType, objectId, relation) => {
        const key = `${objectType}:${objectId}#${relation}`;
        let p = memo.get(key);
        if (!p) {
          p = this.pool
            .query(
              `SELECT id, subject_type, subject_id, subject_relation, expires_at
                 FROM tuples
                WHERE object_type = $1 AND object_id = $2 AND relation = $3
                  AND created_revision <= $4
                  AND (deleted_revision IS NULL OR deleted_revision > $4)
                  AND (expires_at IS NULL OR expires_at > $5)`,
              [objectType, objectId, relation, revision, at],
            )
            .then(({ rows }) =>
              rows.map((r) => ({
                id: r.id,
                subjectType: r.subject_type,
                subjectId: r.subject_id,
                subjectRelation: r.subject_relation,
                expiresAt: r.expires_at ? new Date(r.expires_at) : null,
              })),
            );
          memo.set(key, p);
        }
        return p;
      },
    };
  }

  async writeTuples(req: WriteRequest) {
    const dedupe = (ts: TupleKey[]) => [...new Map(ts.map((t) => [`${t.object}#${t.relation}@${t.subject}`, t])).values()];
    const writes = dedupe(req.writes ?? []);
    const deletes = dedupe(req.deletes ?? []);
    if (writes.length + deletes.length === 0) throw new ValidationError("nothing to write");
    if (writes.length + deletes.length > 1000) throw new ValidationError("at most 1000 tuples per request");

    const active = await this.activeModel();
    if (!active) throw new ValidationError("no authorization model has been written yet");

    const errors: string[] = [];
    const now = Date.now();
    for (const w of writes) {
      const o = parseObject(w.object);
      const err = validateTupleAgainstModel(active.model, o.type, w.relation, parseSubject(w.subject));
      if (err) errors.push(`${w.object}#${w.relation}@${w.subject}: ${err}`);
      if (w.expiresAt && Date.parse(w.expiresAt) <= now) errors.push(`${w.object}#${w.relation}@${w.subject}: expiresAt is in the past`);
    }
    if (errors.length) throw new ValidationError("invalid tuples", errors);

    const objects = [...new Set([...writes, ...deletes].map((t) => t.object))];
    const change: PolicyChange = writes.length ? "tuple.written" : "tuple.deleted";

    return this.tx(async (c) => {
      const revision = await this.appendChange(
        c,
        change,
        objects,
        { writes: writes.length, deletes: deletes.length, reason: req.reason ?? null },
        req.actor ?? null,
      );
      let deleted = 0;
      // Deletes, plus superseding any live copy of a tuple being (re)written, e.g. to change its expiry.
      for (const t of [...deletes, ...writes]) {
        const o = parseObject(t.object);
        const s = parseSubject(t.subject);
        const res = await c.query(
          `UPDATE tuples SET deleted_revision = $1, deleted_at = now(), deleted_by = $2
            WHERE object_type = $3 AND object_id = $4 AND relation = $5
              AND subject_type = $6 AND subject_id = $7 AND subject_relation = $8
              AND deleted_revision IS NULL`,
          [revision, req.actor ?? null, o.type, o.id, t.relation, s.type, s.id, s.relation ?? ""],
        );
        if (deletes.includes(t)) deleted += res.rowCount ?? 0;
      }
      const written: StoredTuple[] = [];
      for (const t of writes) {
        const o = parseObject(t.object);
        const s = parseSubject(t.subject);
        const { rows } = await c.query(
          `INSERT INTO tuples (object_type, object_id, relation, subject_type, subject_id, subject_relation,
                               expires_at, created_revision, created_by, reason)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           RETURNING ${TUPLE_COLUMNS}`,
          [o.type, o.id, t.relation, s.type, s.id, s.relation ?? "", t.expiresAt ?? null, revision, req.actor ?? null, req.reason ?? null],
        );
        written.push(toStoredTuple(rows[0]));
      }
      return { revision, written, deleted };
    });
  }

  async deleteTupleById(id: string, actor: string | null) {
    const { rows } = await this.pool.query(`SELECT ${TUPLE_COLUMNS} FROM tuples WHERE id = $1 AND deleted_revision IS NULL`, [id]);
    if (!rows[0]) throw new NotFoundError(`live tuple ${id} not found`);
    const t = toStoredTuple(rows[0]);
    return this.writeTuples({ deletes: [{ object: t.object, relation: t.relation, subject: t.subject }], actor });
  }

  async listTuples(f: TupleFilter) {
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replace("?", `$${params.length}`));
    };
    if (!f.includeDeleted) where.push("deleted_revision IS NULL");
    if (f.object) add("object_key = ?", f.object);
    if (f.objectType) add("object_type = ?", f.objectType);
    if (f.relation) add("relation = ?", f.relation);
    if (f.subject) {
      const s = parseSubject(f.subject);
      add("subject_key = ?", `${s.type}:${s.id}`);
      if (s.relation) add("subject_relation = ?", s.relation);
    }
    if (f.onlyExpiring) where.push("expires_at IS NOT NULL AND expires_at > now()");
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const limit = Math.min(f.limit ?? 100, 1000);
    const offset = f.offset ?? 0;
    const [{ rows }, count] = await Promise.all([
      this.pool.query(
        `SELECT ${TUPLE_COLUMNS} FROM tuples ${clause} ORDER BY created_revision DESC, id LIMIT ${limit} OFFSET ${offset}`,
        params,
      ),
      this.pool.query(`SELECT count(*)::int AS n FROM tuples ${clause}`, params),
    ]);
    return { items: rows.map(toStoredTuple), total: count.rows[0].n as number };
  }

  /** Soft-deletes JIT tuples whose window has passed. Only one node runs it at a time. */
  async expireTuples(): Promise<{ revision: number; expired: number; objects: string[] } | null> {
    return this.tx(async (c) => {
      const lock = await c.query("SELECT pg_try_advisory_xact_lock($1) AS ok", [WRITE_LOCK + 1]);
      if (!lock.rows[0].ok) return null;
      const due = await c.query(
        "SELECT id, object_key FROM tuples WHERE deleted_revision IS NULL AND expires_at <= now() LIMIT 1000",
      );
      if (due.rowCount === 0) return null;
      const objects = [...new Set(due.rows.map((r) => r.object_key as string))];
      const revision = await this.appendChange(c, "tuple.expired", objects, { expired: due.rowCount }, "system:jit-sweeper");
      await c.query("UPDATE tuples SET deleted_revision = $1, deleted_at = now(), deleted_by = 'system:jit-sweeper' WHERE id = ANY($2)", [
        revision,
        due.rows.map((r) => r.id),
      ]);
      return { revision, expired: due.rowCount ?? 0, objects };
    });
  }

  // ---------------------------------------------------------------- attributes

  async getAttributes(entities: string[]): Promise<Record<string, Record<string, unknown>>> {
    const { rows } = await this.pool.query("SELECT entity, attributes FROM entity_attributes WHERE entity = ANY($1)", [entities]);
    const out: Record<string, Record<string, unknown>> = {};
    for (const e of entities) out[e] = {};
    for (const r of rows) out[r.entity] = r.attributes;
    return out;
  }

  async listAttributes() {
    const { rows } = await this.pool.query(
      "SELECT entity, attributes, updated_by, updated_at FROM entity_attributes ORDER BY entity LIMIT 1000",
    );
    return rows.map((r) => ({ entity: r.entity, attributes: r.attributes, updatedBy: r.updated_by, updatedAt: r.updated_at }));
  }

  async putAttributes(entity: string, attributes: Record<string, unknown> | null, actor: string | null) {
    parseObject(entity);
    return this.tx(async (c) => {
      if (attributes === null) await c.query("DELETE FROM entity_attributes WHERE entity = $1", [entity]);
      else
        await c.query(
          `INSERT INTO entity_attributes (entity, attributes, updated_by, updated_at) VALUES ($1, $2, $3, now())
           ON CONFLICT (entity) DO UPDATE SET attributes = EXCLUDED.attributes, updated_by = EXCLUDED.updated_by, updated_at = now()`,
          [entity, JSON.stringify(attributes), actor],
        );
      // Principal attributes can affect decisions on any resource, so they flush everything;
      // resource attributes only affect that resource and its descendants.
      const isPrincipal = entity.startsWith("user:");
      const revision = await this.appendChange(c, "attributes.updated", [entity], { flushAll: isPrincipal }, actor);
      return { revision };
    });
  }

  // ---------------------------------------------------------------- changelog / outbox

  private async appendChange(
    c: pg.PoolClient,
    change: PolicyChange,
    objects: string[],
    details: Record<string, unknown>,
    actor: string | null,
  ): Promise<number> {
    await c.query("SELECT pg_advisory_xact_lock($1)", [WRITE_LOCK]);
    const { rows } = await c.query(
      "INSERT INTO changelog (change, objects, details, actor) VALUES ($1, $2, $3, $4) RETURNING revision",
      [change, objects, JSON.stringify(details), actor],
    );
    return rows[0].revision;
  }

  async listChanges(limit = 100, before?: number): Promise<ChangeRow[]> {
    const { rows } = await this.pool.query(
      `SELECT revision, change, objects, details, actor, created_at, published_at FROM changelog
        ${before ? "WHERE revision < $2" : ""} ORDER BY revision DESC LIMIT $1`,
      before ? [limit, before] : [limit],
    );
    return rows.map(toChange);
  }

  /** Claims unpublished outbox rows; the caller publishes then marks them. */
  async claimUnpublished(olderThanMs: number, limit = 100): Promise<ChangeRow[]> {
    const { rows } = await this.pool.query(
      `SELECT revision, change, objects, details, actor, created_at, published_at FROM changelog
        WHERE published_at IS NULL AND created_at < now() - make_interval(secs => $1::double precision / 1000)
        ORDER BY revision LIMIT $2`,
      [olderThanMs, limit],
    );
    return rows.map(toChange);
  }

  async markPublished(revisions: number[]) {
    if (revisions.length === 0) return;
    await this.pool.query("UPDATE changelog SET published_at = now() WHERE revision = ANY($1) AND published_at IS NULL", [
      revisions,
    ]);
  }

  /** The revision that was current at a wall-clock instant (for "what did the graph look like at T?"). */
  async revisionAt(at: string): Promise<number> {
    const { rows } = await this.pool.query("SELECT COALESCE(MAX(revision), 0) AS r FROM changelog WHERE created_at <= $1", [at]);
    return rows[0].r;
  }

  async getChange(revision: number): Promise<ChangeRow | null> {
    const { rows } = await this.pool.query(
      "SELECT revision, change, objects, details, actor, created_at, published_at FROM changelog WHERE revision = $1",
      [revision],
    );
    return rows[0] ? toChange(rows[0]) : null;
  }

  // ---------------------------------------------------------------- audit

  async listAudit(f: AuditFilter) {
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replace("?", `$${params.length}`));
    };
    if (f.principal) add("principal_id = ?", f.principal);
    if (f.resource) add("resource_id = ?", f.resource);
    if (f.action) add("action = ?", f.action);
    if (f.decision) add("decision = ?", f.decision);
    if (f.from) add("timestamp >= ?", f.from);
    if (f.to) add("timestamp <= ?", f.to);
    if (f.before) add("id < ?", f.before);
    if (!f.includeSimulated) where.push("NOT simulated");
    const limit = Math.min(f.limit ?? 100, 500);
    const { rows } = await this.pool.query(
      `SELECT * FROM audit_logs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ${limit}`,
      params,
    );
    return rows.map(toAudit);
  }

  async getAudit(decisionId: string) {
    const { rows } = await this.pool.query("SELECT * FROM audit_logs WHERE decision_id = $1", [decisionId]);
    return rows[0] ? toAudit(rows[0]) : null;
  }

  async stats() {
    const [summary, series, topDenied, tuples, snapshot] = await Promise.all([
      this.pool.query(`
        SELECT count(*)::int AS total,
               count(*) FILTER (WHERE decision = 'ALLOW')::int AS allowed,
               count(*) FILTER (WHERE decision = 'DENY')::int AS denied,
               count(*) FILTER (WHERE cached)::int AS cached,
               COALESCE(percentile_cont(0.5) WITHIN GROUP (ORDER BY evaluation_duration_ms) FILTER (WHERE NOT cached), 0) AS p50_pdp,
               COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY evaluation_duration_ms) FILTER (WHERE NOT cached), 0) AS p95_pdp,
               COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY evaluation_duration_ms) FILTER (WHERE cached), 0) AS p95_cached
          FROM audit_logs WHERE timestamp > now() - interval '24 hours' AND NOT simulated`),
      this.pool.query(`
        SELECT date_trunc('hour', timestamp) AS bucket,
               count(*) FILTER (WHERE decision = 'ALLOW')::int AS allowed,
               count(*) FILTER (WHERE decision = 'DENY')::int AS denied
          FROM audit_logs WHERE timestamp > now() - interval '24 hours' AND NOT simulated
         GROUP BY 1 ORDER BY 1`),
      this.pool.query(`
        SELECT principal_id, action, resource_id, count(*)::int AS n
          FROM audit_logs WHERE decision = 'DENY' AND timestamp > now() - interval '24 hours' AND NOT simulated
         GROUP BY 1, 2, 3 ORDER BY n DESC LIMIT 10`),
      this.pool.query(`
        SELECT count(*)::int AS live,
               count(*) FILTER (WHERE expires_at IS NOT NULL AND expires_at > now())::int AS jit_active
          FROM tuples WHERE deleted_revision IS NULL`),
      this.snapshot(),
    ]);
    const s = summary.rows[0];
    return {
      last24h: {
        total: s.total,
        allowed: s.allowed,
        denied: s.denied,
        cacheHitRatio: s.total ? s.cached / s.total : 0,
        p50PdpMs: Number(s.p50_pdp),
        p95PdpMs: Number(s.p95_pdp),
        p95CachedMs: Number(s.p95_cached),
      },
      series: series.rows.map((r) => ({ bucket: r.bucket, allowed: r.allowed, denied: r.denied })),
      topDenied: topDenied.rows.map((r) => ({ principal: r.principal_id, action: r.action, resource: r.resource_id, count: r.n })),
      tuples: { live: tuples.rows[0].live, jitActive: tuples.rows[0].jit_active },
      revision: snapshot.revision,
      modelVersion: snapshot.modelVersion,
    };
  }

  // ---------------------------------------------------------------- utils

  private async tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      const out = await fn(c);
      await c.query("COMMIT");
      return out;
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      c.release();
    }
  }
}

function toChange(r: Record<string, any>): ChangeRow {
  return {
    revision: r.revision,
    change: r.change,
    objects: r.objects,
    details: r.details,
    actor: r.actor,
    createdAt: new Date(r.created_at).toISOString(),
    publishedAt: r.published_at ? new Date(r.published_at).toISOString() : null,
  };
}

function toAudit(r: Record<string, any>) {
  return {
    id: r.id as number,
    decisionId: r.decision_id as string,
    timestamp: new Date(r.timestamp).toISOString(),
    requestId: r.request_id as string | null,
    principalId: r.principal_id as string,
    resourceId: r.resource_id as string,
    action: r.action as string,
    decision: r.decision as "ALLOW" | "DENY",
    policyVersion: r.policy_version as string,
    modelVersion: r.model_version as number,
    revision: r.revision as number,
    evaluationDurationMs: Number(r.evaluation_duration_ms),
    source: r.source as string,
    cached: r.cached as boolean,
    simulated: r.simulated as boolean,
    reasons: r.reasons as string[],
    environment: r.environment as Record<string, unknown>,
    attributes: r.attributes as Record<string, Record<string, unknown>>,
  };
}

export type AuditEntry = ReturnType<typeof toAudit>;
