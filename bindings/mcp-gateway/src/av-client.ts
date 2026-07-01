/** Thin HTTP client for the Agent Vault REST API. */

export interface PolicyRule {
  ruleId: string;
  priority?: number;
  targetType: string;
  targetSelector: string;
  action: string;
  reasonCode?: string;
  conditions?: unknown;
  actionConfig?: unknown;
  enabled?: boolean;
}

export interface AvPolicy {
  policyId: string;
  name: string;
  status: string;
  rules: PolicyRule[];
  defaultAction?: string;
}

export interface ListPoliciesResponse {
  policies: AvPolicy[];
}

export interface CreateRunResponse {
  runId: string;
}

export interface WitnessRef {
  hash: string;
  resourceId: string;
}

export interface CreateApprovalRequest {
  runId: string;
  stepIndex?: number;
  policyId?: string;
  ruleId?: string;
  reasonCode: string;
  requestedBy?: string;
  witness: WitnessRef;
  ttlSeconds?: number;
}

export interface ApprovalRecord {
  approvalId: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED' | 'CANCELLED';
}

export interface CreateApprovalResponse {
  approval: ApprovalRecord;
}

export interface RevalidateResponse {
  witnessValid: boolean;
  reasonCode?: string;
}

export interface CreateIncidentRequest {
  scope?: { scopeType: string; scopeId: string };
  severity: string;
  reasonCode: string;
  title?: string;
  summary?: string;
  runId?: string;
  createdBy?: string;
}

export class AvClient {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly tenantId: string,
  ) {}

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        'x-api-key': this.apiKey,
        'Content-Type': 'application/json',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`AV API ${method} ${path} → ${res.status}: ${text}`);
    }

    const text = await res.text();
    return text ? (JSON.parse(text) as T) : ({} as T);
  }

  async listActivePolicies(policyId?: string): Promise<AvPolicy[]> {
    const params = new URLSearchParams({
      scopeType: 'ORG',
      scopeId: this.tenantId,
      statusFilter: 'ACTIVE',
      pageSize: '100',
    });
    const data = await this.request<ListPoliciesResponse>('GET', `/v1/policies?${params}`);
    const all = data.policies ?? [];
    if (policyId) return all.filter(p => p.policyId === policyId);
    return all;
  }

  async createRun(agentId: string, goal: string): Promise<string> {
    const data = await this.request<CreateRunResponse>('POST', '/v1/runs', {
      agentId,
      scope: { scopeType: 'ORG', scopeId: this.tenantId },
      goal,
      mode: 'enforce',
    });
    return data.runId;
  }

  async completeRun(runId: string, status: 'COMPLETED' | 'FAILED'): Promise<void> {
    await this.request('POST', `/v1/runs/${runId}/complete`, { terminalStatus: status });
  }

  async createApproval(req: CreateApprovalRequest): Promise<ApprovalRecord> {
    const data = await this.request<CreateApprovalResponse>('POST', '/v1/approvals', req);
    return data.approval;
  }

  async getApproval(approvalId: string): Promise<ApprovalRecord> {
    return this.request<ApprovalRecord>('GET', `/v1/approvals/${approvalId}`);
  }

  async revalidateApproval(approvalId: string, witness: WitnessRef): Promise<RevalidateResponse> {
    return this.request<RevalidateResponse>('POST', `/v1/approvals/${approvalId}/revalidate`, {
      witness,
    });
  }

  async createIncident(req: CreateIncidentRequest): Promise<void> {
    await this.request('POST', '/v1/incidents', req).catch(() => {
      // Incident filing is best-effort; never fail the main call path because of it.
    });
  }
}
