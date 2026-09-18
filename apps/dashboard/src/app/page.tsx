"use client";

import { useEffect } from "react";
import { DecisionsChart } from "@/components/decisions-chart";
import { ErrorBox, Mono, PageHeader, Pill, StatTile } from "@/components/ui";
import { relativeTime, useApi, type Change } from "@/lib/api";

interface Stats {
  last24h: { total: number; allowed: number; denied: number; cacheHitRatio: number; p50PdpMs: number; p95PdpMs: number; p95CachedMs: number };
  series: { bucket: string; allowed: number; denied: number }[];
  topDenied: { principal: string; action: string; resource: string; count: number }[];
  tuples: { live: number; jitActive: number };
  revision: number;
  modelVersion: number;
}

export default function OverviewPage() {
  const stats = useApi<Stats>("stats");
  const changes = useApi<Change[]>("changes?limit=12");

  useEffect(() => {
    const t = setInterval(() => {
      void stats.reload();
      void changes.reload();
    }, 10_000);
    return () => clearInterval(t);
  }, [stats.reload, changes.reload]);

  const s = stats.data;
  const fmtMs = (v: number) => (v < 1 ? `${(v * 1000).toFixed(0)} µs` : `${v.toFixed(2)} ms`);

  return (
    <>
      <PageHeader title="Overview" description="Authorization activity over the last 24 hours. Refreshes every 10 seconds." />
      <ErrorBox error={stats.error} />
      {s && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatTile label="Decisions (24h)" value={s.last24h.total.toLocaleString()} sub={`${s.last24h.allowed.toLocaleString()} allowed · ${s.last24h.denied.toLocaleString()} denied`} />
            <StatTile label="Cache hit ratio" value={`${(s.last24h.cacheHitRatio * 100).toFixed(1)}%`} sub={`p95 cached ${fmtMs(s.last24h.p95CachedMs)}`} />
            <StatTile label="PDP latency" value={fmtMs(s.last24h.p95PdpMs)} sub={`p95 · p50 ${fmtMs(s.last24h.p50PdpMs)}`} />
            <StatTile label="Relationships" value={s.tuples.live.toLocaleString()} sub={`${s.tuples.jitActive} active JIT grants · model v${s.modelVersion} · rev ${s.revision}`} />
          </div>

          <div className="mt-4 grid gap-4 xl:grid-cols-3">
            <section className="card p-4 xl:col-span-2">
              <h2 className="mb-3 text-sm font-semibold">Decisions per hour</h2>
              <DecisionsChart series={s.series} />
            </section>
            <section className="card p-4">
              <h2 className="mb-3 text-sm font-semibold">Most denied (24h)</h2>
              {s.topDenied.length === 0 && <p className="text-sm text-ink-3">No denials.</p>}
              <ul className="space-y-2">
                {s.topDenied.map((d) => (
                  <li key={`${d.principal}${d.action}${d.resource}`} className="flex items-start justify-between gap-2 text-xs">
                    <span className="min-w-0">
                      <Mono>{d.principal}</Mono> <span className="text-ink-3">→ {d.action} →</span> <Mono>{d.resource}</Mono>
                    </span>
                    <span className="tabular-nums text-ink-2">{d.count}</span>
                  </li>
                ))}
              </ul>
            </section>
          </div>
        </>
      )}

      <section className="card mt-4 p-4">
        <h2 className="mb-3 text-sm font-semibold">Recent policy changes</h2>
        <ul className="divide-y divide-line">
          {changes.data?.map((c) => (
            <li key={c.revision} className="flex flex-wrap items-center gap-2 py-2 text-xs">
              <Mono>rev {c.revision}</Mono>
              <Pill tone={c.change === "model.updated" ? "accent" : c.change === "tuple.expired" ? "warn" : "neutral"}>{c.change}</Pill>
              <span className="min-w-0 truncate font-mono text-ink-2">{c.objects.slice(0, 4).join(", ")}{c.objects.length > 4 ? ` +${c.objects.length - 4}` : ""}</span>
              <span className="ml-auto text-ink-3">
                {c.actor ?? "system"} · {relativeTime(c.createdAt)} {c.publishedAt ? "" : "· pending publish"}
              </span>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
