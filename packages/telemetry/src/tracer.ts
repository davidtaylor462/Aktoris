import { SpanStatusCode, context, trace, type Span } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BasicTracerProvider, BatchSpanProcessor, SimpleSpanProcessor, type SpanExporter } from "@opentelemetry/sdk-trace-base";

export type AttrValue = string | number | boolean;
export type Attrs = Record<string, AttrValue | undefined>;

/** A started span. Ending twice is a no-op. */
export interface SpanHandle {
  setAttributes(attrs: Attrs): void;
  end(opts?: { error?: string }): void;
}

/** Minimal tracing surface used by the executor; telemetry must never affect run behaviour. */
export interface Tracer {
  startSpan(name: string, opts?: { attributes?: Attrs; parent?: SpanHandle | null }): SpanHandle;
  /** Flushes buffered spans. */
  shutdown(): Promise<void>;
}

export class NoopTracer implements Tracer {
  startSpan(_name?: string, _opts?: { attributes?: Attrs; parent?: SpanHandle | null }): SpanHandle {
    return { setAttributes() {}, end() {} };
  }
  async shutdown(): Promise<void> {}
}

export interface RecordedSpan {
  name: string;
  attributes: Record<string, AttrValue>;
  parent: RecordedSpan | null;
  ended: boolean;
  error?: string;
}

/** Test tracer that keeps spans in memory. */
export class InMemoryTracer implements Tracer {
  readonly spans: RecordedSpan[] = [];
  startSpan(name: string, opts: { attributes?: Attrs; parent?: SpanHandle | null } = {}): SpanHandle {
    const rec: RecordedSpan = { name, attributes: {}, parent: (opts.parent as MemHandle | null | undefined)?.rec ?? null, ended: false };
    this.spans.push(rec);
    const handle = new MemHandle(rec);
    handle.setAttributes(opts.attributes ?? {});
    return handle;
  }
  async shutdown(): Promise<void> {}
}

class MemHandle implements SpanHandle {
  constructor(readonly rec: RecordedSpan) {}
  setAttributes(attrs: Attrs): void {
    for (const [k, v] of Object.entries(attrs)) if (v !== undefined) this.rec.attributes[k] = v;
  }
  end(opts?: { error?: string }): void {
    if (this.rec.ended) return;
    this.rec.ended = true;
    if (opts?.error) this.rec.error = opts.error;
  }
}

class OtelHandle implements SpanHandle {
  private done = false;
  constructor(readonly span: Span) {}
  setAttributes(attrs: Attrs): void {
    for (const [k, v] of Object.entries(attrs)) if (v !== undefined) this.span.setAttribute(k, v);
  }
  end(opts?: { error?: string }): void {
    if (this.done) return;
    this.done = true;
    if (opts?.error) this.span.setStatus({ code: SpanStatusCode.ERROR, message: opts.error });
    this.span.end();
  }
}

export interface OtelTracerOptions {
  /** OTLP/HTTP traces endpoint, e.g. http://collector:4318/v1/traces. Ignored if `exporter` is given. */
  endpoint?: string;
  headers?: Record<string, string>;
  serviceName?: string;
  exporter?: SpanExporter;
  /** Export each span immediately instead of batching (tests). */
  immediate?: boolean;
}

/** Real OpenTelemetry tracer exporting over OTLP/HTTP (JSON/protobuf per exporter). Export failures never throw into the run. */
export class OtelTracer implements Tracer {
  private readonly provider: BasicTracerProvider;
  private readonly tracer;
  constructor(opts: OtelTracerOptions) {
    const exporter = opts.exporter ?? new OTLPTraceExporter({ url: opts.endpoint, headers: opts.headers });
    const processor = opts.immediate ? new SimpleSpanProcessor(exporter) : new BatchSpanProcessor(exporter);
    this.provider = new BasicTracerProvider({
      resource: resourceFromAttributes({ "service.name": opts.serviceName ?? "aktoris" }),
      spanProcessors: [processor],
    });
    this.tracer = this.provider.getTracer("@aktoris/telemetry");
  }
  startSpan(name: string, opts: { attributes?: Attrs; parent?: SpanHandle | null } = {}): SpanHandle {
    const ctx = opts.parent instanceof OtelHandle ? trace.setSpan(context.active(), opts.parent.span) : context.active();
    const handle = new OtelHandle(this.tracer.startSpan(name, {}, ctx));
    handle.setAttributes(opts.attributes ?? {});
    return handle;
  }
  async shutdown(): Promise<void> {
    await this.provider.forceFlush().catch(() => {});
    await this.provider.shutdown().catch(() => {});
  }
}

const NOOP_HANDLE: SpanHandle = { setAttributes() {}, end() {} };

/** Wraps a tracer so no tracing failure can ever propagate into the code being traced. */
export function safeTracer(inner: Tracer): Tracer {
  // Guarded handles are unwrapped again when passed as a parent, so the inner tracer sees its own handles.
  const originals = new WeakMap<SpanHandle, SpanHandle>();
  const guard = (h: SpanHandle): SpanHandle => {
    const g = guardHandle(h);
    originals.set(g, h);
    return g;
  };
  const guardHandle = (h: SpanHandle): SpanHandle => ({
    setAttributes(a) {
      try {
        h.setAttributes(a);
      } catch {
        /* telemetry is best-effort */
      }
    },
    end(o) {
      try {
        h.end(o);
      } catch {
        /* telemetry is best-effort */
      }
    },
  });
  return {
    startSpan(name, opts) {
      try {
        const parent = opts?.parent ? (originals.get(opts.parent) ?? opts.parent) : opts?.parent;
        return guard(inner.startSpan(name, { ...opts, parent }));
      } catch {
        return NOOP_HANDLE;
      }
    },
    async shutdown() {
      try {
        await inner.shutdown();
      } catch {
        /* telemetry is best-effort */
      }
    },
  };
}
