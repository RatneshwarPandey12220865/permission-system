"use client";

import { useEffect, useState } from "react";
import { ErrorBox, Mono, PageHeader, Pill } from "@/components/ui";
import { api, ApiError, relativeTime, useApi } from "@/lib/api";

type Rewrite =
  | { this: string[] }
  | { computed: string }
  | { ttu: { tupleset: string; computed: string } }
  | { union: Rewrite[] }
  | { intersection: Rewrite[] }
  | { exclusion: { base: Rewrite; subtract: Rewrite } };

interface Model {
  schema_version: string;
  types: Record<string, { relations?: Record<string, Rewrite>; adminRelations?: string[] }>;
}

/** Human-readable rendering of a userset rewrite, e.g. "[user, team#member] ∪ owner ∪ parent→editor". */
function render(rw: Rewrite): string {
  if ("this" in rw) return `[${rw.this.join(", ")}]`;
  if ("computed" in rw) return rw.computed;
  if ("ttu" in rw) return `${rw.ttu.tupleset}→${rw.ttu.computed}`;
  if ("union" in rw) return rw.union.map(render).join(" ∪ ");
  if ("intersection" in rw) return rw.intersection.map((r) => `(${render(r)})`).join(" ∩ ");
  return `(${render(rw.exclusion.base)}) − (${render(rw.exclusion.subtract)})`;
}

export default function ModelPage() {
  const active = useApi<{ version: number; model: Model }>("model");
  const versions = useApi<{ version: number; comment: string | null; createdBy: string | null; createdAt: string }[]>("models");
  const [viewing, setViewing] = useState<number | null>(null);
  const [text, setText] = useState("");
  const [comment, setComment] = useState("");
  const [error, setError] = useState<ApiError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [shown, setShown] = useState<Model | null>(null);

  useEffect(() => {
    if (active.data && viewing === null) {
      setText(JSON.stringify(active.data.model, null, 2));
      setShown(active.data.model);
    }
  }, [active.data, viewing]);

  const view = async (v: number) => {
    const res = await api<{ version: number; model: Model }>(`models/${v}`);
    setViewing(v === active.data?.version ? null : v);
    setText(JSON.stringify(res.model, null, 2));
    setShown(res.model);
  };

  const save = async () => {
    setError(null);
    setNotice(null);
    let model: unknown;
    try {
      model = JSON.parse(text);
    } catch (e) {
      setError(new ApiError(`JSON parse error: ${(e as Error).message}`, 400));
      return;
    }
    try {
      const res = await api<{ version: number; revision: number }>("model", { method: "PUT", body: { model, comment: comment || undefined } });
      setNotice(`Model v${res.version} is active (revision ${res.revision}). All cached decisions were flushed.`);
      setComment("");
      setViewing(null);
      void active.reload();
      void versions.reload();
    } catch (err) {
      setError(err as ApiError);
    }
  };

  return (
    <>
      <PageHeader
        title="Authorization model"
        description="Types, relations and userset rewrites (Zanzibar / OpenFGA style). Versions are immutable; saving creates a new version, and past decisions can still be replayed against the version they used."
      />
      <ErrorBox error={error ?? active.error} />
      {notice && <div className="mb-4 rounded-md bg-allow-bg px-3 py-2 text-sm text-allow">{notice}</div>}

      <div className="grid gap-4 xl:grid-cols-[1fr_320px]">
        <div className="space-y-4">
          {shown && (
            <section className="card p-4">
              <h2 className="mb-3 text-sm font-semibold">
                Relations {viewing ? <Pill tone="warn">viewing v{viewing}</Pill> : <Pill tone="accent">active v{active.data?.version}</Pill>}
              </h2>
              <div className="space-y-4">
                {Object.entries(shown.types).map(([type, def]) => (
                  <div key={type}>
                    <div className="mb-1 font-mono text-sm font-semibold">type {type}</div>
                    {Object.keys(def.relations ?? {}).length === 0 && <div className="pl-4 text-xs text-ink-3">no relations</div>}
                    {Object.entries(def.relations ?? {}).map(([rel, rw]) => (
                      <div key={rel} className="flex flex-wrap gap-2 pl-4 font-mono text-xs">
                        <span className="min-w-24 text-ink">{rel}</span>
                        <span className="text-ink-3">=</span>
                        <span className="text-ink-2">{render(rw)}</span>
                        {def.adminRelations?.includes(rel) && <Pill tone="warn">admin</Pill>}
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </section>
          )}

          <section className="card p-4">
            <h2 className="mb-2 text-sm font-semibold">Edit JSON</h2>
            <textarea className="input h-[480px] font-mono text-xs leading-5" spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} />
            <div className="mt-3 flex flex-wrap gap-2">
              <input className="input max-w-md" placeholder="Change comment (recorded with the version)" value={comment} onChange={(e) => setComment(e.target.value)} />
              <button className="btn" onClick={() => void save()}>
                Validate &amp; publish new version
              </button>
            </div>
          </section>
        </div>

        <aside className="card h-fit p-4">
          <h2 className="mb-3 text-sm font-semibold">Versions</h2>
          <ul className="space-y-1">
            {versions.data?.map((v) => (
              <li key={v.version}>
                <button
                  onClick={() => void view(v.version)}
                  className={`w-full rounded-md px-2 py-1.5 text-left text-xs hover:bg-surface-2 ${
                    (viewing ?? active.data?.version) === v.version ? "bg-surface-2" : ""
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <Mono>v{v.version}</Mono>
                    <span className="text-ink-3">{relativeTime(v.createdAt)}</span>
                  </div>
                  <div className="truncate text-ink-2">{v.comment ?? "—"}</div>
                  <div className="text-ink-3">{v.createdBy}</div>
                </button>
              </li>
            ))}
          </ul>
        </aside>
      </div>
    </>
  );
}
