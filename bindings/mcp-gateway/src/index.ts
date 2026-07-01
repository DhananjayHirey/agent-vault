#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { loadConfig } from './config.js';
import { log } from './logger.js';
import { AvClient } from './av-client.js';
import { defaultClientFactory } from './downstream.js';
import { McpGateway, type PolicyEvaluatorLike, type WitnessGuardLike, type LearnerClientLike } from './gateway.js';

async function main(): Promise<void> {
  const config = loadConfig();

  // Load native Agent Vault SDK. Fail loudly if the addon isn't built.
  let PolicyEvaluatorCtor: new () => PolicyEvaluatorLike;
  let WitnessGuardCtor: new () => WitnessGuardLike;
  let LearnerClientCtor: new (cfg: { natsUrl: string; tenantId: string }) => LearnerClientLike;

  try {
    // Dynamic import so the process can start even if the .node file path resolution
    // fails at module-graph time — we surface the error with a helpful message.
    const sdk = await import('@agentvault/sdk');
    PolicyEvaluatorCtor = sdk.PolicyEvaluator;
    WitnessGuardCtor = sdk.WitnessGuard;
    LearnerClientCtor = sdk.LearnerClient;
  } catch (err) {
    process.stderr.write(
      `[mcp-gateway] ERROR: @agentvault/sdk native addon not found.\n` +
        `Build it first:\n  cd ../../crates/agentvault-node && npm install && npm run build\n` +
        `Detail: ${err}\n`,
    );
    process.exit(1);
  }

  const avClient = new AvClient(config.avServerUrl, config.avApiKey, config.avTenantId);

  let learnerClient: LearnerClientLike | null = null;
  try {
    learnerClient = new LearnerClientCtor({
      natsUrl: config.avNatsUrl,
      tenantId: config.avTenantId,
    });
  } catch (err) {
    log.warn('learner_init_failed', { error: String(err) });
  }

  const gateway = new McpGateway(config, {
    avClient,
    evaluator: new PolicyEvaluatorCtor(),
    witnessGuard: new WitnessGuardCtor(),
    learnerClient,
    clientFactory: defaultClientFactory,
  });

  await gateway.initialize();

  // Wire the MCP server.
  const server = new Server(
    { name: 'agentvault-mcp-gateway', version: '0.1.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: gateway.getTools(),
  }));

  server.setRequestHandler(CallToolRequestSchema, async request => {
    const { name, arguments: args } = request.params;
    return gateway.handleToolCall(name, (args ?? {}) as Record<string, unknown>);
  });

  // Graceful shutdown on SIGINT / SIGTERM.
  const handleShutdown = async (signal: string) => {
    log.info('signal_received', { signal });
    await gateway.shutdown();
    process.exit(0);
  };
  process.on('SIGINT', () => void handleShutdown('SIGINT'));
  process.on('SIGTERM', () => void handleShutdown('SIGTERM'));

  const transport = new StdioServerTransport();
  await server.connect(transport);
  log.info('mcp_server_connected');
}

main().catch(err => {
  process.stderr.write(`[mcp-gateway] Fatal: ${err}\n`);
  process.exit(1);
});
