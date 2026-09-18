"use client";

import { createColumnHelper } from "@tanstack/react-table";
import { useState } from "react";
import { DataTable } from "@/components/data-table";
import { ErrorBox, Field, Mono, PageHeader } from "@/components/ui";
import { api, ApiError, relativeTime, useApi } from "@/lib/api";

interface Attr {
  entity: string;
  attributes: Record<string, unknown>;
  updatedBy: string | null;
  updatedAt: string;
}

const col = createColumnHelper<Attr>();

const EXAMPLES: Record<string, string> = {
  "Sensitive resource (device check)": '{ "sensitivity": "critical" }',
  "Business hours only": '{ "business_hours_only": true }',
  "Geo-fenced": '{ "allowed_countries": ["DE", "FR", "NL"] }',
  "Suspended user": '{ "status": "suspended" }',
};

export default function AttributesPage() {
  const list = useApi<Attr[]>("attributes");
  const [entity, setEntity] = useState("");
  const [json, setJson] = useState("{\n  \n}");
  const [error, setError] = useState<ApiError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    let attributes: unknown;
    try {
      attributes = JSON.parse(json);
    } catch (err) {
      setError(new ApiError(`JSON parse error: ${(err as Error).message}`, 400));
      return;
    }
    try {
      const res = await api<{ revision: number }>(`attributes/${encodeURIComponent(entity.trim())}`, { method: "PUT", body: { attributes } });
      setNotice(`Saved at revision ${res.revision}.`);
      void list.reload();
    } catch (err) {
      setError(err as ApiError);
    }
  };

  const remove = async (a: Attr) => {
    if (!confirm(`Remove all attributes of ${a.entity}?`)) return;
    await api(`attributes/${encodeURIComponent(a.entity)}`, { method: "DELETE" }).catch((e) => setError(e));
    void list.reload();
  };

  const columns = [
    col.accessor("entity", { header: "Entity", cell: (c) => <Mono>{c.getValue()}</Mono> }),
    col.accessor("attributes", { header: "Attributes", cell: (c) => <Mono>{JSON.stringify(c.getValue())}</Mono> }),
    col.accessor("updatedAt", { header: "Updated", cell: (c) => <span className="text-xs text-ink-2">{relativeTime(c.getValue())} · {c.row.original.updatedBy}</span> }),
    col.display({
      id: "actions",
      header: "",
      cell: (c) => (
        <span className="flex gap-3 text-xs">
          <button
            className="text-accent hover:underline"
            onClick={() => {
              setEntity(c.row.original.entity);
              setJson(JSON.stringify(c.row.original.attributes, null, 2));
            }}
          >
            Edit
          </button>
          <button className="text-deny hover:underline" onClick={() => void remove(c.row.original)}>
            Remove
          </button>
        </span>
      ),
    }),
  ];

  return (
    <>
      <PageHeader
        title="Attributes"
        description="Attributes feed the contextual (ABAC) policy in OPA: device health for sensitive resources, business-hours windows, geo-fencing, and principal status. They can only restrict access the relationship graph granted."
      />
      <ErrorBox error={error ?? list.error} />
      {notice && <div className="mb-4 rounded-md bg-allow-bg px-3 py-2 text-sm text-allow">{notice}</div>}
      <div className="grid gap-4 xl:grid-cols-[1fr_380px]">
        <DataTable data={list.data ?? []} columns={columns} getRowId={(a) => a.entity} empty={list.loading ? "Loading…" : "No attributes yet"} />
        <form onSubmit={save} className="card h-fit space-y-3 p-4">
          <Field label="Entity">
            <input className="input font-mono" required placeholder="database:prod or user:eve" value={entity} onChange={(e) => setEntity(e.target.value)} />
          </Field>
          <Field label="Attributes (JSON)">
            <textarea className="input h-40 font-mono text-xs" value={json} onChange={(e) => setJson(e.target.value)} />
          </Field>
          <div className="flex flex-wrap gap-1.5">
            {Object.entries(EXAMPLES).map(([label, v]) => (
              <button type="button" key={label} className="rounded border border-line px-2 py-0.5 text-[11px] text-ink-2 hover:bg-surface-2" onClick={() => setJson(v)}>
                {label}
              </button>
            ))}
          </div>
          <button className="btn">Save attributes</button>
        </form>
      </div>
    </>
  );
}
