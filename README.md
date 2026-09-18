# Permission System

A production-style authorization platform that separates **enforcement**, **decision making** and
**storage**:

- A Zanzibar-style **ReBAC** engine: relationship tuples, nested groups, folder inheritance, exclusions, wildcards.
- **ABAC** context evaluated by **OPA**: IP ranges/VPN, geo-fencing, device health, business hours, suspended principals.
- **Just-in-time** grants that expire on their own.
- A **Redis** decision cache with **event-driven invalidation** over RabbitMQ, including a transactional outbox.
- An **immutable audit trail** of every decision, with **time-travel replay** that re-evaluates a past decision exactly as it was made.
- A **Next.js admin dashboard** (Tailwind and TanStack Table).

```
                     ┌──────────────────────────────────────────┐
                     │  ADMIN DASHBOARD  (Next.js, :3000)       │
                     └────────────────────┬─────────────────────┘
                                          │ /admin API (server-side proxy, admin key)
┌──────────────┐  JWT  ┌──────────────────▼───────────┐   ┌───────────────────────────┐
│  Client App  │──────>│ GATEWAY / PEP  (:8080)       │──>│ demo-api (upstream, :8090)│
└──────────────┘       │ JWT verify → route → action  │   └───────────────────────────┘
                       │ L1 (per node) → Redis → PDP  │
                       └───────┬──────────────┬───────┘
                   cache get/set│              │ POST /v1/check (on miss)
                       ┌───────▼──────┐ ┌─────▼───────────────────────────┐   ┌─────────┐
                       │    REDIS     │ │ PDP (:8081)                     │──>│   OPA   │
                       │ decisions +  │ │ ReBAC engine @ snapshot revision│   │ (ABAC)  │
                       │ reverse index│ │ + contextual policy + TTL       │   └─────────┘
                       └───────▲──────┘ └─────┬──────────────┬────────────┘
                     purge keys│              │ tuples/models│ changelog = outbox
                       ┌───────┴──────┐       ▼              ▼
                       │ WORKER(:8082)│  ┌────────────────────────────┐
                       │ invalidation │◄─│ RabbitMQ  authz.policy     │ fanout permission.updated
                       │ audit ingest │◄─│           authz.audit      │ decision records
                       └───────┬──────┘  └────────────────────────────┘
                               │ batched INSERT
                               ▼
                       ┌────────────────────────────┐
                       │ PostgreSQL: tuples (versioned), models (versioned),
                       │ changelog/outbox, attributes, audit_logs (append-only)
                       └────────────────────────────┘
```

## Quick start

Requirements: Docker Desktop and Node 20+.

```bash
npm install
docker compose up -d --build     # postgres, redis, rabbitmq, opa, migrate, pdp, gateway, worker, demo-api, dashboard
npm run seed                     # demo model, relationships and attributes (through the admin API)
npm run smoke                    # end-to-end checks + latency sample
```

| URL | What |
|---|---|
| http://localhost:3000 | Admin dashboard |
| http://localhost:8080 | Gateway (PEP). Everything under `/api/*` is enforced |
| http://localhost:8081 | PDP (`/v1/check`, `/admin/*`, `/metrics`) |
| http://localhost:15672 | RabbitMQ management (authz / authz) |

Try it yourself:

```bash
TOKEN=$(node scripts/token.mjs alex)
curl -i -H "Authorization: Bearer $TOKEN" localhost:8080/api/docs/readme              # 200, x-authz-cache: miss
curl -i -H "Authorization: Bearer $TOKEN" localhost:8080/api/docs/readme              # 200, x-authz-cache: l1 or redis
curl -i -X POST -H "Authorization: Bearer $TOKEN" -H "X-Forwarded-For: 203.0.113.9" \
     localhost:8080/api/docs/readme/share                                              # 403: admin action outside VPN
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
     -d '{"action":"can_admin","resource":"database:prod"}' localhost:8080/authz/check    # "may I?" for UIs
```

### Local development without app containers

```bash
npm run infra:up                 # only postgres, redis, rabbitmq, opa
npm run migrate
npm run dev:pdp & npm run dev:worker & npm run dev:demo-api & JWT_SECRET=dev-jwt-secret-change-me-at-least-32-bytes npm run dev:gateway
npm run dev:dashboard
npm test                         # unit tests (engine, decider, gateway authorizer, router)
docker run --rm -v "$PWD/policies/opa:/p" openpolicyagent/opa:1.0.0 test /p -v   # Rego policy tests
```

With a native `opa` binary, run `opa test policies/opa -v` using a **relative** path. On Windows, OPA
reads `C:/...` as its `prefix:path` syntax and mounts `data.json` under `data.C`. When an OPA server
is running on `127.0.0.1:8181`, `npm test` also runs the PDP↔OPA contract tests in
`services/pdp/src/opa.integration.test.ts`. Otherwise they are skipped.

