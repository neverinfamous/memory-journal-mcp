# Memory Journal MCP Server - TypeScript Version
# Multi-stage build for optimized production image
#
# Security Notes:
# - Last Docker Scout scan: 2027-01-01 on node:26.15.0-alpine3.25 (built image, --only-fixed --only-severity critical,high):
#   0 critical / 0 high (181 packages, 249 MB; no vulnerable packages detected). node:26.13.1/26.14.0 carry unpatched Node CVEs;
#   26.15.0 is only published for alpine3.24/3.25 (no alpine3.23 tag). busybox/busybox-binsh/ssl_client upgraded to 1.38.0-r13.
#   Previously accepted unfixed Alpine findings (git CVE-2025-66413, busybox CVE-2025-60876, nghttp2) are gone on this base.
#   Re-check with `docker scout cves` on each base image or Alpine package update.
#   CI gates already ignore unfixed findings (Scout `only-fixed: true`, Trivy `ignore-unfixed: true`).
# - Runtime vs bundled: the production stage contains only the app (dist/), production node_modules
#   (`pnpm install --prod`), git/curl/ca-certificates and the Alpine libs upgraded below.
#   npm and npx are removed from the runtime image; pnpm exists only in the
#   builder stage (pinned to pnpm@12.31.0 to match CI workflows).
# - Dependency pins live in pnpm-workspace.yaml `overrides` (mirrored in package.json) and .pnpmfile.cjs;
#   .pnpmfile.cjs MUST be copied into every install stage or `--frozen-lockfile` fails the pnpmfile checksum.
# - Both production (`pnpm install --prod`) and dev (`pnpm audit`) trees have 0 npm advisory findings.
#   There are no `npm pack` patched packages in this Dockerfile.
FROM node:26.15.0-alpine3.25 AS builder

WORKDIR /app

# Install build dependencies and upgrade packages for security
# Use Alpine edge for latest security patches (curl CVE-2025-14524, zlib CVE-2026-27171, libcrypto3/libssl3 >=3.5.10-r0, busybox/busybox-binsh/ssl_client >=1.38.0-r12, expat 2.10.0-r0)
RUN apk add --no-cache python3 make g++ gettext 'git>=2.52.1-r0' 'busybox>=1.38.0-r12' 'busybox-binsh>=1.38.0-r12' 'ssl_client>=1.38.0-r12' sqlite-dev && \
    apk add --no-cache --repository=https://dl-cdn.alpinelinux.org/alpine/edge/main 'expat>=2.10.0-r0' 'libexpat>=2.10.0-r0' curl zlib 'libcrypto3>=3.5.10-r0' 'libssl3>=3.5.10-r0' nghttp2-libs && \
    apk upgrade --no-cache

# Install pnpm to ensure reproducible builds across the ecosystem
RUN npm install -g pnpm@12.31.0 && npm cache clean --force

# Copy package files first for better layer caching
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc .pnpmfile.cjs ./

# Install all dependencies (including devDependencies for build)
# The .npmrc has legacy-peer-deps=true to handle zod peer conflicts
# Skip optional linux/x64 CUDA 12 NuGet downloads during postinstall in the CPU-only Alpine image
ENV ONNXRUNTIME_NODE_INSTALL=skip
RUN pnpm install --frozen-lockfile

# Remove protobufjs CLI entirely - not needed at runtime
# Eliminates CVE-2019-10790 (taffydb), CVE-2025-54798 (tmp), CVE-2025-5889 (brace-expansion)
RUN rm -rf node_modules/protobufjs/cli

# Copy source code
COPY tsconfig.json tsconfig.build.json tsup.config.ts ./
COPY src/ ./src/

# Build TypeScript
RUN pnpm run build

# Compile sqlite-vec native extension from source for Alpine (musl libc)
# Pinned by commit SHA and verified by SHA-256 tarball checksum
ARG SQLITE_VEC_COMMIT=e9f598abfa0c06b328d8fe5da9c3760cce74be10
ARG SQLITE_VEC_SHA256=ee2eb0be751c02286d5a6c6c113dd9e754f0ac29973b01aba35a2d736e35ed3b
RUN curl -fsSL --proto '=https' --tlsv1.2 "https://github.com/asg017/sqlite-vec/archive/${SQLITE_VEC_COMMIT}.tar.gz" -o sqlite-vec.tar.gz && \
    echo "${SQLITE_VEC_SHA256}  sqlite-vec.tar.gz" | sha256sum -c - && \
    mkdir -p sqlite-vec-src && \
    tar -xz --strip-components=1 -C sqlite-vec-src -f sqlite-vec.tar.gz && \
    rm -f sqlite-vec.tar.gz && \
    cd sqlite-vec-src && \
    sed -i 's/typedef u_int8_t uint8_t;//g' sqlite-vec.c && \
    sed -i 's/typedef u_int16_t uint16_t;//g' sqlite-vec.c && \
    sed -i 's/typedef u_int32_t uint32_t;//g' sqlite-vec.c && \
    sed -i 's/typedef u_int64_t uint64_t;//g' sqlite-vec.c && \
    make loadable && \
    cp dist/vec0.so /app/vec0.so && \
    cd .. && \
    rm -rf sqlite-vec-src

