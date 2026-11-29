import { randomToken, safeEqual, sha256, verifyPkce } from "./crypto.js";
import type { Config } from "./config.js";
import type { KV } from "./store.js";
import type { PbvClient } from "./pbvision.js";

// A minimal OAuth 2.1 authorization server for MCP clients (Claude's custom
// connectors). Signing in is delegated to PB Vision: the person proves who
// they are by logging in to PB Vision, and only the owner's account is let in.
//
//   Claude ──/authorize──▶ this server ──▶ PB Vision login & consent (Connected App)
//   PB Vision ──/pbvision/callback──▶ owner check, store the PB Vision token
//   this server ──code──▶ Claude ──/token──▶ access + refresh token for /mcp

const ACCESS_TTL = 60 * 60; // 1 hour
const REFRESH_TTL = 90 * 24 * 60 * 60; // 90 days, renewed on every refresh
const CODE_TTL = 5 * 60;
const PENDING_TTL = 10 * 60;
/** Registered clients expire after 30 days without use; each token call renews them. */
const CLIENT_TTL = 30 * 24 * 60 * 60;
export const MCP_SCOPE = "pbvision.read";

interface ClientRecord {
  client_id: string;
  redirect_uris: string[];
  client_name?: string;
  token_endpoint_auth_method: "none" | "client_secret_post" | "client_secret_basic";
  secret_hash?: string;
}

interface PendingAuth {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  resource?: string;
  /** Our own PKCE verifier for the PB Vision leg (PB Vision requires PKCE too). */
  pbvVerifier?: string;
}

interface Grant {
  clientId: string;
  resource?: string;
  /** SESSION_EPOCH when issued; grants from an older epoch are refused. Missing means "1". */
  epoch?: string;
}

const grantLive = (grant: Grant, config: Config) => (grant.epoch ?? "1") === config.sessionEpoch;

export interface OAuthDeps {
  config: Config;
  kv: KV;
  pbv: PbvClient;
}

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra },
  });

const oauthError = (error: string, description: string, status = 400) =>
  json({ error, error_description: description }, status);

/** Headers for the few HTML pages: no scripts, no framing, no referrer. */
const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "X-Frame-Options": "DENY",
};

const page = (title: string, message: string, status = 200) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<title>${escapeHtml(title)}</title><body style="font-family:system-ui;max-width:32rem;margin:3rem auto;padding:0 1rem">` +
      `<h1 style="font-size:1.3rem">${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></body>`,
    { status, headers: PAGE_HEADERS },
  );

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function protectedResourceMetadata(config: Config) {
  return {
    resource: `${config.baseUrl}/mcp`,
    authorization_servers: [config.baseUrl],
    scopes_supported: [MCP_SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "Personal PB Vision (read-only)",
  };
}

export function authorizationServerMetadata(config: Config) {
  const b = config.baseUrl;
  return {
    issuer: b,
    authorization_endpoint: `${b}/authorize`,
    token_endpoint: `${b}/token`,
    registration_endpoint: `${b}/register`,
    revocation_endpoint: `${b}/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: [MCP_SCOPE],
  };
}

const LOOPBACK = new Set(["localhost", "127.0.0.1"]);

const SEGMENT = /^[A-Za-z0-9_.-]+$/;

/**
 * Only pre-listed redirect URIs (ALLOWED_REDIRECT_URIS; by default Claude's
 * and the Gemini app's hosted callbacks). For a listed loopback URI the port
 * is ignored, as OAuth for native apps requires. An https entry ending in
 * "/*" allows exactly one extra path segment on the same host (Gemini puts a
 * per-connector id there); nothing else is a wildcard.
 */
