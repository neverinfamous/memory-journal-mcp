---
name: opentelemetry
metadata:
  version: "1.3.3"
  tags: "agent-skill"
compatibility: "Node >=22.15 (OTel JS SDK 3.2+ / @opentelemetry/sdk-node 0.303+) / runtime-agnostic (@opentelemetry/api 1.10+)"
description: |
  Observability standards using OpenTelemetry. Use when instrumenting applications for distributed tracing, metrics, and structured logging, including GenAI/MCP `gen_ai.*` conventions and Prometheus `/metrics` hygiene. Do NOT use for Datadog-specific `pup`, dashboard, or Agent configuration work (use `datadog`), Prometheus/Grafana/Loki/Datadog stack or dashboard audits, or SQL query authoring.
  Triggers on: "OpenTelemetry", "OTel", "distributed tracing", "OTel metrics", "/metrics", "structured logging", "OTLP", "telemetry".
---

# OpenTelemetry (OTel)

Production standards for instrumenting applications to achieve high-fidelity observability.

## When to Load

- Instrumenting Node.js/TypeScript services, MCP servers, or Cloudflare Workers with OpenTelemetry tracing, metrics, or logs
- Validating OTLP exporters, Prometheus `0.0.4` `/metrics` exposition, or `gen_ai.*` / `mcp.*` semantic conventions
- Do **not** load for Datadog `pup` CLI/dashboard workflows (`datadog`), Prometheus/Grafana/Loki/Datadog stack or dashboard audits, or SQL query authoring

## 1. Distributed Tracing

- **Auto-Instrumentation & eBPF**: Rely heavily on auto-instrumentation and "OTel Blueprints." Reserve manual spans for complex business logic.
- **Trace Context Propagation**: Always propagate the `traceparent` and `tracestate` headers across HTTP and RPC boundaries (W3C Trace Context). JS SDK `3.2+` rejects incoming `traceparent > 256` chars and `tracestate > 2048` chars at parse time, counts all parsed `baggage` entries against `180`-entry / `8192`-byte limits, and extracts single-header `b3` only when the entire header matches.
- **Span Granularity**: Create spans for logical units of work, not every function call (overhead). Focus on:
  - Incoming HTTP requests
  - Database queries
  - GenAI observability (LLM calls, token exchanges, tool invocations)
  - Background task executions
- **Semantic Conventions**: Use standardized span attributes (for example `http.request.method`, `http.response.status_code`, `db.system.name`, `db.query.text`). Stable `db.query.text` requires parameterized/sanitized SQL so literal values and secrets never leak into traces. Record `server.port` only as an integer in `[0, 65535]` and `rpc.grpc.status_code` as a non-negative integer (`0.303+`). Do not invent custom attribute names when standard ones exist.
- **GenAI & MCP Semantic Conventions**: When tracing LLM interactions, agent orchestration, or Model Context Protocol (MCP) tool calls, use the official `gen_ai.*` and `mcp.*` conventions (maintained at **Development** status in `open-telemetry/semantic-conventions-genai` — pin instrumentation versions): prefer `gen_ai.provider.name` (replacing deprecated `gen_ai.system`), `gen_ai.operation.name`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, plus `mcp.method.name`, `mcp.session.id`, `mcp.protocol.version`, `mcp.resource.uri`, and W3C `traceparent` via JSON-RPC `params._meta`, so observability vendors such as Datadog and Grafana can map and analyze AI token usage and latency.

## 2. Span Implementation Guidelines

- **Status and Errors**: Explicitly set the span status to `Error` when an exception occurs, and record the exception on the span.
- **Payloads**: Avoid logging sensitive PII or massive payloads in span attributes. Log structural identifiers (for example `user.id`, `tenant.id`). JS SDK `3.2+` limits nested array/map span, link, and log attributes to `64` levels (replacing deeper values with `null`).

```typescript
// Example: Creating a Span in Node.js
tracer.startActiveSpan('database.query', (span) => {
  try {
    span.setAttribute('db.system.name', 'postgresql')
    span.setAttribute('db.query.text', queryText)
    const result = db.execute(queryText, params)
    span.setStatus({ code: SpanStatusCode.OK })
    return result
  } catch (error: unknown) {
    const err = error instanceof Error ? error : new Error(String(error))
    span.recordException(err)
    span.setStatus({ code: SpanStatusCode.ERROR, message: err.message })
    throw error
  } finally {
    span.end()
  }
})
```

## 3. Metrics & Exposition Hygiene

- **RED Metrics**: Focus on Rate (requests/sec), Errors (error rate), and Duration (latency distribution).
- **Histograms over Summaries**: Use histograms for latency so percentiles aggregate correctly across instances.
- **OTLP Cumulative Monotonic Sum Invariant**: Only export `aggregationTemporality: CUMULATIVE` with `isMonotonic: true` for values that strictly increase over the process lifetime. Snapshots of active resources that drop when connections close (such as open-connection byte totals) must be emitted as `gauge` (or accumulated monotonically across closed connections), never as monotonic cumulative sums.
- **Prometheus 0.0.4 `/metrics` Hygiene**: Serve `Content-Type: text/plain; version=0.0.4; charset=utf-8`, escape `\`, `"`, and `\n` in label values, never emit `# HELP`/`# TYPE` headers with zero sample lines, and require bearer/OAuth authentication on non-loopback `/metrics` binds (paired with `Host` header validation on loopback/configured binds) so scrape endpoints are never exposed unauthenticated. `MeterProvider` `3.2+` adds experimental `viewMatchingMode`, and `@opentelemetry/exporter-prometheus` `0.303+` returns HTTP `500` rather than an unhandled exception if metric serialization throws.
- **Label Cardinality**: Normalize dynamic identifiers (session IDs, URI query strings, `#fragments`) before using them as label values.

