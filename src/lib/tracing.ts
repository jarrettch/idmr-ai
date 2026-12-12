import { LangfuseSpanProcessor } from "@langfuse/otel";
import { setLangfuseTracerProvider } from "@langfuse/tracing";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";

interface TracingState {
  initialized: boolean;
  processor: LangfuseSpanProcessor | null;
}

const GLOBAL_KEY = "__idmrAiTracingState";

function getState(): TracingState {
  const g = globalThis as Record<string, unknown>;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = { initialized: false, processor: null } satisfies TracingState;
  }
  return g[GLOBAL_KEY] as TracingState;
}

/** True when Langfuse credentials are present in the environment. */
export function isTracingEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return Boolean(env.LANGFUSE_PUBLIC_KEY && env.LANGFUSE_SECRET_KEY);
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

  if (!isTracingEnabled()) {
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