## Repository layout

```
packages/shared      Model/tuple/decision types, zod schemas, cache keys, event contracts, resilient AMQP client
services/pdp         Policy Decision Point: ReBAC engine, OPA client, decider, store, outbox relay, admin API
services/gateway     Policy Enforcement Point: JWT, route→(action, resource) mapping, L1+Redis cache, proxy
services/worker      permission.updated → cache purge; audit queue → batched Postgres inserts
services/demo-api    Sample upstream that trusts only the gateway
apps/dashboard       Next.js admin UI
policies/model.json  Demo authorization model
policies/opa         Rego contextual policy, config data, policy tests
db/migrations        SQL schema
scripts              migrate, seed, token, smoke
```

## How a request is decided

1. **Interception.** The gateway verifies the JWT (HS256 secret or JWKS) and maps the route to an
   action and a resource via [routes.json](services/gateway/routes.json). For example,
   `PUT /api/docs/:id` maps to `can_edit` on `doc:{id}`. A route with no rule gets a 403, so access is
   denied by default.
2. **Cache.** The key is `authz:d:{subject}:{action}:{resource}:{ctxHash}`. `ctxHash` covers only the
   context attributes that can change a decision: IP, country and device posture. The lookup order is
   the node-local L1 cache (a few seconds), then Redis.
3. **Decision.** On a miss, the PDP reads the latest committed revision and model version in one
   query. It evaluates the relationship graph pinned to that snapshot. If ReBAC allows, it sends
   principal attributes, resource attributes and the environment to OPA. **OPA can only veto access;
   it never grants it.**
4. **Return.** The PDP returns `ALLOW`/`DENY`, the reasons, `policyVersion`
   (`model-vN.rev-R.opa-X`) and a cache TTL. The TTL is never longer than the time left on any JIT
   grant it consulted. It is 0 when the decision can't be trusted for long: OPA was down, the depth
   limit was hit, or the request was a simulation. Every decision, including cache hits, is published
   for audit.

Failure modes are explicit. If the PDP or OPA is unreachable, the request is **denied** (fail
closed). If Redis is unreachable, the gateway **degrades to asking the PDP**.

## Authorization model (ReBAC)

Tuples have the form `(subject) -[relation]-> (object)`, for example `(user:alex) -[editor]-> (doc:readme)`.
A subject can be a user, a userset (`team:eng#member`) or a wildcard (`user:*`). Relations are
defined with userset rewrites:

| Rewrite | Meaning | Example |
|---|---|---|
| `this` | direct tuples of the listed subject types | `owner: { this: ["user", "team#member"] }` |
| `computed` | another relation on the same object | `can_view: { computed: "viewer" }` |
| `ttu` | follow a relation to a parent and check a relation there | `{ ttu: { tupleset: "parent", computed: "editor" } }` |
| `union` / `intersection` / `exclusion` | set algebra | `can_view = viewer − blocked` |

With the demo model: alex is a member of `team:engineering`, the team owns `folder:x`, and
`doc:readme` has `parent folder:x`. So alex can **edit** `doc:readme` without any tuple on the
document itself. The engine memoises sub-problems, detects cycles, and **fails closed** at a depth
limit (default 25). Tuples that the current model no longer allows are ignored.

`adminRelations` on a type marks actions such as `can_share` or `can_delete` as administrative. The
OPA policy then requires the corporate network for those actions.

## Contextual policy (ABAC with OPA)

[authz.rego](policies/opa/authz.rego) and [data.json](policies/opa/data.json) implement:

- **IP range / VPN**: administrative actions only from `corporate_cidrs`.
- **Geo-fencing**: `blocked_countries`, and per-resource `allowed_countries`.
- **Device health**: resources with `sensitivity` of `high` or `critical` need a managed, compliant device patched within 30 days. Device posture comes only from a **signed JWT claim** (`device`), never from client headers.
- **Time-based**: resources marked `business_hours_only`.
- **Principal status**: `suspended` or `disabled` principals are denied.

Attributes are managed in the dashboard or with `PUT /admin/attributes/{entity}`.

## Just-in-time access

A tuple can carry `expiresAt` (in the dashboard, "Access window"). Expired tuples stop matching
immediately, because every read is filtered by the evaluation time. Cache TTLs are capped at the
expiry. A sweeper soft-deletes expired tuples, keeping their history, and announces the change.

## Cache invalidation across nodes

1. Every admin write runs in one transaction. The transaction takes a writer advisory lock so
   revisions commit in order, updates tuples, models or attributes, and appends a **changelog** row.
   The changelog is also the **transactional outbox**.
2. After the commit, the PDP publishes `permission.updated` to the `authz.policy` fanout exchange.
   An outbox relay republishes any row whose publish was missed, for example after a crash.
