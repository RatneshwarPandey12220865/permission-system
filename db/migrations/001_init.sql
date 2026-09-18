-- Permission System schema
-- Relationship tuples are versioned (created_revision / deleted_revision) so any check
-- can be re-evaluated exactly as it was at a past revision ("time-travel debugging").

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------------------
-- Authorization models (append-only; the highest version is active)
-- ---------------------------------------------------------------------------
CREATE TABLE authorization_models (
  version     INTEGER PRIMARY KEY,
  model       JSONB       NOT NULL,
  comment     TEXT,
  created_by  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Global, monotonically increasing revision. Writers take an advisory lock so
-- revisions commit in order and a snapshot "as of revision N" is consistent.
-- ---------------------------------------------------------------------------
CREATE TABLE changelog (
  revision    BIGSERIAL PRIMARY KEY,
  change      TEXT        NOT NULL,          -- tuple.written | tuple.deleted | tuple.expired | model.updated | attributes.updated
  objects     TEXT[]      NOT NULL DEFAULT '{}',
  details     JSONB       NOT NULL DEFAULT '{}',
  actor       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX changelog_created_at_idx ON changelog (created_at);

-- ---------------------------------------------------------------------------
-- Relationship tuples:  (subject) -[relation]-> (object)
-- ---------------------------------------------------------------------------
CREATE TABLE tuples (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  object_type       TEXT NOT NULL,
  object_id         TEXT NOT NULL,
  relation          TEXT NOT NULL,
  subject_type      TEXT NOT NULL,
  subject_id        TEXT NOT NULL,
  subject_relation  TEXT NOT NULL DEFAULT '',   -- '' for direct subjects, e.g. 'member' for team:eng#member
  object_key        TEXT GENERATED ALWAYS AS (object_type || ':' || object_id) STORED,
  subject_key       TEXT GENERATED ALWAYS AS (subject_type || ':' || subject_id) STORED,
  expires_at        TIMESTAMPTZ,                  -- just-in-time access
  created_revision  BIGINT NOT NULL,
  deleted_revision  BIGINT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at        TIMESTAMPTZ,
  created_by        TEXT,
  deleted_by        TEXT,
  reason            TEXT,
  CHECK (deleted_revision IS NULL OR deleted_revision > created_revision)
);

-- Only one live copy of each relationship.
CREATE UNIQUE INDEX tuples_live_uniq
  ON tuples (object_type, object_id, relation, subject_type, subject_id, subject_relation)
  WHERE deleted_revision IS NULL;

-- Check path: direct lookups by object#relation.
CREATE INDEX tuples_object_rel_idx ON tuples (object_type, object_id, relation, created_revision);
-- Reverse path: cache-invalidation closure and "what can this subject reach".
CREATE INDEX tuples_subject_idx ON tuples (subject_key) WHERE deleted_revision IS NULL;
CREATE INDEX tuples_expiry_idx ON tuples (expires_at) WHERE deleted_revision IS NULL AND expires_at IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Attributes for ABAC (principals and resources share one table, keyed type:id)
-- ---------------------------------------------------------------------------
CREATE TABLE entity_attributes (
  entity      TEXT PRIMARY KEY,
  attributes  JSONB       NOT NULL DEFAULT '{}',
  updated_by  TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Immutable audit trail of every access decision
-- ---------------------------------------------------------------------------
CREATE TABLE audit_logs (
  id                      BIGSERIAL PRIMARY KEY,
  decision_id             UUID        NOT NULL UNIQUE,
  timestamp               TIMESTAMPTZ NOT NULL,
  request_id              TEXT,
  principal_id            TEXT        NOT NULL,
  resource_id             TEXT        NOT NULL,
  action                  TEXT        NOT NULL,
  decision                TEXT        NOT NULL CHECK (decision IN ('ALLOW', 'DENY')),
  policy_version          TEXT        NOT NULL,
  model_version           INTEGER     NOT NULL,
  revision                BIGINT      NOT NULL,
  evaluation_duration_ms  NUMERIC(10, 3) NOT NULL,
  source                  TEXT        NOT NULL,   -- pdp | gateway-cache
  cached                  BOOLEAN     NOT NULL DEFAULT false,
  simulated               BOOLEAN     NOT NULL DEFAULT false,
  reasons                 JSONB       NOT NULL DEFAULT '[]',
  environment             JSONB       NOT NULL DEFAULT '{}',
  attributes              JSONB       NOT NULL DEFAULT '{}',  -- ABAC attributes as evaluated, for faithful replay
  ingested_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX audit_logs_ts_brin ON audit_logs USING BRIN (timestamp);
CREATE INDEX audit_logs_ts_idx ON audit_logs (timestamp DESC);
CREATE INDEX audit_logs_principal_idx ON audit_logs (principal_id, timestamp DESC);
CREATE INDEX audit_logs_resource_idx ON audit_logs (resource_id, timestamp DESC);

CREATE FUNCTION audit_logs_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only (% not permitted)', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_logs_no_update_delete
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION audit_logs_immutable();

CREATE TRIGGER audit_logs_no_truncate
  BEFORE TRUNCATE ON audit_logs
  FOR EACH STATEMENT EXECUTE FUNCTION audit_logs_immutable();
