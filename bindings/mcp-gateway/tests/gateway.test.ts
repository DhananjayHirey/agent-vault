import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { MockAvServer } from './helpers/mock-av-server.js';
import { MockDownstreamClient } from './helpers/mock-downstream.js';
import { McpGateway, type PolicyEvaluatorLike, type WitnessGuardLike } from '../src/gateway.js';
import { AvClient } from '../src/av-client.js';
import type { GatewayConfig } from '../src/config.js';

// ── Fake native bindings ───────────────────────────────────────────────────

/** Configurable in-memory policy evaluator — no native addon required. */
class FakePolicyEvaluator implements PolicyEvaluatorLike {
  rules: Array<{ targetType: string; targetSelector: string; action: string; reasonCode?: string }> = [];

  loadRulesJson(rules: string): void {
    const parsed = JSON.parse(rules) as { rules?: typeof this.rules };
    if (parsed.rules) this.rules = parsed.rules;
  }

  addRuleJson(ruleJson: string): void {
    this.rules.push(JSON.parse(ruleJson) as (typeof this.rules)[number]);
  }

  evaluate(
    actionType: string,
    resource: string,
    _context: Record<string, unknown>,
  ): { decision: string; reasonCode?: string } {
    for (const rule of this.rules) {
      const typeMatch =
        (actionType === 'tool_call' && rule.targetType === 'TOOL') ||
        (actionType === 'write' && rule.targetType === 'WRITE_ACTION');
      const resourceMatch =
        rule.targetSelector === '*' || rule.targetSelector === resource;
      if (typeMatch && resourceMatch) {
        return { decision: rule.action.toLowerCase(), reasonCode: rule.reasonCode };
      }
    }
    return { decision: 'allow', reasonCode: 'NO_RULE_MATCHED' };
  }
}

class FakeWitnessGuard implements WitnessGuardLike {
  captureJson(value: string, uri: string) {
    // Deterministic hash — just a hex representation of a fixed seed.
    const hash = Buffer.from(value + uri).toString('hex').padEnd(64, '0').slice(0, 64);
    return {
      hash,
      resourceUri: uri,
      capturedAt: new Date().toISOString(),
      formatVersion: 1,
      sizeBytes: value.length,
      preimage: new Uint8Array(Buffer.from(value)),
    };
  }

  verifyJson(
    snapshot: ReturnType<FakeWitnessGuard['captureJson']>,
    current: string,
  ) {
    const expected = snapshot.hash;
    const currentHash = Buffer.from(current + snapshot.resourceUri).toString('hex').padEnd(64, '0').slice(0, 64);
    return {
      result: expected === currentHash ? 'valid' : 'state_changed',
      originalHash: expected,
      currentHash,
    };
  }
}

// ── Test helpers ───────────────────────────────────────────────────────────

