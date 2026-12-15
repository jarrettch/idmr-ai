import { anthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import type { generateText, LanguageModel } from "ai";

export type LlmProvider = "anthropic" | "google";

type ProviderOptions = Parameters<typeof generateText>[0]["providerOptions"];

export interface RoleModelConfig {
  provider: LlmProvider;
  modelId: string;
  model: LanguageModel;
  providerOptions?: ProviderOptions;
}

const DEFAULT_MODELS: Record<
  LlmProvider,
  { planner: string; generator: string; judge: string }
> = {
  anthropic: {
    planner: "claude-haiku-5-5",
    generator: "claude-sonnet-5-5",
    judge: "claude-haiku-5-5",
  },
  google: {
    planner: "gemini-3.5-flash-lite",
    generator: "gemini-3.8-flash",
    judge: "gemini-3.5-flash-lite",
  },
};

export function resolveLlmProvider(
  env: Record<string, string | undefined> = process.env
): LlmProvider {
  const raw = env.LLM_PROVIDER?.trim().toLowerCase();
  if (!raw || raw === "anthropic") return "anthropic";
  if (raw === "google" || raw === "gemini") return "google";
  throw new Error(
    `Unsupported LLM_PROVIDER "${env.LLM_PROVIDER}". Expected "anthropic" or "google".`
  );
}

function getGoogleProvider(
  env: Record<string, string | undefined> = process.env
) {
  const apiKey = env.GOOGLE_GENERATIVE_AI_API_KEY ?? env.GEMINI_API_KEY;
  return createGoogleGenerativeAI({ apiKey });
}

function createModel(
  provider: LlmProvider,
  modelId: string,
  env: Record<string, string | undefined> = process.env
): LanguageModel {
  if (provider === "google") {
    return getGoogleProvider(env)(modelId);
  }
  return anthropic(modelId);
}

/**
 * Lightweight query-routing model called on every turn to pick retrieval tools.
 * Effort / thinking is pinned minimal so routing stays sub-second.
 */
export function getPlannerModelConfig(
  env: Record<string, string | undefined> = process.env
): RoleModelConfig {
  const provider = resolveLlmProvider(env);
  const modelId = env.PLANNER_MODEL?.trim() || DEFAULT_MODELS[provider].planner;

  if (provider === "google") {
    return {
      provider,
      modelId,
      model: createModel(provider, modelId, env),
      providerOptions: {
        google: { thinkingConfig: { thinkingLevel: "minimal" } },
      },
    };
  }

  // Haiku 5.5 has adaptive thinking ON by default, which routing does not need.
  // Pin effort low and do NOT pass a `thinking` budget (rejected with 400).
  return {
    provider,
    modelId,
    model: createModel(provider, modelId, env),
    providerOptions: { anthropic: { effort: "low" } },
  };
}

/** Primary streaming answer-generation model. */
export function getGeneratorModelConfig(
  env: Record<string, string | undefined> = process.env
): RoleModelConfig {
  const provider = resolveLlmProvider(env);
  const modelId =
    env.GENERATOR_MODEL?.trim() || DEFAULT_MODELS[provider].generator;

  return {
    provider,
    modelId,
    model: createModel(provider, modelId, env),
  };
}

/** Lightweight model for offline LLM-as-judge evaluation runs (Phase 5). */
export function getJudgeModelConfig(
  env: Record<string, string | undefined> = process.env
): RoleModelConfig {
  const provider = resolveLlmProvider(env);
  const modelId = env.JUDGE_MODEL?.trim() || DEFAULT_MODELS[provider].judge;

  return {
    provider,
    modelId,
    model: createModel(provider, modelId, env),
  };
}