export function redirectAllowed(uri: string, config: Config): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash || u.search || u.username || u.password) return false;
  return config.allowedRedirectUris.some((allowed) => {
    let a: URL;
    try {
      a = new URL(allowed);
    } catch {
      return false;
    }
    if (u.protocol !== a.protocol || u.hostname !== a.hostname) return false;
    if (a.pathname.endsWith("/*")) {
      if (a.protocol !== "https:" || u.port !== a.port) return false;
      const prefix = a.pathname.slice(0, -1);
      if (!u.pathname.startsWith(prefix)) return false;
      const rest = u.pathname.slice(prefix.length);
      return SEGMENT.test(rest) && rest !== "." && rest !== "..";
    }
    if (u.pathname !== a.pathname) return false;
    if (u.protocol === "http:") return LOOPBACK.has(u.hostname);
    return u.protocol === "https:" && u.port === a.port;
  });
}

// ---------- Dynamic client registration (RFC 7591) ----------

export async function register(req: Request, { config, kv }: OAuthDeps): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return oauthError("invalid_client_metadata", "Body must be JSON.");
  }
  const redirectUris = body.redirect_uris;
  if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > 10) {
    return oauthError("invalid_redirect_uri", "redirect_uris is required.");
  }
  for (const uri of redirectUris) {
    if (typeof uri !== "string" || !redirectAllowed(uri, config)) {
      return oauthError("invalid_redirect_uri", `Redirect URI not allowed on this server: ${String(uri)}`);
    }
  }
  const method = (body.token_endpoint_auth_method as string | undefined) ?? "none";
  if (!["none", "client_secret_post", "client_secret_basic"].includes(method)) {
    return oauthError("invalid_client_metadata", "Unsupported token_endpoint_auth_method.");
  }

  const clientId = `c_${randomToken(16)}`;
  const record: ClientRecord = {
    client_id: clientId,
    redirect_uris: redirectUris as string[],
    client_name: typeof body.client_name === "string" ? body.client_name.slice(0, 100) : undefined,
    token_endpoint_auth_method: method as ClientRecord["token_endpoint_auth_method"],
  };
  let clientSecret: string | undefined;
  if (method !== "none") {
    clientSecret = randomToken(32);
    record.secret_hash = sha256(clientSecret);
  }
  await kv.set(`client:${clientId}`, JSON.stringify(record), { ttlSeconds: CLIENT_TTL });

  return json(
    {
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
      redirect_uris: record.redirect_uris,
      client_name: record.client_name,
      token_endpoint_auth_method: method,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: MCP_SCOPE,
    },
    201,
  );
}

async function getClient(kv: KV, clientId: string | null): Promise<ClientRecord | null> {
  if (!clientId) return null;
  const raw = await kv.get(`client:${clientId}`);
  return raw ? (JSON.parse(raw) as ClientRecord) : null;
}

// ---------- /authorize ----------

export async function authorize(req: Request, { kv, pbv }: OAuthDeps): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const client = await getClient(kv, q.get("client_id"));
  const redirectUri = q.get("redirect_uri");
  // Never redirect to an unverified URI: show an error page instead.
  if (!client) return page("Unknown app", "This app isn't registered with this server. Remove and re-add the connector.", 400);
  if (!redirectUri || !client.redirect_uris.includes(redirectUri)) {
    return page("Redirect not allowed", "The app sent a return address this server doesn't recognise.", 400);
  }
  const back = (error: string, description: string) => {
    const u = new URL(redirectUri);
    u.searchParams.set("error", error);
    u.searchParams.set("error_description", description);
    if (q.get("state")) u.searchParams.set("state", q.get("state")!);
    return Response.redirect(u.toString(), 302);
  };
  if (q.get("response_type") !== "code") return back("unsupported_response_type", "Only code is supported.");
  const challenge = q.get("code_challenge");
  if (!challenge || q.get("code_challenge_method") !== "S256") {
    return back("invalid_request", "PKCE with S256 is required.");
  }

  const pending: PendingAuth = {
    clientId: client.client_id,
    redirectUri,
    codeChallenge: challenge,
    state: q.get("state") ?? undefined,
    resource: q.get("resource") ?? undefined,
    pbvVerifier: randomToken(48),
  };
  const state = randomToken(24);
  if (!(await kv.set(`pending:${state}`, JSON.stringify(pending), { ttlSeconds: PENDING_TTL, nx: true }))) {
    return back("server_error", "Could not start sign-in. Try again.");
  }
  return Response.redirect(pbv.authorizeUrl(state, pending.pbvVerifier!), 302);
}