function makeConfig(overrides: Partial<GatewayConfig> & { avServerUrl: string }): GatewayConfig {
  return {
    mcpServers: { testServer: { command: 'echo', args: [] } },
    readTools: ['testServer__read_file'],
    avApiKey: 'test-key',
    avTenantId: 'test-tenant',
    avFailOpen: false,
    avNatsUrl: 'nats://localhost:4222',
    approvalPollIntervalMs: 50,
    approvalTimeoutMs: 5_000,
    ...overrides,
  };
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe('McpGateway policy enforcement', () => {
  let mockAv: MockAvServer;
  let downstream: MockDownstreamClient;
  let evaluator: FakePolicyEvaluator;
  let gateway: McpGateway;

  beforeEach(async () => {
    mockAv = new MockAvServer();
    await mockAv.start();

    downstream = new MockDownstreamClient();
    evaluator = new FakePolicyEvaluator();

    const config = makeConfig({ avServerUrl: `http://127.0.0.1:${mockAv.port}` });
    const avClient = new AvClient(config.avServerUrl, config.avApiKey, config.avTenantId);

    gateway = new McpGateway(config, {
      avClient,
      evaluator,
      witnessGuard: new FakeWitnessGuard(),
      learnerClient: null,
      clientFactory: async () => downstream,
    });

    await gateway.initialize();
  });

  afterEach(async () => {
    await gateway.shutdown();
    await mockAv.stop();
  });

  // ── ALLOW path ─────────────────────────────────────────────────────────

  it('ALLOW: forwards the call to the downstream server and returns its result', async () => {
    evaluator.rules = [
      { targetType: 'TOOL', targetSelector: 'read_file', action: 'ALLOW', reasonCode: 'SAFE_READ' },
    ];

    const result = await gateway.handleToolCall('testServer__read_file', { path: '/tmp/file.txt' });

    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toBe('mock result');
    expect(downstream.callHistory).toHaveLength(1);
    expect(downstream.callHistory[0].name).toBe('read_file');
  });

  // ── DENY path ──────────────────────────────────────────────────────────

  it('DENY: blocks the call, does NOT forward, and files an incident', async () => {
    evaluator.rules = [
      { targetType: 'TOOL', targetSelector: 'execute_shell', action: 'DENY', reasonCode: 'SHELL_BLOCKED' },
    ];

    const result = await gateway.handleToolCall('testServer__execute_shell', { cmd: 'rm -rf /' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('SHELL_BLOCKED');
    expect(downstream.callHistory).toHaveLength(0);
    expect(mockAv.capturedIncidents).toHaveLength(1);
    const incident = mockAv.capturedIncidents[0] as { reasonCode: string };
    expect(incident.reasonCode).toBe('SHELL_BLOCKED');
  });

  // ── REQUIRE_APPROVAL path ──────────────────────────────────────────────

  it('REQUIRE_APPROVAL: waits for approval then forwards the call', async () => {
    evaluator.rules = [
      { targetType: 'WRITE_ACTION', targetSelector: '*', action: 'REQUIRE_APPROVAL', reasonCode: 'WRITE_NEEDS_REVIEW' },
    ];
    mockAv.nextApproval({ status: 'APPROVED', revalidateResponse: { witnessValid: true } });

    const result = await gateway.handleToolCall('testServer__write_file', { path: '/tmp/out.txt', content: 'hello' });

    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toBe('mock result');
    expect(downstream.callHistory).toHaveLength(1);
    expect(mockAv.capturedIncidents).toHaveLength(0);
  });

  it('REQUIRE_APPROVAL: blocks when human rejects the approval', async () => {
    evaluator.rules = [
      { targetType: 'WRITE_ACTION', targetSelector: '*', action: 'REQUIRE_APPROVAL', reasonCode: 'WRITE_NEEDS_REVIEW' },
    ];
    mockAv.nextApproval({ status: 'REJECTED' });

    const result = await gateway.handleToolCall('testServer__write_file', { path: '/tmp/out.txt', content: 'hello' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('rejected');
    expect(downstream.callHistory).toHaveLength(0);
  });

  // ── Witness mismatch path ──────────────────────────────────────────────

  it('REQUIRE_APPROVAL + witness mismatch: blocks the call and files WITNESS_HASH_MISMATCH incident', async () => {
    evaluator.rules = [
      { targetType: 'WRITE_ACTION', targetSelector: '*', action: 'REQUIRE_APPROVAL', reasonCode: 'WRITE_NEEDS_REVIEW' },
    ];
    // Server says approved, but revalidation returns witnessValid: false.
    mockAv.nextApproval({
      status: 'APPROVED',
      revalidateResponse: { witnessValid: false, reasonCode: 'WITNESS_HASH_MISMATCH' },
    });

    const result = await gateway.handleToolCall('testServer__write_file', { path: '/tmp/out.txt', content: 'hello' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('WITNESS_HASH_MISMATCH');
    // Must NOT forward after a mismatch.
    expect(downstream.callHistory).toHaveLength(0);
    // Must file an incident.
    expect(mockAv.capturedIncidents).toHaveLength(1);
    const incident = mockAv.capturedIncidents[0] as { reasonCode: string };
    expect(incident.reasonCode).toBe('WITNESS_HASH_MISMATCH');
  });

  // ── Tool registry ──────────────────────────────────────────────────────

  it('exposes downstream tools namespaced as serverName__toolName', () => {
    const tools = gateway.getTools();
    const names = tools.map(t => t.name);
    expect(names).toContain('testServer__read_file');
    expect(names).toContain('testServer__write_file');
    expect(names).toContain('testServer__execute_shell');
  });

  // ── Fail-open / fail-closed ────────────────────────────────────────────

  it('fail-closed: denies calls when AV server is unreachable during policy load', async () => {
    // Gateway with a bad AV URL and fail-open=false; initialize should throw.
    const badConfig = makeConfig({ avServerUrl: 'http://127.0.0.1:1', avFailOpen: false });
    const avClient = new AvClient(badConfig.avServerUrl, badConfig.avApiKey, badConfig.avTenantId);
    const badGateway = new McpGateway(badConfig, {
      avClient,
      evaluator: new FakePolicyEvaluator(),
      witnessGuard: new FakeWitnessGuard(),
      learnerClient: null,
      clientFactory: async () => new MockDownstreamClient(),
    });
    await expect(badGateway.initialize()).rejects.toThrow();
  });

  it('fail-open: allows calls when AV server is unreachable and avFailOpen=true', async () => {
    const openConfig = makeConfig({ avServerUrl: 'http://127.0.0.1:1', avFailOpen: true });
    const avClient = new AvClient(openConfig.avServerUrl, openConfig.avApiKey, openConfig.avTenantId);
    const ds = new MockDownstreamClient();
    const openGateway = new McpGateway(openConfig, {
      avClient,
      evaluator: new FakePolicyEvaluator(),
      witnessGuard: new FakeWitnessGuard(),
      learnerClient: null,
      clientFactory: async () => ds,
    });
    // Should not throw even though AV is unreachable.
    await openGateway.initialize();

    const result = await openGateway.handleToolCall('testServer__read_file', {});
    expect(result.isError).toBeFalsy();
    expect(ds.callHistory).toHaveLength(1);

    await openGateway.shutdown();
  });
});