## 4. Exporters and Infrastructure

- **OTLP Exporters**: Export telemetry using OTLP (gRPC or HTTP) to an OpenTelemetry Collector rather than directly to backend vendors from the application. In `@opentelemetry/sdk-node` `0.303+` declarative config, omitted `otlp_grpc` endpoints default to `http://localhost:4317` (ignoring `OTEL_EXPORTER_OTLP_*_ENDPOINT` env fallbacks) and `otlp_grpc.tls.insecure` is ignored with a `diag.warn` on `https://` endpoints; OTLP/JSON encodes `NaN`/`±Infinity` as ProtoJSON strings and integers above `Number.MAX_SAFE_INTEGER` as `doubleValue`.
- **Data Transport**: The OpenTelemetry Arrow Protocol (OTAP, Phase 2 Rust OTel-Arrow Dataflow Engine) is currently **Incubating** for performant columnar transport; continue using standard OTLP HTTP/gRPC for production workloads.
- **Batching**: Use batch span processors (`BatchSpanProcessor`) in production. Use `SimpleSpanProcessor` only for local debugging.

## 5. Cloudflare Workers Integration

- **Trace Exporters**: On Cloudflare Workers, prefer Cloudflare's native platform OTel integration (`observability.traces.destinations` in `wrangler.jsonc`) first for zero-overhead OTLP trace/log export; reserve `@microlabs/otel-cf-workers` (with `nodejs_compat`) or fetch-based HTTP exporters for custom in-isolate SDK spans.
- **Context Preservation**: Wrap the Worker's `fetch` or scheduled handler with the telemetry wrapper so trace context flows through the V8 isolate.

## 6. Structured Logging

- **Native OTel Logs SDK & JS SDK `3.2+` (`@opentelemetry/sdk-node 0.303+`)**: The Logs signal is stable; JS SDK `3.2+` folds `@opentelemetry/api-logs` into `@opentelemetry/api` (`1.10+`) and supports `startNodeSdk()` (`0.303+` adds `idGenerator` and declarative `tracer_configurator/development`) with declarative configuration (`@opentelemetry/sdk-config`, `file_format: "1.2"`). Always await `sdk.shutdown()` / `provider.forceFlush()` with a bounded timeout on graceful shutdown (`3.2+` / `0.303+` waits for every span/log processor and metric reader before settling). Use the native Logs SDK (or an OTel-native appender) to emit OTLP logs rather than wrapping legacy loggers.
- **Correlated Logs**: Emit the current `trace_id` and `span_id` on every log line to bridge logs and traces (the native Logs SDK does this through Context).
- **JSON Format & Stdio Framing**: Output logs as JSON in production (avoid unstructured string logging). Keep application logs on `stderr` so `stdout` JSON-RPC framing stays intact; in `memory-journal-mcp`, `--audit-log stderr` emits pure JSONL events with `requestId` correlation to `stderr`.

## 7. Security Gates

- **PII / Secrets Scrubbing**: Scrub sensitive PII, API keys, and secrets before attaching attributes to spans, metrics, or logs. Never include passwords or tokens in trace attributes. When testing tag/label redaction, include space-delimited secret flag strings (for example `curl --token <secret>` without `/`) alongside URL credentials so `path.basename()`-style truncation cannot mask leaks.
- **Audit Logging**: Configure `AUDIT_LOG_PATH` / `--audit-log` to emit JSONL audit events (read by `memory://audit` and `search_audit_log`, whereas `stderr` disables disk read-back), kept separate from optional metrics persistence (`--persist-metrics` / `PERSIST_METRICS` and `--metrics-path` / `METRICS_PATH`).

## 8. memory-journal-mcp Telemetry

- **Prometheus metrics**: `--metrics-export prometheus` with `MJ_METRICS_HOST` (default `127.0.0.1`), `MJ_METRICS_PORT` / `--metrics-port` (default `:9465`, `/metrics`; non-loopback binds fail closed without static bearer `MCP_AUTH_TOKEN`, or use OAuth-protected `/metrics` on the HTTP transport gated by `audit` scope; `mcp_user_calls_total` requires `audit` scope across both standalone `MCP_AUTH_SCOPES` and HTTP OAuth modes).
- **Audit stream**: JSONL audit events (`mcp-audit.jsonl`) can be shipped to Loki through Grafana Alloy or to Datadog with a file log config; see the project repository's `examples/observability/`.

## 9. Related Skills

- **`datadog`** (bundled): OpenMetrics v2 scraping (`openmetrics_endpoint`, `timeout: 10`, `.count` counter translation), OTLP HTTP `:4318` ingestion, and `pup` CLI telemetry validation.
- **`memory-journal-mcp`** (bundled): Code Mode contracts and session workflows for the journal server.
