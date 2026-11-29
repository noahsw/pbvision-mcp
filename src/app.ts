import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ConfigError, loadConfig, type Config } from "./config.js";
import { buildMcpServer } from "./mcp.js";
import {
  authorizationServerMetadata,
  authorize,
  protectedResourceMetadata,
  register,
  revoke,
  token,
  unauthorized,
  verifyBearer,
  pbvCallback,
  type OAuthDeps,
} from "./oauth.js";
import { rateLimit } from "./ratelimit.js";
import { keyPrefixFromEnv, PrefixedKV, RedisKV, type KV } from "./store.js";
import { PbvClient } from "./pbvision.js";

export interface AppDeps {
  config: Config;
  kv: KV;
  fetch?: typeof fetch;
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
};

function withCors(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Every legitimate request body here is tiny; refuse anything big. */
export const MAX_BODY_BYTES = 256 * 1024;

const tooLarge = () => json({ error: "request_too_large", error_description: "Request body is too large." }, 413);

/** Headers added to every response. */
function withBaseHeaders(res: Response): Response {
  const headers = new Headers(res.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  if (!headers.has("Cache-Control")) headers.set("Cache-Control", "no-store");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/** Vercel rewrites every path to /api/index?__path=/original, so recover it. */
export function routePath(url: URL): string {
  const p = url.searchParams.get("__path");
  if (p !== null) return ("/" + p.replace(/^\/+/, "")).replace(/\/+$/, "") || "/";
  return url.pathname.replace(/\/+$/, "") || "/";
}

/** The request as the client sent it (original path, no __path param). */
async function originalRequest(req: Request, url: URL, path: string): Promise<Request | null> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return null;
  const u = new URL(url);
  u.pathname = path;
  u.searchParams.delete("__path");
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const body = hasBody ? await req.arrayBuffer() : undefined;
  if (body && body.byteLength > MAX_BODY_BYTES) return null;
  return new Request(u, { method: req.method, headers: req.headers, body });
}

export async function handle(req: Request, deps: AppDeps): Promise<Response> {
  return withBaseHeaders(await route(req, deps));
}

async function route(req: Request, deps: AppDeps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const url = new URL(req.url);
  const path = routePath(url);
  const request = await originalRequest(req, url, path);
  if (!request) return withCors(tooLarge());
  const pbv = new PbvClient({ config: deps.config, kv: deps.kv, fetch: deps.fetch });
  const oauth: OAuthDeps = { config: deps.config, kv: deps.kv, pbv };

  const route = `${req.method} ${path}`;
  switch (route) {
    case "GET /":
      return new Response("Personal PB Vision MCP server (read-only). Connect at /mcp.\n", {
        headers: { "Content-Type": "text/plain" },
      });
    case "GET /.well-known/oauth-protected-resource":
    case "GET /.well-known/oauth-protected-resource/mcp":
      return withCors(json(protectedResourceMetadata(deps.config)));
    case "GET /.well-known/oauth-authorization-server":
    case "GET /.well-known/oauth-authorization-server/mcp":
    case "GET /.well-known/openid-configuration":
      return withCors(json(authorizationServerMetadata(deps.config)));
    case "POST /register":
      return withCors((await rateLimit(deps.kv, request, "register")) ?? (await register(request, oauth)));
    case "GET /authorize":
      return (await rateLimit(deps.kv, request, "authorize")) ?? authorize(request, oauth);
    case "GET /pbvision/callback":
      return (await rateLimit(deps.kv, request, "callback")) ?? pbvCallback(request, oauth);
    case "POST /token":
      return withCors((await rateLimit(deps.kv, request, "token")) ?? (await token(request, oauth)));
    case "POST /revoke":
      return withCors((await rateLimit(deps.kv, request, "revoke")) ?? (await revoke(request, oauth)));
  }

  if (path === "/mcp") {
    const grant = await verifyBearer(request, deps.kv, deps.config);
    if (!grant) return withCors(unauthorized(deps.config));
    if (req.method === "GET" || req.method === "DELETE") {
      // Stateless server: no standalone SSE stream and no sessions to end.
      return withCors(new Response(null, { status: 405, headers: { Allow: "POST" } }));
    }
    if (req.method !== "POST") return withCors(new Response(null, { status: 405 }));
    const server = buildMcpServer(pbv, deps.kv);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return withCors(await transport.handleRequest(request));
    } finally {
      // JSON responses are fully built by now.
      void server.close();
    }
  }

  return new Response("Not found\n", { status: 404 });
}

/** Entry point used by the Vercel function. */
export async function handleFromEnv(req: Request): Promise<Response> {
  try {
    const config = loadConfig(process.env, req.url);
    const kv = new PrefixedKV(RedisKV.fromEnv(process.env), keyPrefixFromEnv(process.env));
    return await handle(req, { config, kv });
  } catch (err) {
    if (err instanceof ConfigError) return json({ error: "server_misconfigured", error_description: err.message }, 500);
    console.error(err);
    return json({ error: "server_error" }, 500);
  }
}
