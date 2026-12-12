import type { Tracer } from "@opentelemetry/api";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import { setLangfuseTracerProvider } from "@langfuse/tracing";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";

interface TracingState {
  initialized: boolean;
  provider: NodeTracerProvider | null;
  processor: LangfuseSpanProcessor | null;
}

const GLOBAL_KEY = "__idmrAiTracingState";

function getState(): TracingState {
  const g = globalThis as Record<string, unknown>;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = {
      initialized: false,
      provider: null,
      processor: null,
    } satisfies TracingState;
  }
  return g[GLOBAL_KEY] as TracingState;
}

/**
 * True when Langfuse tracing is active. Once `initTracing()` has run at server
 * boot, this reflects the active processor rather than re-reading `process.env`
 * so SDK spans and Vercel AI SDK spans stay in sync across dev env reloads.
 */
export function isTracingEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  const state = getState();
  if (state.initialized) {
    return state.processor !== null;
  }
  return Boolean(env.LANGFUSE_PUBLIC_KEY && env.LANGFUSE_SECRET_KEY);
}

/**
 * Return an OpenTelemetry tracer scoped as `"ai"` backed directly by our
 * NodeTracerProvider. Passing this into Vercel AI SDK `experimental_telemetry`
 * guarantees `generateText` and `streamText` spans export to Langfuse even if
 * Next.js or another library shadows the global OTel tracer registry.
 */
export function getAiSdkTracer(): Tracer | undefined {
  return getState().provider?.getTracer("ai");
}

/**
 * Register the OpenTelemetry NodeTracerProvider with LangfuseSpanProcessor.
 * Safe to call multiple times (idempotent across hot reloads) and a no-op
 * when LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY are unset.
 */
export function initTracing(): LangfuseSpanProcessor | null {
  const state = getState();
  if (state.initialized) return state.processor;
  state.initialized = true;

  if (!Boolean(process.env.LANGFUSE_PUBLIC_KEY && process.env.LANGFUSE_SECRET_KEY)) {
    return null;
  }

  const processor = new LangfuseSpanProcessor({
    publicKey: process.env.LANGFUSE_PUBLIC_KEY,
    secretKey: process.env.LANGFUSE_SECRET_KEY,
    baseUrl: process.env.LANGFUSE_BASE_URL,
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "development",
  });

  const provider = new NodeTracerProvider({
    spanProcessors: [processor],
  });
  provider.register();
  setLangfuseTracerProvider(provider);

  state.provider = provider;
  state.processor = processor;
  return processor;
}

/**
 * Flush buffered OpenTelemetry spans to Langfuse. Call inside Next.js `after()`
 * in route handlers so Vercel serverless functions do not freeze before spans
 * finish exporting.
 */
export async function flushTracing(): Promise<void> {
  const { processor } = getState();
  if (!processor) return;
  try {
    await processor.forceFlush();
  } catch (err) {
    console.error("Langfuse trace flush failed:", err);
  }
}
