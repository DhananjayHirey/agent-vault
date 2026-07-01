import { readFileSync, existsSync } from 'fs';

export interface McpServerEntry {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface GatewayConfig {
  /** Downstream MCP servers to proxy, keyed by short name. */
  mcpServers: Record<string, McpServerEntry>;
  /**
   * Fully-qualified tool names (serverName__toolName) that are classified as READ.
   * Everything not listed here is treated as WRITE (the safer default).
   */
  readTools: string[];
  avServerUrl: string;
  avApiKey: string;
  avTenantId: string;
  /** If set, only rules from this specific policy are loaded. */
  avPolicyId?: string;
  /**
   * When true, allow the call if Agent Vault is unreachable instead of denying.
   * Default: false (fail-closed, the safe default).
   */
  avFailOpen: boolean;
  avNatsUrl: string;
  /** How often (ms) to poll GET /v1/approvals/:id while waiting for human resolution. */
  approvalPollIntervalMs: number;
  /** Max time (ms) to wait for a human to resolve an approval before timing out. */
  approvalTimeoutMs: number;
}

export function loadConfig(): GatewayConfig {
  const configPath = process.env['AV_CONFIG_FILE'] ?? './gateway-config.json';
  let fileConfig: Partial<GatewayConfig> = {};

  if (existsSync(configPath)) {
    try {
      fileConfig = JSON.parse(readFileSync(configPath, 'utf8')) as Partial<GatewayConfig>;
    } catch (err) {
      throw new Error(`Failed to parse config file ${configPath}: ${err}`);
    }
  }

  const avApiKey = process.env['AV_API_KEY'] ?? fileConfig.avApiKey ?? '';
  const avTenantId = process.env['AV_TENANT_ID'] ?? fileConfig.avTenantId ?? '';

  if (!avApiKey) throw new Error('AV_API_KEY is required (env or config file avApiKey)');
  if (!avTenantId) throw new Error('AV_TENANT_ID is required (env or config file avTenantId)');
  if (!fileConfig.mcpServers || Object.keys(fileConfig.mcpServers).length === 0) {
    throw new Error('mcpServers must contain at least one downstream server entry');
  }

  const failOpenEnv = process.env['AV_FAIL_OPEN'];
  const avFailOpen =
    failOpenEnv !== undefined
      ? failOpenEnv.toLowerCase() === 'true'
      : (fileConfig.avFailOpen ?? false);

  return {
    mcpServers: fileConfig.mcpServers,
    readTools: fileConfig.readTools ?? [],
    avServerUrl: process.env['AV_SERVER_URL'] ?? fileConfig.avServerUrl ?? 'http://localhost:8080',
    avApiKey,
    avTenantId,
    avPolicyId: process.env['AV_POLICY_ID'] ?? fileConfig.avPolicyId,
    avFailOpen,
    avNatsUrl: process.env['AV_NATS_URL'] ?? fileConfig.avNatsUrl ?? 'nats://localhost:4222',
    approvalPollIntervalMs: fileConfig.approvalPollIntervalMs ?? 3_000,
    approvalTimeoutMs: fileConfig.approvalTimeoutMs ?? 300_000,
  };
}
