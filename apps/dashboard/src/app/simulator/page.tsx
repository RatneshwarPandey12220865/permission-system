"use client";

import { useState } from "react";
import { DecisionView } from "@/components/decision-view";
import { ErrorBox, Field, PageHeader } from "@/components/ui";
import { api, ApiError, type DecisionResult } from "@/lib/api";

const PRESETS = [
  { label: "Alex edits README (inherited via team → folder)", subject: "user:alex", action: "can_edit", resource: "doc:readme" },
  { label: "Bob views roadmap (blocked)", subject: "user:bob", action: "can_view", resource: "doc:roadmap" },
  { label: "Carol queries prod DB (needs healthy device)", subject: "user:carol", action: "can_query", resource: "database:prod" },
  { label: "Alex shares README (admin action, needs VPN)", subject: "user:alex", action: "can_share", resource: "doc:readme" },
  { label: "Dave edits roadmap (JIT grant)", subject: "user:dave", action: "can_edit", resource: "doc:roadmap" },
];

export default function SimulatorPage() {
  const [req, setReq] = useState({
    subject: "user:alex",
    action: "can_edit",
    resource: "doc:readme",
    ip: "10.1.2.3",
    country: "US",
    compliant: "",
    managed: "",
    patchAge: "",
    time: "",
    asOf: "",
  });
  const [result, setResult] = useState<DecisionResult | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof req) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setReq({ ...req, [k]: e.target.value });

  const run = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const device: Record<string, unknown> = {};
    if (req.compliant) device.compliant = req.compliant === "true";
    if (req.managed) device.managed = req.managed === "true";
    if (req.patchAge) device.osPatchAgeDays = Number(req.patchAge);
    try {
      setResult(
        await api<DecisionResult>("simulate", {
          method: "POST",
          body: {
            subject: req.subject.trim(),
            action: req.action.trim(),
            resource: req.resource.trim(),
            environment: {
              ...(req.ip ? { ip: req.ip } : {}),
              ...(req.country ? { country: req.country.toUpperCase() } : {}),
              ...(req.time ? { time: new Date(req.time).toISOString() } : {}),
              ...(Object.keys(device).length ? { device } : {}),
            },
            ...(req.asOf ? { asOf: new Date(req.asOf).toISOString() } : {}),
          },
        }),
      );
    } catch (err) {
      setError(err as ApiError);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader
        title="Decision simulator"
        description="Ask the PDP a what-if question with any context, optionally against the relationship graph as it was at a past moment. Simulations are never cached and are excluded from audit statistics."
      />
      <div className="mb-3 flex flex-wrap gap-1.5">
        {PRESETS.map((p) => (
          <button key={p.label} className="rounded border border-line px-2 py-1 text-xs text-ink-2 hover:bg-surface-2" onClick={() => setReq({ ...req, subject: p.subject, action: p.action, resource: p.resource })}>
            {p.label}
          </button>
        ))}
      </div>
      <form onSubmit={run} className="card mb-4 grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="Subject">
          <input className="input font-mono" required value={req.subject} onChange={set("subject")} />
        </Field>
        <Field label="Action (relation)">
          <input className="input font-mono" required value={req.action} onChange={set("action")} />
        </Field>
        <Field label="Resource">
          <input className="input font-mono" required value={req.resource} onChange={set("resource")} />
        </Field>
        <Field label="Client IP" hint="10.0.0.0/8 etc. count as corporate network">
          <input className="input font-mono" value={req.ip} onChange={set("ip")} />
        </Field>
        <Field label="Country (ISO)">
          <input className="input font-mono" maxLength={2} value={req.country} onChange={set("country")} />
        </Field>
        <Field label="Device compliant">
          <select className="input" value={req.compliant} onChange={set("compliant")}>
            <option value="">unknown</option>
            <option value="true">yes</option>
            <option value="false">no</option>
          </select>
        </Field>
        <Field label="Device managed">
          <select className="input" value={req.managed} onChange={set("managed")}>
            <option value="">unknown</option>
            <option value="true">yes</option>
            <option value="false">no</option>
          </select>
        </Field>
        <Field label="OS patch age (days)">
          <input className="input" type="number" min={0} value={req.patchAge} onChange={set("patchAge")} />
        </Field>
        <Field label="Request time" hint="Empty = now. Affects JIT expiry and business hours.">
          <input className="input" type="datetime-local" value={req.time} onChange={set("time")} />
        </Field>
        <Field label="Relationship graph as of" hint="Empty = latest revision.">
          <input className="input" type="datetime-local" value={req.asOf} onChange={set("asOf")} />
        </Field>
        <div className="flex items-end lg:col-span-2">
          <button className="btn" disabled={busy}>
            {busy ? "Evaluating…" : "Evaluate"}
          </button>
        </div>
      </form>
      <ErrorBox error={error} />
      {result && <DecisionView title="Result" result={result} />}
    </>
  );
}
