"use client";

import type { ReactNode } from "react";
import type { TraceNode } from "@/lib/api";

export function PageHeader({ title, description, actions }: { title: string; description?: string; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {description && <p className="mt-1 max-w-3xl text-sm text-ink-2">{description}</p>}
      </div>
      {actions && <div className="flex gap-2">{actions}</div>}
    </div>
  );
}

export function DecisionBadge({ decision }: { decision: "ALLOW" | "DENY" }) {
  const allow = decision === "ALLOW";
  return (
    <span
      className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[11px] font-semibold ${
        allow ? "bg-allow-bg text-allow" : "bg-deny-bg text-deny"
      }`}
    >
      <span aria-hidden>{allow ? "✓" : "✕"}</span>
      {decision}
    </span>
  );
}

export function Pill({ children, tone = "neutral" }: { children: ReactNode; tone?: "neutral" | "warn" | "accent" }) {
  const cls =
    tone === "warn" ? "bg-warn-bg text-warn" : tone === "accent" ? "bg-accent/15 text-accent" : "bg-surface-2 text-ink-2";
  return <span className={`inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-medium ${cls}`}>{children}</span>;
}

export function Mono({ children }: { children: ReactNode }) {
  return <span className="font-mono text-[12.5px]">{children}</span>;
}

export function ErrorBox({ error }: { error: { message: string; details?: string[] } | null }) {
  if (!error) return null;
  return (
    <div role="alert" className="mb-4 rounded-md border border-deny/30 bg-deny-bg px-3 py-2 text-sm text-deny">
      <div className="font-medium">{error.message}</div>
      {error.details && error.details.length > 0 && (
        <ul className="mt-1 list-disc pl-5 font-mono text-xs">
          {error.details.map((d) => (
            <li key={d}>{d}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function StatTile({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="card p-4">
      <div className="text-xs font-medium text-ink-2">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums">{value}</div>
      {sub && <div className="mt-0.5 text-xs text-ink-3">{sub}</div>}
    </div>
  );
}

/** Renders the PDP's evaluation trace as an indented tree; the path that granted access is emphasised. */
export function TraceTree({ node, depth = 0 }: { node: TraceNode; depth?: number }) {
  return (
    <div className={depth ? "ml-4 border-l border-line pl-3" : ""}>
      <div className="flex items-start gap-2 py-0.5 font-mono text-[12px]">
        <span aria-label={node.result ? "true" : "false"} className={node.result ? "text-allow" : "text-deny"}>
          {node.result ? "✓" : "✕"}
        </span>
        <span className="text-ink-3">{node.kind}</span>
        <span className={node.result ? "font-medium text-ink" : "text-ink-2"}>{node.label}</span>
        {node.tuples && node.tuples.length > 0 && <span className="text-allow">[{node.tuples.join(", ")}]</span>}
      </div>
      {node.children?.map((c, i) => <TraceTree key={i} node={c} depth={depth + 1} />)}
    </div>
  );
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="block">
      <span className="label">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-[11px] text-ink-3">{hint}</span>}
    </label>
  );
}
