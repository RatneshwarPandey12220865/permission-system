"use client";

import { useState } from "react";
import type { DecisionResult } from "@/lib/api";
import { DecisionBadge, Mono, TraceTree } from "./ui";

export function DecisionView({ title, result }: { title: string; result: DecisionResult }) {
  const [showTrace, setShowTrace] = useState(true);
  return (
    <div className="card p-4">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold">{title}</h3>
        <DecisionBadge decision={result.decision} />
        <span className="ml-auto text-xs text-ink-3">
          <Mono>{result.policyVersion}</Mono> · {result.evaluationDurationMs.toFixed(2)} ms
          {result.cacheTtlSeconds > 0 ? ` · cacheable ${result.cacheTtlSeconds}s` : ""}
        </span>
      </div>
      <ul className="mb-3 list-disc space-y-0.5 pl-5 text-sm text-ink-2">
        {result.reasons.map((r) => (
          <li key={r}>{r}</li>
        ))}
      </ul>
      {(Object.keys(result.attributes?.principal ?? {}).length > 0 || Object.keys(result.attributes?.resource ?? {}).length > 0) && (
        <div className="mb-3 text-xs text-ink-2">
          Attributes evaluated: <Mono>{JSON.stringify(result.attributes)}</Mono>
        </div>
      )}
      {result.trace && (
        <>
          <button className="mb-2 text-xs text-accent hover:underline" onClick={() => setShowTrace((s) => !s)}>
            {showTrace ? "Hide" : "Show"} evaluation trace
          </button>
          {showTrace && (
            <div className="max-h-[420px] overflow-auto rounded-md bg-surface-2 p-3">
              <TraceTree node={result.trace} />
            </div>
          )}
        </>
      )}
    </div>
  );
}
