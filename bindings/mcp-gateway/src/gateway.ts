import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { GatewayConfig } from './config.js';
import type { AvClient, PolicyRule } from './av-client.js';
import type { DownstreamClient, CallToolResult, ClientFactory } from './downstream.js';
import { log } from './logger.js';

/** Minimal interface for the PolicyEvaluator — matches @agentvault/sdk exactly. */
export interface PolicyEvaluatorLike {
  loadRulesJson(rules: string): void;
  addRuleJson(ruleJson: string): void;
  evaluate(
    actionType: string,
    resource: string,
    context: Record<string, unknown>,
  ): { decision: string; reasonCode?: string; detail?: unknown };
}

/** Minimal interface for WitnessGuard — matches @agentvault/sdk exactly. */
export interface WitnessGuardLike {
  captureJson(value: string, uri: string): { hash: string; resourceUri: string; preimage: Uint8Array; capturedAt: string; formatVersion: number; sizeBytes: number };
  verifyJson(
    snapshot: { hash: string; resourceUri: string; preimage: Uint8Array; capturedAt: string; formatVersion: number; sizeBytes: number },
    current: string,
  ): { result: string; originalHash: string; currentHash: string };
}

/** Minimal interface for LearnerClient — matches @agentvault/sdk exactly. */
export interface LearnerClientLike {
  connect(): Promise<void>;
  emitSpan(span: Record<string, unknown>): void;
  shutdown(): Promise<void>;
}

export interface GatewayDeps {
  avClient: AvClient;
  evaluator: PolicyEvaluatorLike;
  witnessGuard: WitnessGuardLike;
  learnerClient: LearnerClientLike | null;
  clientFactory: ClientFactory;
}

export interface ToolCallResponse {
  content: Array<{ type: string; text?: string; [key: string]: unknown }>;
  isError?: boolean;
}

const NAMESPACE_SEP = '__';

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function decisionRank(d: string): number {
  switch (d) {
    case 'deny': return 4;
    case 'require_approval': return 3;
    case 'pause': return 2;
    case 'downgrade': return 1;
    default: return 0; // allow
  }
}

/** Takes two decisions and returns whichever is more restrictive. */
function stricterDecision(
  a: { decision: string; reasonCode?: string },
  b: { decision: string; reasonCode?: string },
): { decision: string; reasonCode?: string } {
  return decisionRank(a.decision) >= decisionRank(b.decision) ? a : b;
}

export class McpGateway {
  private downstreams = new Map<string, DownstreamClient>();
  private tools: Tool[] = [];
  private runId: string | null = null;
  private runContextJson: Record<string, unknown> = {};
  private initialized = false;

  constructor(
    private readonly config: GatewayConfig,
    private readonly deps: GatewayDeps,
  ) {}

  // ── Startup ────────────────────────────────────────────────────────────────

  async initialize(): Promise<void> {
    log.info('mcp_gateway_starting', {
      servers: Object.keys(this.config.mcpServers).join(','),
      tenant_id: this.config.avTenantId,
    });

    await this.connectDownstreams();
    await this.loadPolicies();
    await this.startRun();

    if (this.deps.learnerClient) {
      try {
        await this.deps.learnerClient.connect();
        log.info('learner_connected');
      } catch (err) {
        log.warn('learner_connect_failed', { error: String(err) });
        // Non-fatal — learner is best-effort telemetry.
      }
    }

    this.initialized = true;
    log.info('mcp_gateway_ready', {
      tool_count: this.tools.length,
      run_id: this.runId ?? 'none',
      tenant_id: this.config.avTenantId,
    });
  }

  private async connectDownstreams(): Promise<void> {
    for (const [name, entry] of Object.entries(this.config.mcpServers)) {
      try {
        const client = await this.deps.clientFactory(name, entry);
        const serverTools = await client.listTools();
        this.downstreams.set(name, client);

        for (const tool of serverTools) {
          const qualifiedName = `${name}${NAMESPACE_SEP}${tool.name}`;
          this.tools.push({
            ...tool,
            name: qualifiedName,
            description: `[${name}] ${tool.description ?? ''}`.trim(),
          });
        }
        log.info('downstream_connected', { server: name, tool_count: serverTools.length });
      } catch (err) {
        log.error('downstream_connect_failed', { server: name, error: String(err) });
      }
    }
  }

