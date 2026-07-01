import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { DownstreamClient, CallToolResult } from '../../src/downstream.js';

export class MockDownstreamClient implements DownstreamClient {
  private toolDefs: Tool[];
  private handler: (name: string, args: Record<string, unknown>) => CallToolResult;
  public callHistory: Array<{ name: string; args: Record<string, unknown> }> = [];

  constructor(
    tools: Tool[] = [
      { name: 'read_file', description: 'Read a file', inputSchema: { type: 'object', properties: {} } },
      { name: 'write_file', description: 'Write a file', inputSchema: { type: 'object', properties: {} } },
      { name: 'execute_shell', description: 'Run shell cmd', inputSchema: { type: 'object', properties: {} } },
    ],
    handler: (name: string, args: Record<string, unknown>) => CallToolResult = () => ({
      content: [{ type: 'text', text: 'mock result' }],
    }),
  ) {
    this.toolDefs = tools;
    this.handler = handler;
  }

  async listTools(): Promise<Tool[]> {
    return this.toolDefs;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
    this.callHistory.push({ name, args });
    return this.handler(name, args);
  }

  async close(): Promise<void> {}
}
