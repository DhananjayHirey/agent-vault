import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { McpServerEntry } from './config.js';

export interface CallToolResult {
  content: Array<{ type: string; text?: string; [key: string]: unknown }>;
  isError?: boolean;
}

/** Minimal interface exposed to the gateway. Allows injection of mocks in tests. */
export interface DownstreamClient {
  listTools(): Promise<Tool[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<CallToolResult>;
  close(): Promise<void>;
}

/** Real downstream client backed by a spawned stdio MCP process. */
export class StdioDownstreamClient implements DownstreamClient {
  private client: Client;

  constructor(client: Client) {
    this.client = client;
  }

  static async connect(name: string, entry: McpServerEntry): Promise<StdioDownstreamClient> {
    const client = new Client(
      { name: `agentvault-gateway/${name}`, version: '0.1.0' },
      { capabilities: {} },
    );
    const transport = new StdioClientTransport({
      command: entry.command,
      args: entry.args ?? [],
      env: entry.env ? { ...process.env, ...entry.env } as Record<string, string> : undefined,
    });
    await client.connect(transport);
    return new StdioDownstreamClient(client);
  }

  async listTools(): Promise<Tool[]> {
    const res = await this.client.listTools();
    return res.tools;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
    const res = await this.client.callTool({ name, arguments: args });
    return res as CallToolResult;
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}

/** Factory signature used by the gateway — injectable for tests. */
export type ClientFactory = (name: string, entry: McpServerEntry) => Promise<DownstreamClient>;

export const defaultClientFactory: ClientFactory = (name, entry) =>
  StdioDownstreamClient.connect(name, entry);
