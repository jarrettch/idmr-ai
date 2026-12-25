import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export const EXPECTED_MCP_ROLE = "mcp_readonly";

export class McpConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpConfigError";
  }
}

interface JwtPayload {
  role?: unknown;
  exp?: unknown;
}

export function inspectMcpJwt(token: string, nowSeconds = Math.floor(Date.now() / 1000)): {
  role: string;
  exp?: number;
} {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new McpConfigError("MCP_SUPABASE_JWT is not a valid JWT (expected 3 segments).");
  }

  let payload: JwtPayload;
  try {
    const json = Buffer.from(parts[1], "base64url").toString("utf8");
    payload = JSON.parse(json) as JwtPayload;
  } catch {
    throw new McpConfigError("MCP_SUPABASE_JWT payload could not be decoded as JSON.");
  }

  if (typeof payload.role !== "string" || payload.role.length === 0) {
    throw new McpConfigError("MCP_SUPABASE_JWT is missing a string 'role' claim.");
  }

  if (payload.role !== EXPECTED_MCP_ROLE) {
    throw new McpConfigError(
      `MCP_SUPABASE_JWT role must be "${EXPECTED_MCP_ROLE}", got "${payload.role}".`
    );
  }

  if (typeof payload.exp === "number" && payload.exp <= nowSeconds) {
    throw new McpConfigError("MCP_SUPABASE_JWT has expired. Mint a new mcp_readonly JWT.");
  }

  return {
    role: payload.role,
    exp: typeof payload.exp === "number" ? payload.exp : undefined,
  };
}

/**
 * Create a least-privilege Supabase client authenticated with the publishable
 * key (apikey header) and a custom JWT scoped strictly to `role = mcp_readonly`.
 * Never reads or falls back to `SUPABASE_SECRET_KEY`.
 */
export function createReadOnlySupabaseClient(
  env: Record<string, string | undefined> = process.env
): SupabaseClient {
  const url = env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const publishableKey = env.SUPABASE_PUBLISHABLE_KEY?.trim();
  const mcpJwt = env.MCP_SUPABASE_JWT?.trim();

  const missing: string[] = [];
  if (!url) missing.push("NEXT_PUBLIC_SUPABASE_URL");
  if (!publishableKey) missing.push("SUPABASE_PUBLISHABLE_KEY");
  if (!mcpJwt) missing.push("MCP_SUPABASE_JWT");

  if (missing.length > 0) {
    throw new McpConfigError(
      `Missing required read-only MCP environment variable(s): ${missing.join(", ")}.`
    );
  }

  inspectMcpJwt(mcpJwt!);

  return createClient(url!, publishableKey!, {
    accessToken: async () => mcpJwt!,
  });
}
