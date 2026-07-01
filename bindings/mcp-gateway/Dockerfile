# Build context: repo root  (docker compose build / docker build -f bindings/mcp-gateway/Dockerfile .)
#
# Stage 1 — Compile the Rust NAPI-RS native addon (Linux x64)
FROM rust:1.88-bookworm AS rust-build

# Match the system deps used by the main Dockerfile so layer caches can be shared.
RUN apt-get update && apt-get install -y --no-install-recommends \
    pkg-config libssl-dev cmake build-essential curl \
    && rm -rf /var/lib/apt/lists/*

# Install Node.js 20 (needed by @napi-rs/cli to drive the build)
RUN curl -fsSL https://deb.nodesource.com/setup_20.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /workspace

# Copy the entire workspace so cargo metadata resolves all members correctly.
COPY Cargo.toml Cargo.lock ./
COPY crates/   crates/
COPY proto/    proto/

# Install napi CLI then compile only the agentvault-node crate.
WORKDIR /workspace/crates/agentvault-node
RUN npm install
RUN npx napi build --platform --release

# ─────────────────────────────────────────────────────────────────────────────
# Stage 2 — Node.js runtime: gateway TypeScript → dist/
FROM node:20-bookworm-slim AS gateway

WORKDIR /app

# Recreate the directory layout that the file: reference in package.json expects.
# bindings/mcp-gateway/package.json has: "@agentvault/sdk": "file:../../crates/agentvault-node"
# From /app/bindings/mcp-gateway that resolves to /app/crates/agentvault-node.
RUN mkdir -p crates/agentvault-node

COPY --from=rust-build /workspace/crates/agentvault-node/package.json  crates/agentvault-node/
COPY --from=rust-build /workspace/crates/agentvault-node/index.js       crates/agentvault-node/
COPY --from=rust-build /workspace/crates/agentvault-node/index.d.ts     crates/agentvault-node/
# Copy whichever .node file was produced (name is platform-specific, e.g. agentvault.linux-x64-gnu.node)
COPY --from=rust-build /workspace/crates/agentvault-node/*.node         crates/agentvault-node/

# Install gateway dependencies (resolves the file: SDK reference above)
COPY bindings/mcp-gateway/package.json  bindings/mcp-gateway/
COPY bindings/mcp-gateway/tsconfig.json bindings/mcp-gateway/
WORKDIR /app/bindings/mcp-gateway
RUN npm install

# Compile TypeScript
COPY bindings/mcp-gateway/src/ src/
RUN npm run build

# Default env — override at runtime via -e flags or a mounted gateway-config.json.
# host.docker.internal resolves to the Docker Desktop host on Windows/Mac automatically.
ENV AV_SERVER_URL=http://host.docker.internal:8080
ENV AV_NATS_URL=nats://host.docker.internal:4222

ENTRYPOINT ["node", "dist/index.js"]
