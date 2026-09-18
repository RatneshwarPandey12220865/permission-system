import client from "prom-client";

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry, prefix: "pdp_" });

export const decisions = new client.Counter({
  name: "pdp_decisions_total",
  help: "Authorization decisions by outcome",
  labelNames: ["decision"] as const,
  registers: [registry],
});

export const decisionDuration = new client.Histogram({
  name: "pdp_decision_duration_seconds",
  help: "End-to-end PDP evaluation time",
  buckets: [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25],
  registers: [registry],
});