  private async loadPolicies(): Promise<void> {
    try {
      const policies = await this.deps.avClient.listActivePolicies(this.config.avPolicyId);
      if (policies.length === 0) {
        log.warn('no_active_policies_found', { tenant_id: this.config.avTenantId });
        return;
      }

      for (const policy of policies) {
        for (const rule of policy.rules ?? []) {
          this.addRuleSafe(rule);
        }
      }
      log.info('policies_loaded', {
        policy_count: policies.length,
        tenant_id: this.config.avTenantId,
      });
    } catch (err) {
      log.error('policy_load_failed', { error: String(err) });
      if (!this.config.avFailOpen) {
        throw new Error(`Cannot load policies and AV_FAIL_OPEN=false: ${err}`);
      }
    }
  }

  private addRuleSafe(rule: PolicyRule): void {
    try {
      this.deps.evaluator.addRuleJson(JSON.stringify(rule));
    } catch {
      // Try snake_case keys in case the server returns camelCase that the evaluator doesn't accept.
      try {
        const snaked: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(rule as Record<string, unknown>)) {
          const key = k.replace(/([A-Z])/g, '_$1').toLowerCase();
          snaked[key] = v;
        }
        this.deps.evaluator.addRuleJson(JSON.stringify(snaked));
      } catch (err2) {
        log.warn('rule_load_failed', { rule_id: rule.ruleId, error: String(err2) });
      }
    }
  }

  private async startRun(): Promise<void> {
    try {
      this.runId = await this.deps.avClient.createRun(
        'mcp-gateway',
        'MCP gateway session — enforcing Agent Vault policies',
      );
      // Seed a minimal run context for the policy evaluator.
      this.runContextJson = {
        run_id: this.runId,
        tenant_id: this.config.avTenantId,
        agent_id: 'mcp-gateway',
        goal_text: 'MCP gateway session',
        mode: 'Enforce',
        step_index: 0,
        budget: {
          limit_usd: '1000000',
          actual_usd: '0',
          reserved_usd: '0',
          estimated_usd: '0',
          updated_at: new Date().toISOString(),
        },
        labels: {},
        metadata: null,
      };
      log.info('run_created', { run_id: this.runId });
    } catch (err) {
      log.error('run_create_failed', { error: String(err) });
      if (!this.config.avFailOpen) {
        throw new Error(`Cannot create run and AV_FAIL_OPEN=false: ${err}`);
      }
    }
  }

  // ── Tool registry ──────────────────────────────────────────────────────────

  getTools(): Tool[] {
    return this.tools;
  }

  // ── Tool call handling ─────────────────────────────────────────────────────

  async handleToolCall(
    qualifiedName: string,
    args: Record<string, unknown>,
  ): Promise<ToolCallResponse> {
    const sepIdx = qualifiedName.indexOf(NAMESPACE_SEP);
    if (sepIdx === -1) {
      return errorContent(`Unknown tool format: ${qualifiedName}`);
    }
    const serverName = qualifiedName.slice(0, sepIdx);
    const toolName = qualifiedName.slice(sepIdx + NAMESPACE_SEP.length);
    const downstream = this.downstreams.get(serverName);

    if (!downstream) {
      return errorContent(`No downstream for server "${serverName}"`);
    }

    const decision = this.evaluateTool(qualifiedName, toolName);
    const isWrite = !this.config.readTools.includes(qualifiedName);

    log.decision({
      tenant_id: this.config.avTenantId,
      run_id: this.runId ?? 'none',
      tool_name: qualifiedName,
      decision: decision.decision,
      reason_code: decision.reasonCode ?? '',
      is_write: isWrite,
    });

    let result: ToolCallResponse;

    switch (decision.decision) {
      case 'allow':
      case 'downgrade':
      case 'pause':
        result = await this.forwardCall(downstream, toolName, args);
        break;
      case 'deny':
        await this.fileIncident(qualifiedName, decision.reasonCode ?? 'POLICY_DENIED', args);
        result = errorContent(`Tool blocked by policy: ${decision.reasonCode ?? 'POLICY_DENIED'}`);
        break;
      case 'require_approval':
        result = await this.handleApproval(serverName, toolName, qualifiedName, args, decision.reasonCode ?? 'APPROVAL_REQUIRED', downstream);
        break;
      default:
        result = await this.forwardCall(downstream, toolName, args);
    }

    this.emitSpan(qualifiedName, decision.decision, isWrite);
    return result;
  }

  /** Evaluates a tool against the policy, checking both TOOL and (if write) WRITE_ACTION rules. */
  private evaluateTool(
    qualifiedName: string,
    toolName: string,
  ): { decision: string; reasonCode?: string } {
    const ctx = this.runContextJson;
    let result: { decision: string; reasonCode?: string };

    try {
      result = this.deps.evaluator.evaluate('tool_call', toolName, ctx);
    } catch (err) {
      log.warn('evaluator_error', { error: String(err), tool: qualifiedName });
      return this.failDecision();
    }

    const isWrite = !this.config.readTools.includes(qualifiedName);
    if (isWrite) {
      try {
        const writeDecision = this.deps.evaluator.evaluate('write', toolName, ctx);
        result = stricterDecision(result, writeDecision);
      } catch {
        // Ignore — tool_call decision already captured.
      }
    }

    return result;
  }

  private failDecision(): { decision: string; reasonCode?: string } {
    return this.config.avFailOpen
      ? { decision: 'allow', reasonCode: 'AV_UNREACHABLE_FAIL_OPEN' }
      : { decision: 'deny', reasonCode: 'AV_UNREACHABLE' };
  }

  // ── Forward ────────────────────────────────────────────────────────────────

  private async forwardCall(
    downstream: DownstreamClient,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<ToolCallResponse> {
    try {
      return await downstream.callTool(toolName, args);
    } catch (err) {
      return errorContent(`Downstream error: ${err}`);
    }
  }

  // ── Approval flow ──────────────────────────────────────────────────────────

  private async handleApproval(
    serverName: string,
    toolName: string,
    qualifiedName: string,
    args: Record<string, unknown>,
    reasonCode: string,
    downstream: DownstreamClient,
  ): Promise<ToolCallResponse> {
    const uri = `tool://${serverName}/${toolName}`;
    const argsJson = JSON.stringify(args);

    // Capture witness hash of the tool arguments.
    let snapshot: ReturnType<WitnessGuardLike['captureJson']>;
    try {
      snapshot = this.deps.witnessGuard.captureJson(argsJson, uri);
    } catch (err) {
      log.error('witness_capture_failed', { tool: qualifiedName, error: String(err) });
      return errorContent(`Witness capture failed: ${err}`);
    }

    // Create the approval request with the captured hash.
    let approval: Awaited<ReturnType<AvClient['createApproval']>>;
    try {
      approval = await this.deps.avClient.createApproval({
        runId: this.runId ?? 'unknown',
        reasonCode,
        requestedBy: 'mcp-gateway',
        witness: { hash: snapshot.hash, resourceId: uri },
        ttlSeconds: Math.floor(this.config.approvalTimeoutMs / 1000),
      });
      log.info('approval_requested', {
        approval_id: approval.approvalId,
        tool_name: qualifiedName,
        run_id: this.runId ?? 'none',
        tenant_id: this.config.avTenantId,
      });
    } catch (err) {
      log.error('approval_create_failed', { tool: qualifiedName, error: String(err) });
      if (!this.config.avFailOpen) {
        return errorContent(`Approval request failed: ${err}`);
      }
      return await this.forwardCall(downstream, toolName, args);
    }

    // Poll until resolved or timeout.
    const resolved = await this.waitForApproval(approval.approvalId);

    if (resolved !== 'APPROVED') {
      log.info('approval_not_granted', {
        approval_id: approval.approvalId,
        status: resolved,
        tool_name: qualifiedName,
        tenant_id: this.config.avTenantId,
        run_id: this.runId ?? 'none',
      });
      return errorContent(`Approval ${resolved.toLowerCase()} for tool "${qualifiedName}"`);
    }

    // Local witness re-check: args in memory should still match (guards against internal bugs).
    try {
      const localCheck = this.deps.witnessGuard.verifyJson(snapshot, argsJson);
      if (localCheck.result !== 'valid') {
        log.warn('local_witness_mismatch', { tool: qualifiedName, result: localCheck.result });
      }
    } catch (err) {
      log.warn('local_witness_verify_failed', { tool: qualifiedName, error: String(err) });
    }

    // Server-side revalidation — authoritative check.
    try {
      const revalidation = await this.deps.avClient.revalidateApproval(approval.approvalId, {
        hash: snapshot.hash,
        resourceId: uri,
      });

      if (!revalidation.witnessValid) {
        log.warn('witness_hash_mismatch', {
          approval_id: approval.approvalId,
          tool_name: qualifiedName,
          tenant_id: this.config.avTenantId,
          run_id: this.runId ?? 'none',
        });
        await this.fileIncident(qualifiedName, 'WITNESS_HASH_MISMATCH', args);
        return errorContent('Tool blocked: witness hash mismatch after approval (WITNESS_HASH_MISMATCH)');
      }
    } catch (err) {
      log.error('revalidate_failed', { approval_id: approval.approvalId, error: String(err) });
      if (!this.config.avFailOpen) {
        return errorContent(`Revalidation failed: ${err}`);
      }
    }

    log.info('approval_granted_forwarding', {
      approval_id: approval.approvalId,
      tool_name: qualifiedName,
      run_id: this.runId ?? 'none',
    });
    return await this.forwardCall(downstream, toolName, args);
  }

  private async waitForApproval(approvalId: string): Promise<string> {
    const deadline = Date.now() + this.config.approvalTimeoutMs;

    while (Date.now() < deadline) {
      try {
        const approval = await this.deps.avClient.getApproval(approvalId);
        if (approval.status !== 'PENDING') {
          return approval.status;
        }
      } catch (err) {
        log.warn('approval_poll_failed', { approval_id: approvalId, error: String(err) });
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(this.config.approvalPollIntervalMs, remaining));
    }

    return 'EXPIRED';
  }

  // ── Incident reporting ─────────────────────────────────────────────────────

  private async fileIncident(
    toolName: string,
    reasonCode: string,
    args: Record<string, unknown>,
  ): Promise<void> {
    await this.deps.avClient.createIncident({
      scope: { scopeType: 'ORG', scopeId: this.config.avTenantId },
      severity: reasonCode === 'WITNESS_HASH_MISMATCH' ? 'HIGH' : 'MEDIUM',
      reasonCode,
      title: `MCP gateway blocked tool: ${toolName}`,
      summary: `Policy decision: ${reasonCode}. Args: ${JSON.stringify(args).slice(0, 256)}`,
      runId: this.runId ?? undefined,
      createdBy: 'mcp-gateway',
    });
  }

  // ── Learner telemetry ──────────────────────────────────────────────────────

  private emitSpan(toolName: string, decision: string, isWrite: boolean): void {
    if (!this.deps.learnerClient) return;
    try {
      this.deps.learnerClient.emitSpan({
        kind: 'TOOL_CALL',
        tool_name: toolName,
        decision,
        is_write: isWrite,
        run_id: this.runId,
        tenant_id: this.config.avTenantId,
        timestamp_ms: Date.now(),
      });
    } catch (err) {
      log.warn('span_emit_failed', { error: String(err) });
    }
  }

  // ── Shutdown ───────────────────────────────────────────────────────────────

  async shutdown(): Promise<void> {
    log.info('mcp_gateway_shutting_down');

    if (this.runId) {
      try {
        await this.deps.avClient.completeRun(this.runId, 'COMPLETED');
        log.info('run_completed', { run_id: this.runId });
      } catch (err) {
        log.error('run_complete_failed', { run_id: this.runId, error: String(err) });
      }
    }

    if (this.deps.learnerClient) {
      try {
        await this.deps.learnerClient.shutdown();
      } catch {
        // Best-effort.
      }
    }

    for (const [name, client] of this.downstreams) {
      try {
        await client.close();
      } catch (err) {
        log.warn('downstream_close_failed', { server: name, error: String(err) });
      }
    }

    log.info('mcp_gateway_stopped');
  }
}

function errorContent(msg: string): ToolCallResponse {
  return {
    content: [{ type: 'text', text: msg }],
    isError: true,
  };
}
