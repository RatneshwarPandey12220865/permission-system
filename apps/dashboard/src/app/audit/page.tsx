"use client";

import { createColumnHelper } from "@tanstack/react-table";
import { useState } from "react";
import { DataTable } from "@/components/data-table";
import { DecisionView } from "@/components/decision-view";
import { DecisionBadge, ErrorBox, Mono, PageHeader, Pill } from "@/components/ui";
import { api, ApiError, qs, relativeTime, useApi, type AuditEntry, type Change, type DecisionResult } from "@/lib/api";

const col = createColumnHelper<AuditEntry>();

interface Replay {
  original: AuditEntry;
  replay: DecisionResult;
  current: DecisionResult;
  reproduced: boolean;
  changedSince: boolean;
  changesSince: Change[];
}

const columns = [
  col.accessor("timestamp", {
    header: "Time",
    cell: (c) => (
      <span className="text-xs text-ink-2" title={c.getValue()}>
        {new Date(c.getValue()).toLocaleTimeString()} <span className="text-ink-3">({relativeTime(c.getValue())})</span>
      </span>
    ),
  }),
  col.accessor("decision", { header: "Decision", cell: (c) => <DecisionBadge decision={c.getValue()} /> }),
  col.accessor("principalId", { header: "Principal", cell: (c) => <Mono>{c.getValue()}</Mono> }),
  col.accessor("action", { header: "Action", cell: (c) => <Mono>{c.getValue()}</Mono> }),
  col.accessor("resourceId", { header: "Resource", cell: (c) => <Mono>{c.getValue()}</Mono> }),
  col.accessor("source", { header: "Source", cell: (c) => <Pill tone={c.row.original.cached ? "accent" : "neutral"}>{c.row.original.cached ? "cache" : "pdp"}</Pill> }),
  col.accessor("evaluationDurationMs", { header: "ms", cell: (c) => <span className="tabular-nums text-ink-2">{c.getValue().toFixed(3)}</span> }),
  col.accessor("policyVersion", { header: "Policy version", cell: (c) => <span className="font-mono text-[11px] text-ink-3">{c.getValue()}</span> }),
];

export default function AuditPage() {
  const [filters, setFilters] = useState({ principal: "", resource: "", action: "", decision: "" });
  const [applied, setApplied] = useState(filters);
  const [before, setBefore] = useState<number | undefined>();
  const list = useApi<AuditEntry[]>(`audit${qs({ ...applied, limit: 100, before })}`);
  const [selected, setSelected] = useState<AuditEntry | null>(null);
  const [replay, setReplay] = useState<Replay | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);

  const runReplay = async (entry: AuditEntry) => {
    setBusy(true);
    setError(null);
    try {
      setReplay(await api<Replay>(`audit/${entry.decisionId}/replay`, { method: "POST", body: {} }));
    } catch (err) {
      setError(err as ApiError);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader
        title="Audit trail"
        description="Every decision — from the PDP or served from cache — is recorded immutably with the model version, relationship revision, context and evaluation time. Select one to replay it exactly as it was evaluated, and compare with today."
      />
      <form
        className="mb-3 flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setBefore(undefined);
          setApplied(filters);
        }}
      >
        <input className="input max-w-44 font-mono" placeholder="principal user:alex" value={filters.principal} onChange={(e) => setFilters({ ...filters, principal: e.target.value })} />
        <input className="input max-w-44 font-mono" placeholder="resource doc:readme" value={filters.resource} onChange={(e) => setFilters({ ...filters, resource: e.target.value })} />
        <input className="input max-w-36 font-mono" placeholder="action" value={filters.action} onChange={(e) => setFilters({ ...filters, action: e.target.value })} />
        <select className="input max-w-32" value={filters.decision} onChange={(e) => setFilters({ ...filters, decision: e.target.value })}>
          <option value="">Any decision</option>
          <option value="ALLOW">ALLOW</option>
          <option value="DENY">DENY</option>
        </select>
        <button className="btn-ghost">Filter</button>
        <button type="button" className="btn-ghost" onClick={() => void list.reload()}>
          Refresh
        </button>
      </form>

      <ErrorBox error={error ?? list.error} />
      <DataTable
        data={list.data ?? []}
        columns={columns}
        getRowId={(r) => r.decisionId}
        selectedId={selected?.decisionId}
        onRowClick={(r) => {
          setSelected(r);
          setReplay(null);
        }}
        empty={list.loading ? "Loading…" : "No decisions recorded"}
      />
      <div className="mt-3 flex justify-end gap-2">
        {before && (
          <button className="btn-ghost" onClick={() => setBefore(undefined)}>
            Newest
          </button>
        )}
        <button className="btn-ghost" disabled={!list.data || list.data.length < 100} onClick={() => setBefore(list.data?.at(-1)?.id)}>
          Older
        </button>
      </div>

      {selected && (
        <section className="card mt-4 p-4">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold">Decision</h2>
            <Mono>{selected.decisionId}</Mono>
            <DecisionBadge decision={selected.decision} />
            <button className="btn ml-auto" disabled={busy} onClick={() => void runReplay(selected)}>
              {busy ? "Replaying…" : "Replay (time-travel)"}
            </button>
          </div>
          <dl className="grid gap-x-6 gap-y-1 text-xs sm:grid-cols-2">
            <Row k="Request" v={selected.requestId ?? "—"} />
            <Row k="Evaluated at" v={selected.timestamp} />
            <Row k="Model / revision" v={`v${selected.modelVersion} / rev ${selected.revision}`} />
            <Row k="Source" v={selected.source} />
            <Row k="Environment" v={JSON.stringify(selected.environment)} />
            <Row k="Attributes" v={JSON.stringify(selected.attributes)} />
          </dl>
          <ul className="mt-3 list-disc pl-5 text-sm text-ink-2">
            {selected.reasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>

          {replay && (
            <div className="mt-4 space-y-3">
              <div className={`rounded-md px-3 py-2 text-sm ${replay.reproduced ? "bg-allow-bg text-allow" : "bg-warn-bg text-warn"}`}>
                {replay.reproduced
                  ? "✓ Reproduced: replaying at the recorded revision, model, clock and attributes yields the same decision."
                  : "⚠ Not reproduced: the replay differs from the recorded decision (e.g. it was served from a cache entry that predates a change, or the contextual policy code changed)."}
                {replay.changedSince && " Evaluated today, the outcome is different — see the changes below."}
              </div>
              <div className="grid gap-3 xl:grid-cols-2">
                <DecisionView title={`Then (rev ${replay.replay.revision})`} result={replay.replay} />
                <DecisionView title={`Now (rev ${replay.current.revision})`} result={replay.current} />
              </div>
              {replay.changesSince.length > 0 && (
                <div className="card p-4">
                  <h3 className="mb-2 text-sm font-semibold">Policy changes since this decision</h3>
                  <ul className="space-y-1 text-xs">
                    {replay.changesSince.map((c) => (
                      <li key={c.revision} className="flex flex-wrap gap-2">
                        <Mono>rev {c.revision}</Mono>
                        <Pill>{c.change}</Pill>
                        <span className="font-mono text-ink-2">{c.objects.join(", ")}</span>
                        <span className="ml-auto text-ink-3">
                          {c.actor} · {relativeTime(c.createdAt)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </section>
      )}
    </>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex gap-2 py-0.5">
      <dt className="w-32 shrink-0 text-ink-3">{k}</dt>
      <dd className="min-w-0 break-all font-mono text-ink-2">{v}</dd>
    </div>
  );
}
