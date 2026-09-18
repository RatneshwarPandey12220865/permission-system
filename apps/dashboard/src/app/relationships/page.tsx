"use client";

import { createColumnHelper } from "@tanstack/react-table";
import { useMemo, useState } from "react";
import { DataTable } from "@/components/data-table";
import { ErrorBox, Field, Mono, PageHeader, Pill } from "@/components/ui";
import { api, ApiError, qs, relativeTime, useApi, type Tuple } from "@/lib/api";

const col = createColumnHelper<Tuple>();
const PAGE = 50;

const EXPIRY_PRESETS = [
  { label: "Permanent", hours: 0 },
  { label: "1 hour", hours: 1 },
  { label: "2 hours", hours: 2 },
  { label: "8 hours", hours: 8 },
  { label: "24 hours", hours: 24 },
  { label: "7 days", hours: 168 },
];

export default function RelationshipsPage() {
  const [filters, setFilters] = useState({ object: "", relation: "", subject: "", includeDeleted: false, onlyExpiring: false });
  const [applied, setApplied] = useState(filters);
  const [offset, setOffset] = useState(0);
  const list = useApi<{ items: Tuple[]; total: number }>(`tuples${qs({ ...applied, includeDeleted: applied.includeDeleted || undefined, onlyExpiring: applied.onlyExpiring || undefined, limit: PAGE, offset })}`);

  const [form, setForm] = useState({ subject: "", relation: "", object: "", hours: 0, reason: "" });
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const write = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const expiresAt = form.hours ? new Date(Date.now() + form.hours * 3_600_000).toISOString() : undefined;
      const res = await api<{ revision: number }>("tuples", {
        method: "POST",
        body: { writes: [{ subject: form.subject.trim(), relation: form.relation.trim(), object: form.object.trim(), expiresAt }], reason: form.reason || undefined },
      });
      setNotice(`Written at revision ${res.revision}. Affected cache entries are being purged.`);
      setForm((f) => ({ ...f, subject: "", reason: "" }));
      void list.reload();
    } catch (err) {
      setError(err as ApiError);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (t: Tuple) => {
    if (!confirm(`Delete ${t.subject} → ${t.relation} → ${t.object}?`)) return;
    try {
      const res = await api<{ revision: number }>(`tuples/${t.id}`, { method: "DELETE" });
      setNotice(`Deleted at revision ${res.revision}.`);
      void list.reload();
    } catch (err) {
      setError(err as ApiError);
    }
  };

  const columns = useMemo(
    () => [
      col.accessor("subject", { header: "Subject", cell: (c) => <Mono>{c.getValue()}</Mono> }),
      col.accessor("relation", { header: "Relation", cell: (c) => <Pill tone="accent">{c.getValue()}</Pill> }),
      col.accessor("object", { header: "Object", cell: (c) => <Mono>{c.getValue()}</Mono> }),
      col.accessor("expiresAt", {
        header: "Expires",
        cell: (c) => {
          const v = c.getValue();
          if (!v) return <span className="text-ink-3">—</span>;
          const past = Date.parse(v) < Date.now();
          return <Pill tone="warn">{past ? "expired" : "JIT"} {relativeTime(v)}</Pill>;
        },
      }),
      col.accessor("createdRevision", {
        header: "Revision",
        cell: (c) => (
          <span className="tabular-nums text-ink-2">
            {c.getValue()}
            {c.row.original.deletedRevision ? ` → deleted @${c.row.original.deletedRevision}` : ""}
          </span>
        ),
      }),
      col.accessor("createdBy", { header: "By", cell: (c) => <span className="text-xs text-ink-2">{c.getValue() ?? "—"}</span> }),
      col.display({
        id: "actions",
        header: "",
        cell: (c) =>
          c.row.original.deletedRevision ? null : (
            <button className="text-xs text-deny hover:underline" onClick={() => void remove(c.row.original)}>
              Delete
            </button>
          ),
      }),
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  return (
    <>
      <PageHeader
        title="Relationships"
        description="Relationship tuples: (subject) —[relation]→ (object). Usersets like team:eng#member grant to every member; user:* grants to everyone. Every change gets a revision and is broadcast to invalidate caches."
      />
      <ErrorBox error={error} />
      {notice && <div className="mb-4 rounded-md bg-allow-bg px-3 py-2 text-sm text-allow">{notice}</div>}

      <form onSubmit={write} className="card mb-4 grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-6">
        <Field label="Subject">
          <input className="input font-mono" required placeholder="user:alex or team:eng#member" value={form.subject} onChange={(e) => setForm({ ...form, subject: e.target.value })} />
        </Field>
        <Field label="Relation">
          <input className="input font-mono" required placeholder="editor" value={form.relation} onChange={(e) => setForm({ ...form, relation: e.target.value })} />
        </Field>
        <Field label="Object">
          <input className="input font-mono" required placeholder="doc:readme" value={form.object} onChange={(e) => setForm({ ...form, object: e.target.value })} />
        </Field>
        <Field label="Access window">
          <select className="input" value={form.hours} onChange={(e) => setForm({ ...form, hours: Number(e.target.value) })}>
            {EXPIRY_PRESETS.map((p) => (
              <option key={p.hours} value={p.hours}>
                {p.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Reason (audit)">
          <input className="input" placeholder="INC-1234 on-call access" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
        </Field>
        <div className="flex items-end">
          <button className="btn w-full justify-center" disabled={busy}>
            {form.hours ? "Grant JIT access" : "Write tuple"}
          </button>
        </div>
      </form>

      <form
        className="mb-3 flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setOffset(0);
          setApplied(filters);
        }}
      >
        <input className="input max-w-52 font-mono" placeholder="object e.g. doc:readme" value={filters.object} onChange={(e) => setFilters({ ...filters, object: e.target.value })} />
        <input className="input max-w-40 font-mono" placeholder="relation" value={filters.relation} onChange={(e) => setFilters({ ...filters, relation: e.target.value })} />
        <input className="input max-w-52 font-mono" placeholder="subject e.g. user:alex" value={filters.subject} onChange={(e) => setFilters({ ...filters, subject: e.target.value })} />
        <label className="flex items-center gap-1.5 text-xs text-ink-2">
          <input type="checkbox" checked={filters.onlyExpiring} onChange={(e) => setFilters({ ...filters, onlyExpiring: e.target.checked })} /> JIT only
        </label>
        <label className="flex items-center gap-1.5 text-xs text-ink-2">
          <input type="checkbox" checked={filters.includeDeleted} onChange={(e) => setFilters({ ...filters, includeDeleted: e.target.checked })} /> Include history
        </label>
        <button className="btn-ghost">Filter</button>
      </form>

      <ErrorBox error={list.error} />
      <DataTable data={list.data?.items ?? []} columns={columns} getRowId={(t) => t.id} empty={list.loading ? "Loading…" : "No tuples match"} />
      <div className="mt-3 flex items-center justify-between text-xs text-ink-2">
        <span>
          {list.data ? `${offset + 1}–${Math.min(offset + PAGE, list.data.total)} of ${list.data.total}` : ""}
        </span>
        <div className="flex gap-2">
          <button className="btn-ghost" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
            Previous
          </button>
          <button className="btn-ghost" disabled={!list.data || offset + PAGE >= list.data.total} onClick={() => setOffset(offset + PAGE)}>
            Next
          </button>
        </div>
      </div>
    </>
  );
}
