// Settings come only from environment variables. Nothing secret is ever
// committed to the repo: the Connected App's client secret lives only in
// Vercel's environment.

export interface Config {
  /** Public https base of this deployment, no trailing slash. */
  baseUrl: string;
  pbvClientId: string;
  pbvClientSecret: string;
  /** Any string; hashed to a 256-bit AES key for the stored PB Vision token. */
  encryptionKey: string;
  /** If set, only this PB Vision UID can connect. Otherwise the first login claims the server. */
  ownerPbvUid?: string;
  /**
   * OAuth redirect URIs the MCP client may register. Entries match exactly,
   * except: a loopback entry (http://localhost/... or http://127.0.0.1/...)
   * matches any port, and an https entry ending in "/*" matches exactly one
   * more path segment of letters, digits, "_", "-" or "." on that same host.
   */
  allowedRedirectUris: string[];
  /** Change this to sign every connected client out. */
  sessionEpoch: string;
}

/** Claude's hosted callback (claude.ai web, desktop and mobile), plus its claude.com twin. */
export const CLAUDE_REDIRECT_URIS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
];

/**
 * The Gemini app's custom-connector callbacks. Google relays the code through
 * oauth-redirect.googleusercontent.com with a per-connector id after /r/ (or
 * /a/), and registers its sandbox and test relays in the same request, so all
 * six must be allowed or registration fails.
 */
export const GEMINI_REDIRECT_URIS = ["oauth-redirect", "oauth-redirect-sandbox", "oauth-redirect-test"].flatMap(
  (host) => [`https://${host}.googleusercontent.com/r/*`, `https://${host}.googleusercontent.com/a/*`],
);

export const DEFAULT_REDIRECT_URIS = [...CLAUDE_REDIRECT_URIS, ...GEMINI_REDIRECT_URIS];

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env = process.env, requestUrl?: string): Config {
  const missing: string[] = [];
  const need = (name: string): string => {
    const v = env[name]?.trim();
    if (!v) missing.push(name);
    return v ?? "";
  };
  const pbvClientId = need("PBV_CLIENT_ID");
  const pbvClientSecret = need("PBV_CLIENT_SECRET");
  const encryptionKey = need("TOKEN_ENCRYPTION_KEY");
  if (missing.length) {
    throw new ConfigError(`Missing environment variables: ${missing.join(", ")}`);
  }
  if (encryptionKey.length < 32) {
    throw new ConfigError("TOKEN_ENCRYPTION_KEY must be at least 32 characters (use `openssl rand -base64 32`).");
  }

  return {
    baseUrl: resolveBaseUrl(env, requestUrl),
    pbvClientId,
    pbvClientSecret,
    encryptionKey,
    ownerPbvUid: env.OWNER_PBV_UID?.trim() || undefined,
    allowedRedirectUris: env.ALLOWED_REDIRECT_URIS?.trim()
      ? env.ALLOWED_REDIRECT_URIS.split(",").map((u) => u.trim()).filter(Boolean)
      : DEFAULT_REDIRECT_URIS,
    sessionEpoch: env.SESSION_EPOCH?.trim() || "1",
  };
}

function resolveBaseUrl(env: Env, requestUrl?: string): string {
  // PUBLIC_URL wins; then Vercel's stable production domain; then the request.
  const explicit = env.PUBLIC_URL?.trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  const vercel = env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  if (vercel) return `https://${vercel.replace(/\/+$/, "")}`;
  if (requestUrl) return new URL(requestUrl).origin;
  throw new ConfigError("Set PUBLIC_URL to this server's https address.");
}
