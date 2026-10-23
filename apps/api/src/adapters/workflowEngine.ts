/** Boundary to the workflow orchestrator. The API never depends on n8n internals, only this interface. */
export interface WorkflowTriggerPayload {
  runId: string;
  workspaceId: string;
  /** Per-run callback token; lets the workflow report back without a standing secret. */
  runToken: string;
  apiBaseUrl: string;
}

export interface WorkflowEngine {
  readonly name: string;
  trigger(workflowKey: string, payload: WorkflowTriggerPayload): Promise<void>;
}

/** Maps catalogue keys to n8n production webhook paths. */
export const WORKFLOW_WEBHOOKS: Record<string, string> = {
  'product-rescore': 'nexa-product-rescore',
};

export class N8nWebhookEngine implements WorkflowEngine {
  readonly name = 'n8n';
  constructor(private readonly baseUrl: string, private readonly timeoutMs = 10_000) {}

  async trigger(workflowKey: string, payload: WorkflowTriggerPayload): Promise<void> {
    const path = WORKFLOW_WEBHOOKS[workflowKey];
    if (!path) throw new Error(`Unknown workflow: ${workflowKey}`);
    const res = await fetch(`${this.baseUrl.replace(/\/$/, '')}/webhook/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`n8n responded with HTTP ${res.status}`);
  }
}

export async function pingN8n(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/healthz`, { signal: AbortSignal.timeout(2_000) });
    return res.ok;
  } catch {
    return false;
  }
}
