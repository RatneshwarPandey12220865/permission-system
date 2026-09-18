import type { CheckResponse } from "@perm/shared";
import type { PdpLike } from "./authorizer.js";

/** HTTP client for the PDP with a hard timeout (the PEP fails closed on timeout). Node's fetch keeps connections alive. */
export class PdpClient implements PdpLike {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly timeoutMs: number,
  ) {}

  async check(req: Parameters<PdpLike["check"]>[0]): Promise<CheckResponse> {
    const res = await fetch(`${this.baseUrl}/v1/check`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.token}` },
      body: JSON.stringify(req),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`PDP responded ${res.status}: ${await res.text()}`);
    return (await res.json()) as CheckResponse;
  }
}
