export interface ContextInput {
  principal: { id: string; type: string; attributes: Record<string, unknown> };
  resource: { id: string; type: string; attributes: Record<string, unknown> };
  action: string;
  isAdminAction: boolean;
  environment: Record<string, unknown>;
}

export interface ContextDecision {
  allow: boolean;
  reasons: string[];
  /** Set when OPA could not be consulted; the decision is then a fail-closed DENY and must not be cached. */
  unavailable?: boolean;
}

export interface ContextPolicy {
  evaluate(input: ContextInput): Promise<ContextDecision>;
}

/** Queries OPA's Data API. Any failure is a DENY (fail closed). */
export class OpaClient implements ContextPolicy {
  constructor(
    private readonly baseUrl: string,
    private readonly path = "authz/decision",
    private readonly timeoutMs = 250,
  ) {}

  async evaluate(input: ContextInput): Promise<ContextDecision> {
    try {
      const res = await fetch(`${this.baseUrl}/v1/data/${this.path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) throw new Error(`OPA responded ${res.status}`);
      const body = (await res.json()) as { result?: { allow?: unknown; reasons?: unknown } };
      const result = body.result;
      if (!result || typeof result.allow !== "boolean") {
        return { allow: false, reasons: ["contextual policy returned no decision"], unavailable: true };
      }
      return { allow: result.allow, reasons: Array.isArray(result.reasons) ? result.reasons.map(String) : [] };
    } catch (err) {
      return { allow: false, reasons: [`contextual policy unavailable: ${(err as Error).message}`], unavailable: true };
    }
  }

  async healthy(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(this.timeoutMs) });
      return res.ok;
    } catch {
      return false;
    }
  }
}
