"use client";

import { useCallback, useEffect, useState } from "react";

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly details: string[] = [],
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const res = await fetch(`/api/pdp/${path}`, {
    method: init?.method ?? "GET",
    headers: init?.body !== undefined ? { "content-type": "application/json" } : undefined,
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    cache: "no-store",
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const details = Array.isArray(data?.details) ? data.details.map((d: unknown) => (typeof d === "string" ? d : JSON.stringify(d))) : [];
    throw new ApiError(data?.error ?? `HTTP ${res.status}`, res.status, details);
  }
  return data as T;
}

export function useApi<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    if (!path) return;
    setLoading(true);
    try {
      setData(await api<T>(path));
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError ? e : new ApiError(String(e), 0));
    } finally {
      setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    void load();
  }, [load]);

  return { data, error, loading, reload: load };
}

export function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") s.set(k, String(v));
  const str = s.toString();
  return str ? `?${str}` : "";
}

export function relativeTime(iso: string): string {
  const diff = Date.parse(iso) - Date.now();
  const abs = Math.abs(diff);
  const units: [number, Intl.RelativeTimeFormatUnit][] = [
    [86_400_000, "day"],
    [3_600_000, "hour"],
    [60_000, "minute"],
    [1000, "second"],
  ];
  const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  for (const [ms, unit] of units) if (abs >= ms || unit === "second") return rtf.format(Math.round(diff / ms), unit);
  return iso;
}

// Types mirrored from the PDP API.
export interface Tuple {
  id: string;
  object: string;
  relation: string;
  subject: string;
  expiresAt: string | null;
  createdAt: string;
  createdRevision: number;
  deletedRevision: number | null;
  createdBy: string | null;
  reason: string | null;
}

export interface TraceNode {
  kind: string;
  label: string;
  result: boolean;
  tuples?: string[];
  children?: TraceNode[];
}

export interface DecisionResult {
  decision: "ALLOW" | "DENY";
  allowed: boolean;
  reasons: string[];
  explanation: string[];
  policyVersion: string;
  modelVersion: number;
  revision: number;
  evaluationDurationMs: number;
  cacheTtlSeconds: number;
  decisionId: string;
  trace?: TraceNode;
  attributes: { principal: Record<string, unknown>; resource: Record<string, unknown> };
}

export interface AuditEntry {
  id: number;
  decisionId: string;
  timestamp: string;
  requestId: string | null;
  principalId: string;
  resourceId: string;
  action: string;
  decision: "ALLOW" | "DENY";
  policyVersion: string;
  modelVersion: number;
  revision: number;
  evaluationDurationMs: number;
  source: string;
  cached: boolean;
  simulated: boolean;
  reasons: string[];
  environment: Record<string, unknown>;
  attributes: Record<string, unknown>;
}

export interface Change {
  revision: number;
  change: string;
  objects: string[];
  details: Record<string, unknown>;
  actor: string | null;
  createdAt: string;
  publishedAt: string | null;
}