3. The **worker** first raises `authz:minrev`. The gateway caches results with an atomic
   *set-if-fresh* Lua script that refuses results older than `minrev`. This closes the race where a
   slow evaluation at revision N would be cached just after N+1 was purged.
4. The worker computes the **downstream closure** of the changed objects with a recursive CTE, then
   deletes those objects' cached decisions through a reverse index (`authz:idx:{object}`), without
   `KEYS` or `SCAN`. The closure is complete for the following reason. A decision on X can only
   depend on a tuple on O if X is reachable from O. That happens when O is a parent of X, or a team
   that holds a role on X. Model changes and principal-attribute changes flush the whole cache.
5. Every gateway node consumes its own exclusive queue and drops its L1 cache on any event.

`npm run smoke` checks this. It revokes a team's folder ownership and verifies that a cached ALLOW
turns into a DENY on the next request.

## Audit trail and time-travel debugging

- `audit_logs` is append-only: triggers reject `UPDATE`, `DELETE` and `TRUNCATE`. Each row stores
  `timestamp`, `principal_id`, `resource_id`, `action`, `decision`, `policy_version`, `model_version`,
  `revision`, `evaluation_duration_ms`, `source` (pdp or gateway-cache), the environment, and the
  ABAC attributes as they were evaluated.
- Decisions travel over RabbitMQ and are inserted in batches, so the decision path never waits on
  audit I/O. If the broker is down, the PDP writes directly to Postgres. Decision ids make every path
  idempotent.
- Tuples are **versioned, never destroyed**: they carry `created_revision` and `deleted_revision`.
  Models are immutable versions. **Replay** (`POST /admin/audit/{id}/replay`, or the button in the
  Audit page) re-evaluates at the recorded revision, model version, clock and attributes, with a full
  trace. It compares the result with today's outcome and lists the changes in between.
- The **Simulator** (`POST /admin/simulate`) answers what-if questions with any context. It can also
  evaluate the relationship graph as it was at a given wall-clock time (`asOf`).

## APIs

**PDP** (`Authorization: Bearer $PDP_SERVICE_TOKEN` for `/v1`, `Bearer $ADMIN_API_KEY` for `/admin`)

| Method | Path | |
|---|---|---|
| POST | `/v1/check` | `{subject, action, resource, environment}` → decision |
| GET/PUT | `/admin/model`, GET `/admin/models[/:v]` | active model, publish a new version, history |
| GET/POST | `/admin/tuples`, DELETE `/admin/tuples/:id` | list, filter, write or delete, with `expiresAt` for JIT |
| GET/PUT/DELETE | `/admin/attributes[/:entity]` | ABAC attributes |
| GET | `/admin/audit`, `/admin/audit/:id` | query the audit trail |
| POST | `/admin/audit/:id/replay` | time-travel replay |
| POST | `/admin/simulate` | what-if evaluation with trace |
| GET | `/admin/stats`, `/admin/changes` | dashboard statistics, changelog |

**Gateway**: `/api/*` (enforced proxy), `POST /authz/check`, `POST /authz/batch-check`, `/healthz`,
`/readyz`, `/metrics`.

## Configuration

| Variable | Service | Default |
|---|---|---|
| `ADMIN_API_KEY` | pdp, dashboard | `dev-admin-key` |
| `PDP_SERVICE_TOKEN` | pdp, gateway | `dev-service-token` |
| `JWT_SECRET` / `JWT_JWKS_URL`, `JWT_ISSUER`, `JWT_AUDIENCE` | gateway | dev secret |
| `TRUST_PROXY` | gateway | `loopback,uniquelocal` (compose sets `true` for demos) |
| `GEO_HEADER` | gateway | `x-geo-country` |
| `DECISION_CACHE_TTL_SECONDS`, `MAX_CHECK_DEPTH`, `OPA_TIMEOUT_MS` | pdp | 60, 25, 250 |
| `L1_CACHE_TTL_MS`, `MAX_CACHE_TTL_SECONDS`, `PDP_TIMEOUT_MS` | gateway | 2000, 300, 1500 |
| `DASHBOARD_USER` / `DASHBOARD_PASSWORD` | dashboard | unset (basic auth off) |

## Production checklist

- Replace every default secret. Use JWKS from your IdP. Put the dashboard behind SSO.
- Set `TRUST_PROXY` to your load balancer's range **only**. The demo trusts `X-Forwarded-For` from anyone so you can simulate IPs.
- Make the upstream reachable only from the gateway (network policy or mTLS). It trusts `x-user-id`, and the gateway strips client-supplied copies.
- The atomic cache script assumes standalone or Sentinel Redis. For Redis Cluster, hash-tag keys per resource and keep `minrev` per slot.
- Partition `audit_logs` by month, or ship it to ClickHouse at high volume. Give the worker's DB role `INSERT` only on it.
- Scrape `/metrics` on pdp, gateway and worker. The worker exports invalidation lag and purged keys.