# Install production-only dependencies in a separate directory for clean copy
RUN mkdir /app/prod_modules && \
    cp package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc .pnpmfile.cjs /app/prod_modules/ && \
    cd /app/prod_modules && \
    pnpm install --frozen-lockfile --prod && \
    rm -rf node_modules/protobufjs/cli

# Strip unnecessary ONNX runtime binaries from production dependencies:
# - Remove onnxruntime-web entirely (browser-only, not needed in Node.js)
# - Remove non-Linux platform binaries from onnxruntime-node (darwin, win32)
RUN rm -rf /app/prod_modules/node_modules/onnxruntime-web \
           /app/prod_modules/node_modules/.onnxruntime-node-* \
           /app/prod_modules/node_modules/onnxruntime-node/bin/napi-v3/darwin \
           /app/prod_modules/node_modules/onnxruntime-node/bin/napi-v3/win32

# Production stage
FROM node:26.15.0-alpine3.25

WORKDIR /app

# Install runtime dependencies with security fixes
# Use Alpine edge for curl with CVE fixes (and nghttp2-libs for CVE-2026-27135)
# Explicit expat/libexpat >=2.10.0-r0 upgrade for CVE-2026-24515, CVE-2026-25210, CVE-2026-115506, CVE-2026-118370, CVE-2026-117610, CVE-2026-113351
# Explicit zlib upgrade for CVE-2026-27171 (MEDIUM)
# Explicit libcrypto3/libssl3 >=3.5.10-r0 upgrade for CVE-2026-107493/84786/124709/121482/107494 and busybox/busybox-binsh/ssl_client >=1.38.0-r12 for CVE-2026-140044 & CVE-2026-124747
RUN apk add --no-cache 'git>=2.52.1-r0' 'busybox>=1.38.0-r12' 'busybox-binsh>=1.38.0-r12' 'ssl_client>=1.38.0-r12' ca-certificates && \
    apk add --no-cache --repository=https://dl-cdn.alpinelinux.org/alpine/edge/main 'expat>=2.10.0-r0' 'libexpat>=2.10.0-r0' curl zlib 'libcrypto3>=3.5.10-r0' 'libssl3>=3.5.10-r0' nghttp2-libs && \
    apk upgrade --no-cache && \
    rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

# Copy built artifacts, sqlite-vec, and production dependencies from builder
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/vec0.so ./vec0.so
COPY --from=builder /app/prod_modules/node_modules ./node_modules
COPY skills ./skills
COPY package.json ./
COPY LICENSE ./

# Create writable data and logs directories while leaving /app read-only to appuser
RUN mkdir -p /app/data /app/logs && chmod 700 /app/data /app/logs

# Create non-root user for security
RUN addgroup -g 1001 -S appgroup && \
    adduser -u 1001 -S appuser -G appgroup && \
    chown -R appuser:appgroup /app/data /app/logs

# Set environment variables
ENV NODE_ENV=production
ENV DB_PATH=/app/data/memory_journal.db
ENV MCP_HOST=0.0.0.0

# Switch to non-root user
USER appuser

# Expose default HTTP transport port and declare persistent data volume
EXPOSE 3000
VOLUME ["/app/data"]

# Health check — validates Node.js runtime is responsive (sufficient for stdio mode,
# which is the default transport). For HTTP mode, override in docker-compose.yml with:
#   healthcheck:
#     test: ["CMD", "curl", "-f", "http://localhost:3000/health"]
#     interval: 30s
#     timeout: 10s
#     retries: 3
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
    CMD sh -c 'if ps | grep "[n]ode.*http" > /dev/null; then curl -f http://localhost:3000/health || exit 1; else node -e "process.exit(0)" || exit 1; fi'

# Run the MCP server
ENTRYPOINT ["node", "dist/cli.js"]

# OCI & MCP Registry Labels
ARG VERSION=0.0.0-dev
LABEL org.opencontainers.image.title="Memory Journal MCP Server"
LABEL org.opencontainers.image.description="Memory Journal MCP Server - Encrypted SQLite project memory, Code Mode, knowledge graphs, hybrid search, GitHub, and OAuth 2.1"
LABEL org.opencontainers.image.version="${VERSION}"
LABEL org.opencontainers.image.source="https://github.com/neverinfamous/memory-journal-mcp"
LABEL org.opencontainers.image.documentation="https://github.com/neverinfamous/memory-journal-mcp/wiki"
LABEL org.opencontainers.image.vendor="Adamic.tech"
LABEL org.opencontainers.image.licenses="MIT"
LABEL io.modelcontextprotocol.server.name="io.github.neverinfamous/memory-journal-mcp"
