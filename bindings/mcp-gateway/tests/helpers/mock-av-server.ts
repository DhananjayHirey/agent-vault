import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'http';

export interface MockApprovalConfig {
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED' | 'CANCELLED';
  /** If set, returned on revalidate instead of the default { witnessValid: true } */
  revalidateResponse?: { witnessValid: boolean; reasonCode?: string };
  /** How many GET polls to return PENDING before switching to status */
  pendingRounds?: number;
}

export class MockAvServer {
  private server: Server | null = null;
  private approvals = new Map<string, MockApprovalConfig & { pollCount: number }>();
  private incidents: unknown[] = [];
  private runs: string[] = [];
  public policies: Array<{ policyId: string; rules: unknown[]; defaultAction?: string }> = [];

  /** Approve the next approval that is created, after `pendingRounds` polls. */
  nextApproval(cfg: MockApprovalConfig): void {
    // Stored on the server; retrieved when the approval is created.
    this._pendingApprovalCfg = cfg;
  }
  private _pendingApprovalCfg: MockApprovalConfig | null = null;

  get port(): number {
    const addr = this.server?.address();
    if (typeof addr === 'object' && addr) return addr.port;
    throw new Error('Server not started');
  }

  get capturedIncidents(): unknown[] {
    return this.incidents;
  }

  get capturedRuns(): string[] {
    return this.runs;
  }

  async start(): Promise<void> {
    return new Promise(resolve => {
      this.server = createServer((req, res) => this.handle(req, res));
      this.server.listen(0, '127.0.0.1', resolve);
    });
  }

  async stop(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server?.close(err => (err ? reject(err) : resolve()));
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = req.url ?? '/';
    const method = req.method ?? 'GET';

    const body = await readBody(req);

    // Health
    if (method === 'GET' && url === '/healthz') {
      return json(res, 200, { status: 'ok' });
    }

    // Policies
    if (method === 'GET' && url.startsWith('/v1/policies')) {
      return json(res, 200, { policies: this.policies });
    }

    // Runs
    if (method === 'POST' && url === '/v1/runs') {
      const runId = `run-${this.runs.length + 1}`;
      this.runs.push(runId);
      return json(res, 200, { runId });
    }
    if (method === 'POST' && url.match(/^\/v1\/runs\/.+\/complete$/)) {
      return json(res, 200, {});
    }

    // Approvals — create
    if (method === 'POST' && url === '/v1/approvals') {
      const approvalId = `approval-${this.approvals.size + 1}`;
      const cfg = this._pendingApprovalCfg ?? { status: 'APPROVED' };
      this._pendingApprovalCfg = null;
      this.approvals.set(approvalId, { ...cfg, pollCount: 0 });
      return json(res, 200, {
        approval: { approvalId, status: 'PENDING' },
      });
    }

    // Approvals — get (poll)
    const getApprovalMatch = url.match(/^\/v1\/approvals\/([^/]+)$/);
    if (method === 'GET' && getApprovalMatch) {
      const id = getApprovalMatch[1];
      const record = this.approvals.get(id);
      if (!record) return json(res, 404, { error: 'not found' });

      const pendingRounds = record.pendingRounds ?? 0;
      if (record.pollCount < pendingRounds) {
        record.pollCount++;
        return json(res, 200, { approvalId: id, status: 'PENDING' });
      }
      return json(res, 200, { approvalId: id, status: record.status });
    }

    // Approvals — revalidate
    const revalidateMatch = url.match(/^\/v1\/approvals\/([^/]+)\/revalidate$/);
    if (method === 'POST' && revalidateMatch) {
      const id = revalidateMatch[1];
      const record = this.approvals.get(id);
      if (!record) return json(res, 404, { error: 'not found' });

      const response = record.revalidateResponse ?? { witnessValid: true };
      return json(res, 200, response);
    }

    // Incidents
    if (method === 'POST' && url === '/v1/incidents') {
      this.incidents.push(body);
      return json(res, 200, { incidentId: `incident-${this.incidents.length}` });
    }

    json(res, 404, { error: `not found: ${method} ${url}` });
  }
}

function json(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(body);
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString();
      try {
        resolve(text ? JSON.parse(text) : null);
      } catch {
        resolve(null);
      }
    });
  });
}
