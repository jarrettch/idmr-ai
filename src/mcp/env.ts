import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "dotenv";

/**
 * Only these keys are read from `.env.local` by the MCP server.
 * Privileged app keys such as `SUPABASE_SECRET_KEY` are excluded so the MCP
 * process never inherits admin credentials from a shared local env file.
 */
export const MCP_ALLOWED_ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_PUBLISHABLE_KEY",
  "MCP_SUPABASE_JWT",
  "OPENAI_API_KEY",
] as const;

export type McpAllowedEnvKey = (typeof MCP_ALLOWED_ENV_KEYS)[number];

export function defaultEnvLocalPath(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(thisDir, "../../.env.local");
}

/**
 * Populate missing allowlisted environment variables from `.env.local`
 * resolved relative to this module (independent of `process.cwd()`).
 * Writes nothing to stdout or stderr.
 */
export function loadMcpEnv(
  envFilePath: string = defaultEnvLocalPath(),
  targetEnv: Record<string, string | undefined> = process.env
): { loadedKeys: McpAllowedEnvKey[]; envFilePath: string; found: boolean } {
  if (!existsSync(envFilePath)) {
    return { loadedKeys: [], envFilePath, found: false };
  }

  const parsed = parse(readFileSync(envFilePath, "utf8"));
  const loadedKeys: McpAllowedEnvKey[] = [];

  for (const key of MCP_ALLOWED_ENV_KEYS) {
    if (targetEnv[key] === undefined && parsed[key] !== undefined && parsed[key] !== "") {
      targetEnv[key] = parsed[key];
      loadedKeys.push(key);
    }
  }

  return { loadedKeys, envFilePath, found: true };
}
