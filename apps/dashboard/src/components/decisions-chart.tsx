"use client";

import { useMemo, useState } from "react";

interface Point {
  bucket: string;
  allowed: number;
  denied: number;
}

const H = 180;
const PAD = { top: 12, right: 8, bottom: 22, left: 36 };

/** Hourly decisions for the last 24h as stacked bars (allowed below, denied above). */
export function DecisionsChart({ series }: { series: Point[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const [showTable, setShowTable] = useState(false);

  const points = useMemo(() => {
    const byHour = new Map(series.map((p) => [new Date(p.bucket).getTime(), p]));
    const now = new Date();
    now.setMinutes(0, 0, 0);
    return Array.from({ length: 24 }, (_, i) => {
      const t = now.getTime() - (23 - i) * 3_600_000;
      const p = byHour.get(t);
      return { t, allowed: p?.allowed ?? 0, denied: p?.denied ?? 0 };
    });
  }, [series]);

  const max = Math.max(1, ...points.map((p) => p.allowed + p.denied));
  const niceMax = niceCeil(max);
  const W = 720;
  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const slot = innerW / points.length;
  const barW = Math.max(4, slot - 6);
  const y = (v: number) => (v / niceMax) * innerH;
  const ticks = [0, niceMax / 2, niceMax];
  const fmtHour = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  return (
    <div>
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-4 text-xs text-ink-2">
          <span className="flex items-center gap-1.5">
            <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: "var(--series-1)" }} /> Allowed
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: "var(--series-2)" }} /> Denied
          </span>
        </div>
        <button className="text-xs text-ink-2 underline-offset-2 hover:underline" onClick={() => setShowTable((s) => !s)}>
          {showTable ? "Show chart" : "Show table"}
        </button>
      </div>

      {showTable ? (
        <div className="max-h-60 overflow-y-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-ink-2">
                <th className="py-1">Hour</th>
                <th className="py-1 text-right">Allowed</th>
                <th className="py-1 text-right">Denied</th>
              </tr>
            </thead>
            <tbody className="tabular-nums">
              {points.map((p) => (
                <tr key={p.t} className="border-t border-line">
                  <td className="py-1">{fmtHour(p.t)}</td>
                  <td className="py-1 text-right">{p.allowed}</td>
                  <td className="py-1 text-right">{p.denied}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="relative">
          <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label="Decisions per hour, last 24 hours">
            {ticks.map((t) => (
              <g key={t}>
                <line x1={PAD.left} x2={W - PAD.right} y1={PAD.top + innerH - y(t)} y2={PAD.top + innerH - y(t)} stroke="var(--grid)" />
                <text x={PAD.left - 6} y={PAD.top + innerH - y(t) + 3} textAnchor="end" fontSize="10" fill="var(--text-muted)">
                  {t}
                </text>
              </g>
            ))}
            {points.map((p, i) => {
              const x = PAD.left + i * slot + (slot - barW) / 2;
              const base = PAD.top + innerH;
              const ha = y(p.allowed);
              const hd = y(p.denied);
              const gap = ha > 0 && hd > 0 ? 2 : 0;
              return (
                <g key={p.t} opacity={hover === null || hover === i ? 1 : 0.55}>
                  {ha > 0 && <path d={roundedTop(x, base - ha, barW, ha, hd > 0 ? 0 : 4)} fill="var(--series-1)" />}
                  {hd > 0 && <path d={roundedTop(x, base - ha - gap - hd, barW, hd, 4)} fill="var(--series-2)" />}
                  {i % 4 === 3 && (
                    <text x={x + barW / 2} y={H - 6} textAnchor="middle" fontSize="10" fill="var(--text-muted)">
                      {fmtHour(p.t)}
                    </text>
                  )}
                  <rect
                    x={PAD.left + i * slot}
                    y={PAD.top}
                    width={slot}
                    height={innerH}
                    fill="transparent"
                    onMouseEnter={() => setHover(i)}
                    onMouseLeave={() => setHover(null)}
                  />
                </g>
              );
            })}
          </svg>
          {hover !== null && (
            <div
              className="pointer-events-none absolute top-0 z-10 rounded-md border border-line bg-surface-1 px-2.5 py-1.5 text-xs shadow-sm"
              style={{ left: `${Math.min(80, ((PAD.left + hover * slot) / W) * 100)}%` }}
            >
              <div className="font-medium">{fmtHour(points[hover]!.t)}</div>
              <div className="tabular-nums text-ink-2">Allowed {points[hover]!.allowed}</div>
              <div className="tabular-nums text-ink-2">Denied {points[hover]!.denied}</div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function niceCeil(v: number) {
  const pow = 10 ** Math.floor(Math.log10(v));
  const n = v / pow;
  const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
  return Math.max(2, step * pow);
}

/** Rectangle with only the top corners rounded (data end), square at the baseline. */
function roundedTop(x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.min(r, h, w / 2);
  return `M${x},${y + h} V${y + rr} Q${x},${y} ${x + rr},${y} H${x + w - rr} Q${x + w},${y} ${x + w},${y + rr} V${y + h} Z`;
}
