# @agentvault/mcp-gateway

A transparent, policy-enforcing MCP proxy gateway for Agent Vault.

The gateway sits between your MCP client (e.g., Claude Code) and your real MCP tool servers.
Every tool call passes through Agent Vault policy evaluation before reaching the downstream
server — no code changes required in your agent or your tool servers.

```
MCP Client (Claude Code)
        │  stdio
        ▼
  ┌─────────────────────────────────────────────┐
  │          @agentvault/mcp-gateway            │
  │                                             │
  │  PolicyEvaluator (local, zero-latency)      │
  │  WitnessGuard   (SHA-256 state hashing)     │
  │  LearnerClient  (NATS telemetry)            │
  │                                             │
  │  ALLOW  ──────────────────────────────────► │
  │  DENY   → incident filed, error returned    │
  │  REQUIRE_APPROVAL → poll for human OK,      │
  │                     revalidate hash first   │
  └──────────┬──────────────┬───────────────────┘
             │ stdio         │ stdio
             ▼               ▼
     filesystem-mcp    another-mcp-server
```

---

## Prerequisites

1. Agent Vault control plane running (`./start.sh` in the repo root).
2. An API key and tenant ID (see repo README for the one-liner to create them).
3. **Either** the `@agentvault/sdk` native addon built locally (requires Rust installed):

```bash
cd crates/agentvault-node
npm install && npm run build
```

**Or** use the Docker path below — no local Rust installation needed.

---

## Docker setup (no local Rust required)

If you don't have Rust installed locally, build and run the gateway entirely inside Docker.

### 1 — Build the image

Run from the **repo root** (the build context must be the root so Cargo can find the workspace):

```bash
# From agent-vault-control-panel/
docker compose -f docker/docker-compose.yml build mcp-gateway
# Image is tagged: agentvault-mcp-gateway:latest
```

This compiles the Rust native addon for Linux inside Docker (Stage 1) and packages the
TypeScript gateway on top of it (Stage 2). First build takes ~5–10 minutes; subsequent builds
use Docker layer cache.

### 2 — Create your config file

Copy the example and fill in your API key and tenant ID:

```bash
cp bindings/mcp-gateway/gateway-config.docker-example.json gateway-config.json
# Edit gateway-config.json — set avApiKey and avTenantId at minimum
```

Note: `avServerUrl` and `avNatsUrl` default to `host.docker.internal:...` which automatically
resolves to your Windows host inside Docker Desktop — no extra flags needed.

### 3 — Point Claude Code at the Docker image

