export type LogLevel = 'info' | 'warn' | 'error' | 'debug';

export interface LogFields {
  tenant_id?: string;
  run_id?: string;
  tool_name?: string;
  decision?: string;
  reason_code?: string;
  [key: string]: unknown;
}

function emit(level: LogLevel, msg: string, fields: LogFields = {}): void {
  // All output goes to stderr so it doesn't corrupt the MCP stdio channel.
  const line = JSON.stringify({ level, msg, ts: new Date().toISOString(), ...fields });
  process.stderr.write(line + '\n');
}

export const log = {
  info: (msg: string, fields?: LogFields) => emit('info', msg, fields),
  warn: (msg: string, fields?: LogFields) => emit('warn', msg, fields),
  error: (msg: string, fields?: LogFields) => emit('error', msg, fields),
  debug: (msg: string, fields?: LogFields) => emit('debug', msg, fields),

  decision(fields: Required<Pick<LogFields, 'tenant_id' | 'run_id' | 'tool_name' | 'decision'>> & LogFields): void {
    emit('info', 'policy_decision', fields);
  },
};
