---
name: opentelemetry
version: 1.0.0
tags:
  - "agent-skill"
description: |
  Observability standards using OpenTelemetry. Use when instrumenting applications for distributed tracing, metrics, and structured logging, including GenAI/MCP `gen_ai.*` conventions and Prometheus `/metrics` hygiene. Do NOT use for Datadog-specific `pup`, dashboard, or Agent configuration work (use datadog).
  Triggers on: "OpenTelemetry", "OTel", "distributed tracing", "structured logging", "OTLP", "telemetry".
---

# OpenTelemetry (OTel)

Production standards for instrumenting applications to achieve high-fidelity observability.

## 1. Distributed Tracing

- **Auto-Instrumentation & eBPF**: Rely heavily on auto-instrumentation and "OTel Blueprints." Reserve manual spans for complex business logic.
- **Trace Context Propagation**: Always propagate the `traceparent` and `tracestate` headers across HTTP and RPC boundaries (W3C Trace Context).
- **Span Granularity**: Create spans for logical units of work, not every function call (overhead). Focus on:
  - Incoming HTTP requests
  - Database queries
  - GenAI observability (LLM calls, token exchanges, tool invocations)
  - Background task executions
- **Semantic Conventions**: Use standardized span attributes (for example `http.request.method`, `http.response.status_code`, `db.system.name`, `db.query.text`). Do not invent custom attribute names when standard ones exist.
- **GenAI Semantic Conventions**: When tracing LLM interactions, agent orchestration, or Model Context Protocol (MCP) tool calls, use the official `gen_ai.*` conventions (for example `gen_ai.system`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`) so observability vendors such as Datadog can map and analyze AI token usage and latency.

## 2. Span Implementation Guidelines

- **Status and Errors**: Explicitly set the span status to `Error` when an exception occurs, and record the exception on the span.
- **Payloads**: Avoid logging sensitive PII or massive payloads in span attributes. Log structural identifiers (for example `user.id`, `tenant.id`).

```typescript
// Example: Creating a Span in Node.js
tracer.startActiveSpan('database.query', (span) => {
  try {
    span.setAttribute('db.query.text', queryText)
    const result = db.execute(queryText)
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
- **Prometheus 0.0.4 `/metrics` Hygiene**: Serve `Content-Type: text/plain; version=0.0.4; charset=utf-8`, escape `\`, `"`, and `\n` in label values, never emit `# HELP`/`# TYPE` headers with zero sample lines, and protect non-loopback `/metrics` listeners with host validation or bearer authentication so scrape endpoints are never exposed unauthenticated.
- **Label Cardinality**: Normalize dynamic identifiers (session IDs, URI query strings, `#fragments`) before using them as label values.

## 4. Exporters and Infrastructure

- **OTLP Exporters**: Export telemetry using OTLP (gRPC or HTTP) to an OpenTelemetry Collector rather than directly to backend vendors from the application.
- **Data Transport**: The ecosystem is adopting the OpenTelemetry Arrow Protocol (OTAP) for performant columnar transport.
- **Batching**: Use batch span processors (`BatchSpanProcessor`) in production. Use `SimpleSpanProcessor` only for local debugging.

## 5. Cloudflare Workers Integration

- **Trace Exporters**: Standard OTLP exporters may fail under Workers runtime constraints. Use `@microlabs/otel-cf-workers` or fetch-based HTTP exporters.
- **Context Preservation**: Wrap the Worker's `fetch` or scheduled handler with the telemetry wrapper so trace context flows through the V8 isolate.

## 6. Structured Logging

- **Native OTel Logs SDK**: The Logs signal is stable. Prefer the native OTel Logs SDK (or an OTel-native appender) to emit OTLP logs rather than wrapping legacy loggers.
- **Correlated Logs**: Emit the current `trace_id` and `span_id` on every log line to bridge logs and traces (the native Logs SDK does this through Context).
- **JSON Format**: Output logs as JSON in production. Avoid unstructured string logging.

## 7. Security Gates

- **PII / Secrets Scrubbing**: Scrub sensitive PII, API keys, and secrets before attaching attributes to spans, metrics, or logs. Never include passwords or tokens in trace attributes.
- **Audit Logging**: Configure the audit log path explicitly when separating live audit writes from metrics read-back (for memory-journal-mcp: `AUDIT_LOG_PATH` / `--audit-log`).

## 8. memory-journal-mcp Telemetry

- **Prometheus metrics**: `--metrics-export prometheus` with `MJ_METRICS_PORT` (default loopback `:9465`, `/metrics`; fail-closed bearer auth on non-loopback binds, or the OAuth-protected `/metrics` on the HTTP transport when OAuth 2.1 runs without a static token).
- **Audit stream**: JSONL audit events (`mcp-audit.jsonl`) can be shipped to Loki through Grafana Alloy or to Datadog with a file log config; see the project repository's `examples/observability/`.

## 9. Related Skills

- **`datadog`** (bundled): OpenMetrics v2 scraping (`openmetrics_endpoint`, `timeout: 10`, `.count` counter translation), OTLP HTTP `:4318` ingestion, and `pup` CLI telemetry validation.
- **`memory-journal-mcp`** (bundled): Code Mode contracts and session workflows for the journal server.