In your Claude Code `mcpServers` config (e.g., `%APPDATA%\Claude\claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "agentvault-gateway": {
      "command": "docker",
      "args": [
        "run", "--rm", "-i",
        "-e", "AV_API_KEY=av_your_key_here",
        "-e", "AV_TENANT_ID=your-tenant-uuid",
        "-e", "AV_SERVER_URL=http://host.docker.internal:8080",
        "-e", "AV_NATS_URL=nats://host.docker.internal:4222",
        "agentvault-mcp-gateway:latest"
      ]
    }
  }
}
```

Or, mount a config file instead of using individual `-e` flags:

```json
{
  "mcpServers": {
    "agentvault-gateway": {
      "command": "docker",
      "args": [
        "run", "--rm", "-i",
        "-v", "C:/path/to/gateway-config.json:/app/bindings/mcp-gateway/gateway-config.json:ro",
        "agentvault-mcp-gateway:latest"
      ]
    }
  }
}
```

### How it works

Claude Code runs `docker run --rm -i ...` which connects its stdio directly to the container's
stdin/stdout. The gateway speaks MCP over that pipe, spawns downstream tool servers as child
processes inside the container (Node.js and npx are included in the image), and calls back to
the Agent Vault control plane at `host.docker.internal:8080`.

---

---

## Quick start

### 1 — Install

```bash
cd bindings/mcp-gateway
npm install
npm run build   # compiles TypeScript → dist/
```

### 2 — Create `gateway-config.json`

This file uses the **same shape as a Claude Desktop `mcpServers` block**, so you can copy-paste
your existing server entries directly and just add the Agent Vault fields.

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
      "env": {}
    },
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "ghp_..." }
    }
  },
  "readTools": [
    "filesystem__read_file",
    "filesystem__list_directory",
    "github__search_repositories"
  ],
  "avServerUrl": "http://localhost:8080",
  "avApiKey": "av_your_key_here",
  "avTenantId": "your-tenant-uuid",
  "avPolicyId": "optional-specific-policy-uuid",
  "avFailOpen": false,
  "avNatsUrl": "nats://localhost:4222",
  "approvalPollIntervalMs": 3000,
  "approvalTimeoutMs": 300000
}
```

**`readTools`** — fully-qualified tool names (`serverName__toolName`) that are classified as READ
operations. Everything else is treated as WRITE. READ vs. WRITE determines which action type
(`tool_call` vs `write`) is used when evaluating WRITE_ACTION policy rules.

### 3 — Point your MCP client at the gateway

#### Claude Code

**Before** (direct downstream servers):
```json
{
  "mcpServers": {
    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] },
    "github":     { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"] }
  }
}
```

**After** (route everything through the gateway):
```json
{
  "mcpServers": {
    "agentvault-gateway": {
      "command": "node",
      "args": ["/absolute/path/to/bindings/mcp-gateway/dist/index.js"],
      "env": {
        "AV_CONFIG_FILE": "/absolute/path/to/gateway-config.json"
      }
    }
  }
}
```

The gateway re-exposes every downstream tool as `<serverName>__<toolName>` (e.g.,
`filesystem__read_file`, `github__search_repositories`), so your prompts and tool schemas stay
the same — only the config changes.

---

## Environment variables

All fields in `gateway-config.json` can be overridden by environment variables:

| Variable | Config field | Default |
|---|---|---|
| `AV_CONFIG_FILE` | — | `./gateway-config.json` |
| `AV_SERVER_URL` | `avServerUrl` | `http://localhost:8080` |
| `AV_API_KEY` | `avApiKey` | *(required)* |
| `AV_TENANT_ID` | `avTenantId` | *(required)* |
| `AV_POLICY_ID` | `avPolicyId` | *(all active policies)* |
| `AV_FAIL_OPEN` | `avFailOpen` | `false` |
| `AV_NATS_URL` | `avNatsUrl` | `nats://localhost:4222` |

`AV_FAIL_OPEN=false` (the default) is the safe setting: if Agent Vault is unreachable, tool
calls are **denied**. Set it to `true` only in development environments where you want the
gateway to pass calls through even when the control plane is down.

---

## How each policy decision is handled

| Decision | What happens |
|---|---|
| `ALLOW` | Tool call forwarded to the downstream server. |
| `DENY` | Call blocked. MCP error returned. Incident filed (severity MEDIUM). |
| `REQUIRE_APPROVAL` | Witness hash of the tool arguments is captured. Approval request created (with hash). Gateway polls until a human resolves it. Before forwarding, the server revalidates the hash. If the hash no longer matches (`WITNESS_HASH_MISMATCH`), the call is blocked and an incident is filed (severity HIGH). |
| `DOWNGRADE` / `PAUSE` | Treated as ALLOW in the current version (forwarded). |

---

## Approval flow in detail

```
1. Agent calls  filesystem__write_file
2. PolicyEvaluator → REQUIRE_APPROVAL
3. WitnessGuard.captureJson(toolArgs, "tool://filesystem/write_file")
   → StateSnapshot { hash: "abc123..." }
4. POST /v1/approvals { witness: { hash, resourceId }, ttlSeconds: 300 }
5. Gateway polls GET /v1/approvals/:id every 3 s
6. Human resolves via CLI or UI
7. POST /v1/approvals/:id/revalidate { witness: { hash, resourceId } }
   → { witnessValid: true }        ← proceed
   → { witnessValid: false }       ← WITNESS_HASH_MISMATCH, block + incident
8. Tool call forwarded to downstream server.
```

---

## Structured logs

Every policy decision is logged as a JSON line to **stderr** (so it never touches the stdio MCP
channel):

```json
{"level":"info","msg":"policy_decision","ts":"2026-07-01T10:00:00.000Z",
 "tenant_id":"...","run_id":"...","tool_name":"filesystem__write_file",
 "decision":"require_approval","reason_code":"WRITE_NEEDS_REVIEW","is_write":true}
```

---

## Running tests

```bash
npm test
```

Tests run without the native addon or a live Agent Vault server — they use an in-process mock
HTTP server and an injected fake PolicyEvaluator.

---

## Development

```bash
npm run dev     # run from source with tsx (no build step)
npm run build   # compile TypeScript
```