// ---------- /pbvision/callback ----------

export async function pbvCallback(req: Request, { config, kv, pbv }: OAuthDeps): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const state = q.get("state");
  const raw = state ? await kv.take(`pending:${state}`) : null;
  if (!raw) return page("Sign-in expired", "This sign-in link has expired. Start again from Claude.", 400);
  const pending = JSON.parse(raw) as PendingAuth;

  const back = (params: Record<string, string>) => {
    const u = new URL(pending.redirectUri);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    if (pending.state) u.searchParams.set("state", pending.state);
    return Response.redirect(u.toString(), 302);
  };

  if (q.get("error")) return back({ error: "access_denied", error_description: "PB Vision sign-in was cancelled." });
  const code = q.get("code");
  if (!code || !pending.pbvVerifier) return back({ error: "invalid_request", error_description: "PB Vision returned no code." });

  let token;
  let uid: string;
  try {
    token = await pbv.exchangeCode(code, pending.pbvVerifier);
    // The new token isn't saved yet (owner not checked), so call with it directly.
    uid = String((await pbv.profile(token.accessToken)).uid ?? "");
    if (!uid) throw new Error("profile returned no uid");
  } catch (err) {
    // Details go to the server log, not the page.
    console.error("PB Vision sign-in failed:", err instanceof Error ? err.message : String(err));
    return page("PB Vision sign-in failed", "PB Vision didn't complete the sign-in. Try connecting again from Claude.", 502);
  }

  // Owner check: OWNER_PBV_UID if set, otherwise the first account to
  // connect claims the server for good.
  const owner = config.ownerPbvUid ?? (await claimOwner(kv, uid));
  if (!safeEqual(owner, uid)) {
    await pbv.revokeToken(token.accessToken);
    return page("Not allowed", "This server belongs to a different PB Vision account.", 403);
  }

  await pbv.saveToken({ ...token, uid });

  const ourCode = randomToken(32);
  const { pbvVerifier: _drop, ...grant } = pending;
  await kv.set(`code:${sha256(ourCode)}`, JSON.stringify(grant), { ttlSeconds: CODE_TTL });
  return back({ code: ourCode });
}

async function claimOwner(kv: KV, uid: string): Promise<string> {
  await kv.set("owner:pbv_uid", uid, { nx: true });
  return (await kv.get("owner:pbv_uid")) ?? uid;
}

// ---------- /token ----------

function clientCredentials(req: Request, form: URLSearchParams): { id: string | null; secret: string | null } {
  const auth = req.headers.get("authorization");
  if (auth?.toLowerCase().startsWith("basic ")) {
    const decoded = Buffer.from(auth.slice(6).trim(), "base64").toString("utf8");
    const i = decoded.indexOf(":");
    if (i > 0) {
      try {
        return { id: decodeURIComponent(decoded.slice(0, i)), secret: decodeURIComponent(decoded.slice(i + 1)) };
      } catch {
        return { id: null, secret: null }; // malformed encoding: treat as no client
      }
    }
  }
  return { id: form.get("client_id"), secret: form.get("client_secret") };
}

/** The client, if it exists and (for confidential clients) proved its secret. */
async function authenticateClient(req: Request, form: URLSearchParams, kv: KV): Promise<ClientRecord | null> {
  const creds = clientCredentials(req, form);
  const client = await getClient(kv, creds.id);
  if (!client) return null;
  if (client.secret_hash && (!creds.secret || !safeEqual(sha256(creds.secret), client.secret_hash))) return null;
  return client;
}

async function issueTokens(kv: KV, grant: Grant): Promise<Response> {
  const access = randomToken(32);
  const refresh = randomToken(32);
  await kv.set(`at:${sha256(access)}`, JSON.stringify(grant), { ttlSeconds: ACCESS_TTL });
  await kv.set(`rt:${sha256(refresh)}`, JSON.stringify(grant), { ttlSeconds: REFRESH_TTL });
  return json({
    access_token: access,
    token_type: "Bearer",
    expires_in: ACCESS_TTL,
    refresh_token: refresh,
    scope: MCP_SCOPE,
  });
}

export async function token(req: Request, { config, kv }: OAuthDeps): Promise<Response> {
  const form = new URLSearchParams(await req.text());
  const client = await authenticateClient(req, form, kv);
  if (!client) return oauthError("invalid_client", "Unknown client or bad client credentials.", 401);
  // Used clients stay registered; unused ones expire.
  await kv.set(`client:${client.client_id}`, JSON.stringify(client), { ttlSeconds: CLIENT_TTL });

  const grantType = form.get("grant_type");
  if (grantType === "authorization_code") {
    const code = form.get("code");
    const raw = code ? await kv.take(`code:${sha256(code)}`) : null;
    if (!raw) return oauthError("invalid_grant", "Code is invalid or expired.");
    const pending = JSON.parse(raw) as PendingAuth;
    if (pending.clientId !== client.client_id) return oauthError("invalid_grant", "Code was issued to another client.");
    if (form.get("redirect_uri") && form.get("redirect_uri") !== pending.redirectUri) {
      return oauthError("invalid_grant", "redirect_uri mismatch.");
    }
    const verifier = form.get("code_verifier");
    if (!verifier || !verifyPkce(verifier, pending.codeChallenge)) {
      return oauthError("invalid_grant", "PKCE verification failed.");
    }
    return issueTokens(kv, { clientId: client.client_id, resource: pending.resource, epoch: config.sessionEpoch });
  }

  if (grantType === "refresh_token") {
    const rt = form.get("refresh_token");
    const raw = rt ? await kv.take(`rt:${sha256(rt)}`) : null; // rotate: old one dies
    if (!raw) return oauthError("invalid_grant", "Refresh token is invalid or expired.");
    const grant = JSON.parse(raw) as Grant;
    if (grant.clientId !== client.client_id) return oauthError("invalid_grant", "Token was issued to another client.");
    if (!grantLive(grant, config)) return oauthError("invalid_grant", "This sign-in was revoked. Reconnect.");
    return issueTokens(kv, grant);
  }

  return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
}

// ---------- /revoke (RFC 7009) ----------

export async function revoke(req: Request, { kv }: OAuthDeps): Promise<Response> {
  const form = new URLSearchParams(await req.text());
  const client = await authenticateClient(req, form, kv);
  if (!client) return oauthError("invalid_client", "Unknown client or bad client credentials.", 401);
  const value = form.get("token");
  if (!value) return oauthError("invalid_request", "token is required.");
  const hash = sha256(value);
  // Try both kinds regardless of token_type_hint; only the client's own token is removed.
  for (const prefix of ["rt", "at"]) {
    const raw = await kv.get(`${prefix}:${hash}`);
    if (raw && (JSON.parse(raw) as Grant).clientId === client.client_id) await kv.del(`${prefix}:${hash}`);
  }
  // RFC 7009: answer 200 whether or not the token existed.
  return json({});
}

// ---------- Bearer check for /mcp ----------

export async function verifyBearer(req: Request, kv: KV, config: Config): Promise<Grant | null> {
  const auth = req.headers.get("authorization");
  if (!auth?.toLowerCase().startsWith("bearer ")) return null;
  const raw = await kv.get(`at:${sha256(auth.slice(7).trim())}`);
  if (!raw) return null;
  const grant = JSON.parse(raw) as Grant;
  return grantLive(grant, config) ? grant : null;
}

export function unauthorized(config: Config): Response {
  return json({ error: "invalid_token", error_description: "Sign in through your MCP client." }, 401, {
    "WWW-Authenticate": `Bearer resource_metadata="${config.baseUrl}/.well-known/oauth-protected-resource/mcp"`,
  });
}
