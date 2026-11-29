import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { handle, routePath } from "../src/app.js";
import { loadConfig, type Config } from "../src/config.js";
import { decrypt, encrypt, verifyPkce } from "../src/crypto.js";
import { filterGames, flattenLibrary } from "../src/mcp.js";
import { redirectAllowed } from "../src/oauth.js";
import { LIMITS } from "../src/ratelimit.js";
import { keyPrefixFromEnv, MemoryKV, PrefixedKV } from "../src/store.js";
import { PBV_API_BASE } from "../src/pbvision.js";
import { fakePbv, fixtures, type FakePbv } from "./fakePbv.js";

const BASE = "https://pbvision.example.vercel.app";
const CLAUDE_CB = "https://claude.ai/api/mcp/auth_callback";
const env = {
  PBV_CLIENT_ID: "test-client",
  PBV_CLIENT_SECRET: "test-secret",
  TOKEN_ENCRYPTION_KEY: "k".repeat(44),
  PUBLIC_URL: BASE,
};

const verifier = "v".repeat(50);
const challenge = createHash("sha256").update(verifier).digest("base64url");

let config: Config;
let kv: MemoryKV;
let pbv: FakePbv;

const call = (path: string, init: RequestInit = {}) =>
  handle(new Request(BASE + path, init), { config, kv, fetch: pbv.fetch });

/** Play PB Vision's part: approve the redirect from /authorize and hit our callback. */
async function approveAtPbv(auth: Response, code = "pbv-code") {
  const u = new URL(auth.headers.get("location")!);
  pbv.challenge = u.searchParams.get("code_challenge")!;
  return call(`/pbvision/callback?code=${code}&state=${u.searchParams.get("state")}`);
}

async function registerClient(redirect = CLAUDE_CB) {
  const res = await call("/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: [redirect], client_name: "Claude", token_endpoint_auth_method: "none" }),
  });
  return { res, body: (await res.json()) as Record<string, any> };
}

async function signIn(): Promise<{ clientId: string; access: string; refresh: string }> {
  const { body } = await registerClient();
  const clientId = body.client_id as string;
  const auth = await call(
    `/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(CLAUDE_CB)}` +
      `&code_challenge=${challenge}&code_challenge_method=S256&state=claude-state&resource=${encodeURIComponent(BASE + "/mcp")}`,
  );
  expect(auth.status).toBe(302);
  const cb = await approveAtPbv(auth);
  expect(cb.status).toBe(302);
  const back = new URL(cb.headers.get("location")!);
  expect(back.searchParams.get("state")).toBe("claude-state");
  const tok = await call("/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: back.searchParams.get("code")!,
      redirect_uri: CLAUDE_CB,
      client_id: clientId,
      code_verifier: verifier,
    }),
  });
  expect(tok.status).toBe(200);
  const t = (await tok.json()) as Record<string, string>;
  return { clientId, access: t.access_token, refresh: t.refresh_token };
}

async function rpc(access: string, method: string, params: unknown = {}, id = 1) {
  const res = await call("/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${access}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "Mcp-Protocol-Version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

beforeEach(() => {
  config = loadConfig(env);
  kv = new MemoryKV();
  pbv = fakePbv("user_abc");
});

describe("discovery", () => {
  it("serves protected-resource and authorization-server metadata", async () => {
    const pr = (await (await call("/.well-known/oauth-protected-resource/mcp")).json()) as any;
    expect(pr.resource).toBe(`${BASE}/mcp`);
    expect(pr.authorization_servers).toEqual([BASE]);
    const as = (await (await call("/.well-known/oauth-authorization-server")).json()) as any;
    expect(as.authorization_endpoint).toBe(`${BASE}/authorize`);
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
  });

  it("asks for sign-in on /mcp without a token", async () => {
    const res = await call("/mcp", { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(`${BASE}/.well-known/oauth-protected-resource/mcp`);
  });

  it("recovers the original path from Vercel's rewrite", () => {
    expect(routePath(new URL(`${BASE}/api/index?__path=/.well-known/oauth-protected-resource/mcp`))).toBe(
      "/.well-known/oauth-protected-resource/mcp",
    );
    expect(routePath(new URL(`${BASE}/api/index?__path=/`))).toBe("/");
    expect(routePath(new URL(`${BASE}/token`))).toBe("/token");
  });

  it("works through the rewritten URL", async () => {
    const res = await call("/api/index?__path=/.well-known/oauth-authorization-server");
    expect(res.status).toBe(200);
  });
});

describe("client registration", () => {
  it("accepts Claude's callback", async () => {
    const { res, body } = await registerClient();
    expect(res.status).toBe(201);
    expect(body.client_id).toMatch(/^c_/);
    expect(body.client_secret).toBeUndefined();
  });

  it("refuses other redirect hosts", async () => {
    const { res } = await registerClient("https://evil.example.com/cb");
    expect(res.status).toBe(400);
    const { res: http } = await registerClient("http://claude.ai/cb");
    expect(http.status).toBe(400);
  });

  it("accepts only Claude's exact callback, not other paths on claude.ai", () => {
    expect(redirectAllowed("https://claude.ai/api/mcp/auth_callback", config)).toBe(true);
    expect(redirectAllowed("https://claude.com/api/mcp/auth_callback", config)).toBe(true);
    expect(redirectAllowed("https://claude.ai/some/other/page", config)).toBe(false);
    expect(redirectAllowed("https://claude.ai/api/mcp/auth_callback?next=x", config)).toBe(false);
    expect(redirectAllowed("https://claude.ai:8443/api/mcp/auth_callback", config)).toBe(false);
    expect(redirectAllowed("http://localhost:3118/callback", config)).toBe(false);
  });

  it("accepts the Gemini app's per-connector callbacks and nothing looser", () => {
    const id = "user_bound_custom-mcp-1c0d36c88983d5e09b17fcee";
    for (const host of ["oauth-redirect", "oauth-redirect-sandbox", "oauth-redirect-test"]) {
      for (const p of ["r", "a"]) {
        expect(redirectAllowed(`https://${host}.googleusercontent.com/${p}/${id}`, config)).toBe(true);
      }
    }
    expect(redirectAllowed("https://oauth-redirect.googleusercontent.com/r/", config)).toBe(false);
    expect(redirectAllowed(`https://oauth-redirect.googleusercontent.com/r/${id}/extra`, config)).toBe(false);
    expect(redirectAllowed(`https://oauth-redirect.googleusercontent.com/x/${id}`, config)).toBe(false);
    expect(redirectAllowed(`https://oauth-redirect.googleusercontent.com/r/${id}?next=x`, config)).toBe(false);
    expect(redirectAllowed("https://oauth-redirect.googleusercontent.com/r/a%2Fb", config)).toBe(false);
    expect(redirectAllowed(`http://oauth-redirect.googleusercontent.com/r/${id}`, config)).toBe(false);
    expect(redirectAllowed(`https://evil.googleusercontent.com/r/${id}`, config)).toBe(false);
    expect(redirectAllowed(`https://google.com/r/${id}`, config)).toBe(false);
  });

  it("registers Gemini with all six of its callbacks at once and signs in", async () => {
    const id = "user_bound_custom-mcp-abc123";
    const uris = ["oauth-redirect", "oauth-redirect-sandbox", "oauth-redirect-test"].flatMap((h) => [
      `https://${h}.googleusercontent.com/r/${id}`,
      `https://${h}.googleusercontent.com/a/${id}`,
    ]);
    const reg = await call("/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: uris, client_name: "Gemini", token_endpoint_auth_method: "client_secret_post" }),
    });
    expect(reg.status).toBe(201);
    const body = (await reg.json()) as Record<string, any>;
    const auth = await call(
      `/authorize?response_type=code&client_id=${body.client_id}&redirect_uri=${encodeURIComponent(uris[0]!)}` +
        `&code_challenge=${challenge}&code_challenge_method=S256&state=g-state`,
    );
    expect(auth.status).toBe(302);
    const cb = await approveAtPbv(auth);
    expect(cb.status).toBe(302);
    const back = new URL(cb.headers.get("location")!);
    expect(back.origin + back.pathname).toBe(uris[0]);
    const tok = await call("/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: back.searchParams.get("code")!,
        code_verifier: verifier,
        client_id: body.client_id,
        client_secret: body.client_secret,
        redirect_uri: uris[0]!,
      }),
    });
    expect(tok.status).toBe(200);
  });

  it("allows a listed loopback callback on any port", () => {
    const c = loadConfig({ ...env, ALLOWED_REDIRECT_URIS: "http://localhost/callback" });
    expect(redirectAllowed("http://localhost:3118/callback", c)).toBe(true);
    expect(redirectAllowed("http://localhost:3118/other", c)).toBe(false);
    expect(redirectAllowed("https://claude.ai/api/mcp/auth_callback", c)).toBe(false);
  });
});

describe("abuse limits", () => {
  it("rate-limits registration per caller", async () => {
    const max = LIMITS.register!.perIp.max;
    for (let i = 0; i < max; i++) expect((await registerClient()).res.status).toBe(201);
    const { res } = await registerClient();
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("refuses oversized bodies", async () => {
    const res = await call("/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: [CLAUDE_CB], client_name: "x".repeat(300_000) }),
    });
    expect(res.status).toBe(413);
  });

  it("sends hardening headers, and locks down the HTML pages", async () => {
    const res = await call("/authorize?client_id=nope&redirect_uri=x");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
  });

  it("treats malformed Basic credentials as an unknown client", async () => {
    const res = await call("/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: "Basic " + btoa("%zz:%zz") },
      body: "grant_type=refresh_token&refresh_token=x",
    });
    expect(res.status).toBe(401);
  });
});

describe("revoking access", () => {
  it("revokes a refresh token", async () => {
    const { clientId, refresh } = await signIn();
    const rev = await call("/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: refresh, client_id: clientId }),
    });
    expect(rev.status).toBe(200);
    const again = await call("/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: clientId }),
    });
    expect(again.status).toBe(400);
  });

  it("revokes an access token", async () => {
    const { clientId, access } = await signIn();
    await call("/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: access, client_id: clientId }),
    });
    expect((await rpc(access, "tools/list")).status).toBe(401);
  });

  it("won't let one client revoke another's token", async () => {
    const { refresh } = await signIn();
    const { body: other } = await registerClient();
    await call("/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: refresh, client_id: other.client_id }),
    });
    expect(kv.keys().some((k) => k.startsWith("rt:"))).toBe(true);
  });

  it("signs everyone out when SESSION_EPOCH changes", async () => {
    const { clientId, access, refresh } = await signIn();
    config = loadConfig({ ...env, SESSION_EPOCH: "2" });
    expect((await rpc(access, "tools/list")).status).toBe(401);
    const res = await call("/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: clientId }),
    });
    expect(res.status).toBe(400);
  });

  it("advertises the revocation endpoint", async () => {
    const meta = (await (await call("/.well-known/oauth-authorization-server")).json()) as Record<string, string>;
    expect(meta.revocation_endpoint).toBe(`${BASE}/revoke`);
  });
});

describe("sign-in through PB Vision", () => {
  it("sends PB Vision PKCE, a random state and only read scopes", async () => {
    const { body } = await registerClient();
    const res = await call(
      `/authorize?response_type=code&client_id=${body.client_id}&redirect_uri=${encodeURIComponent(CLAUDE_CB)}` +
        `&code_challenge=${challenge}&code_challenge_method=S256&state=x`,
    );
    const loc = res.headers.get("location")!;
    const u = new URL(loc);
    expect(u.origin + u.pathname).toBe("https://pb.vision/oauth/authorize");
    expect(u.searchParams.get("client_id")).toBe("test-client");
    expect(u.searchParams.get("redirect_uri")).toBe(`${BASE}/pbvision/callback`);
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    // Our own challenge for PB Vision, not the one Claude sent us.
    expect(u.searchParams.get("code_challenge")).not.toBe(challenge);
    expect(u.searchParams.get("state")!.length).toBeGreaterThanOrEqual(32);
    expect(loc).toContain("scope=profile%3Aread%20library%3Aread%20trends%3Aread");
    expect(u.searchParams.get("scope")!.split(" ").every((s) => s.endsWith(":read"))).toBe(true);
  });

  it("requires PKCE", async () => {
    const { body } = await registerClient();
    const res = await call(
      `/authorize?response_type=code&client_id=${body.client_id}&redirect_uri=${encodeURIComponent(CLAUDE_CB)}&state=x`,
    );
    expect(new URL(res.headers.get("location")!).searchParams.get("error")).toBe("invalid_request");
  });

  it("won't redirect to an unregistered URI", async () => {
    const { body } = await registerClient();
    const res = await call(
      `/authorize?response_type=code&client_id=${body.client_id}&redirect_uri=${encodeURIComponent("https://claude.ai/other")}` +
        `&code_challenge=${challenge}&code_challenge_method=S256`,
    );
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });

  it("completes the flow and stores the PB Vision token encrypted", async () => {
    const { access } = await signIn();
    expect(access).toBeTruthy();
    const stored = await kv.get("pbv:token");
    expect(stored).toMatch(/^v1\./);
    expect(stored).not.toContain("pbv_pat_");
    expect(await kv.get("owner:pbv_uid")).toBe("user_abc");
  });

  it("passes the user back to Claude when they deny access", async () => {
    const { body } = await registerClient();
    const auth = await call(
      `/authorize?response_type=code&client_id=${body.client_id}&redirect_uri=${encodeURIComponent(CLAUDE_CB)}` +
        `&code_challenge=${challenge}&code_challenge_method=S256&state=s1`,
    );
    const state = new URL(auth.headers.get("location")!).searchParams.get("state");
    const cb = await call(`/pbvision/callback?error=access_denied&state=${state}`);
    const back = new URL(cb.headers.get("location")!);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("s1");
  });

  it("refuses a reused sign-in state", async () => {
    const { body } = await registerClient();
    const auth = await call(
      `/authorize?response_type=code&client_id=${body.client_id}&redirect_uri=${encodeURIComponent(CLAUDE_CB)}` +
        `&code_challenge=${challenge}&code_challenge_method=S256`,
    );
    expect((await approveAtPbv(auth)).status).toBe(302);
    expect((await approveAtPbv(auth)).status).toBe(400);
  });

  it("shows an error page when PB Vision rejects the code", async () => {
    const { body } = await registerClient();
    const auth = await call(
      `/authorize?response_type=code&client_id=${body.client_id}&redirect_uri=${encodeURIComponent(CLAUDE_CB)}` +
        `&code_challenge=${challenge}&code_challenge_method=S256`,
    );
    expect((await approveAtPbv(auth, "wrong-code")).status).toBe(502);
    expect(await kv.get("pbv:token")).toBeNull();
  });

  it("rejects a bad PKCE verifier", async () => {
    const { body } = await registerClient();
    const auth = await call(
      `/authorize?response_type=code&client_id=${body.client_id}&redirect_uri=${encodeURIComponent(CLAUDE_CB)}` +
        `&code_challenge=${challenge}&code_challenge_method=S256`,
    );
    const cb = await approveAtPbv(auth);
    const code = new URL(cb.headers.get("location")!).searchParams.get("code")!;
    const tok = await call("/token", {
      method: "POST",
      body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: body.client_id, code_verifier: "w".repeat(50) }),
    });
    expect(tok.status).toBe(400);
  });

  it("locks the server to the first PB Vision account, and revokes the stranger's token", async () => {
    await signIn();
    pbv.uid = "someone_else";
    const { body } = await registerClient();
    const auth = await call(
      `/authorize?response_type=code&client_id=${body.client_id}&redirect_uri=${encodeURIComponent(CLAUDE_CB)}` +
        `&code_challenge=${challenge}&code_challenge_method=S256`,
    );
    expect((await approveAtPbv(auth)).status).toBe(403);
    expect(pbv.revoked).toHaveLength(1);
    expect(pbv.revoked[0]).toContain("someone_else");
  });

  it("honours OWNER_PBV_UID", async () => {
    config = loadConfig({ ...env, OWNER_PBV_UID: "the_real_owner" });
    const { body } = await registerClient();
    const auth = await call(
      `/authorize?response_type=code&client_id=${body.client_id}&redirect_uri=${encodeURIComponent(CLAUDE_CB)}` +
        `&code_challenge=${challenge}&code_challenge_method=S256`,
    );
    expect((await approveAtPbv(auth)).status).toBe(403);
    expect(await kv.get("pbv:token")).toBeNull();
  });

  it("rotates our refresh tokens", async () => {
    const { clientId, refresh } = await signIn();
    const r1 = await call("/token", {
      method: "POST",
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: clientId }),
    });
    expect(r1.status).toBe(200);
    const again = await call("/token", {
      method: "POST",
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: clientId }),
    });
    expect(again.status).toBe(400);
  });
});

async function tool(access: string, name: string, args: Record<string, unknown> = {}) {
  const { body } = await rpc(access, "tools/call", { name, arguments: args });
  const text = body.result.content[0].text as string;
  return { isError: Boolean(body.result.isError), text, data: body.result.isError ? null : JSON.parse(text) };
}

describe("MCP tools", () => {
  it("lists the tools, with PB Vision reads marked read-only", async () => {
    const { access } = await signIn();
    await rpc(access, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    const { status, body } = await rpc(access, "tools/list", {}, 2);
    expect(status).toBe(200);
    const tools = body.result.tools as Array<{ name: string; annotations: any }>;
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["get_coach_notes", "get_profile", "get_trends", "list_folders", "list_games", "mark_games_reviewed", "save_coach_notes"].sort(),
    );
    for (const t of tools) {
      expect(t.annotations.destructiveHint).toBe(false);
      if (["list_games", "list_folders", "get_trends", "get_profile"].includes(t.name)) expect(t.annotations.readOnlyHint).toBe(true);
    }
  });

  it("lists games newest first, split by session, without hidden ones", async () => {
    const { access } = await signIn();
    const { data } = await tool(access, "list_games");
    const ids = data.games.map((g: any) => `${g.videoId}#${g.sessionNum}`);
    expect(ids).toEqual(["dddddddddddd#1", "aaaaaaaaaaaa#3", "aaaaaaaaaaaa#1", "bbbbbbbbbbbb#1"]);
    const g3 = data.games[1];
    expect(g3).toMatchObject({ title: "Tuesday league / Game 3", folder: "League Night", minutes: 10.2, reviewed: false });
    expect(g3.url).toBe("https://pb.vision/video/aaaaaaaaaaaa");
    expect(data.games[0].processing).toBe(true);
    expect(data.games[3].starred).toBe(true);
    // Only POSTs to PB Vision's read endpoints.
    const api = pbv.calls.filter((c) => !c.includes("/oauth/"));
    expect(api.every((c) => c.startsWith("POST "))).toBe(true);
  });

  it("filters games by folder and date, and can include hidden", async () => {
    const { access } = await signIn();
    expect((await tool(access, "list_games", { folder: "league" })).data.total_matching).toBe(2);
    const since = new Date(1_794_500_000 * 1000).toISOString();
    expect((await tool(access, "list_games", { since })).data.total_matching).toBe(3);
    expect((await tool(access, "list_games", { include_hidden: true })).data.total_matching).toBe(5);
    expect((await tool(access, "list_games", { limit: 1 })).data).toMatchObject({ total_matching: 4, returned: 1 });
  });

  it("tracks reviewed games", async () => {
    const { access } = await signIn();
    const marked = await tool(access, "mark_games_reviewed", {
      games: [{ videoId: "aaaaaaaaaaaa", sessionNum: 1 }, { videoId: "bbbbbbbbbbbb", sessionNum: 1 }],
    });
    expect(marked.data).toEqual({ marked: 2, total_reviewed: 2 });
    const { data } = await tool(access, "list_games", { unreviewed_only: true });
    expect(data.games.map((g: any) => `${g.videoId}#${g.sessionNum}`)).toEqual(["dddddddddddd#1", "aaaaaaaaaaaa#3"]);
  });

  it("saves and reads coach notes", async () => {
    const { access } = await signIn();
    expect((await tool(access, "get_coach_notes")).data.notes).toBe("");
    await tool(access, "save_coach_notes", { notes: "Focus: third-shot drops." });
    const { data } = await tool(access, "get_coach_notes");
    expect(data.notes).toBe("Focus: third-shot drops.");
    expect(data.updated_at).toBeTruthy();
  });

  it("returns trends for the signed-in UID", async () => {
    const { access } = await signIn();
    const { data } = await tool(access, "get_trends");
    expect(data).toEqual(fixtures.trends);
  });

  it("returns the profile", async () => {
    const { access } = await signIn();
    expect((await tool(access, "get_profile")).data).toEqual({ uid: "user_abc", name: "Test Player" });
  });

  it("tells the user to reconnect when PB Vision revokes access", async () => {
    const { access } = await signIn();
    pbv.validTokens.clear(); // disconnected in PB Vision settings
    const res = await tool(access, "list_games");
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/Reconnect/);
  });

  it("reports a bad date as a tool error", async () => {
    const { access } = await signIn();
    expect((await tool(access, "list_games", { since: "not-a-date" })).isError).toBe(true);
  });

  it("stores no PB Vision game data", async () => {
    const { access } = await signIn();
    await tool(access, "list_games");
    await tool(access, "get_trends");
    expect(kv.keys().filter((k) => !/^(client|at|rt|owner|pbv:token|rl:)/.test(k))).toEqual([]);
  });
});

describe("helpers", () => {
  it("encrypts and decrypts", () => {
    const c = encrypt("hello", "secret-key-of-enough-length-000000");
    expect(decrypt(c, "secret-key-of-enough-length-000000")).toBe("hello");
    expect(() => decrypt(c, "another-key-of-enough-length-00000")).toThrow();
  });

  it("checks PKCE", () => {
    expect(verifyPkce(verifier, challenge)).toBe(true);
    expect(verifyPkce("short", challenge)).toBe(false);
  });

  it("flattens a library defensively", () => {
    const games = flattenLibrary({ videos: [{ vid: "x1x1x1x1x1x1" }, { vid: "y2y2y2y2y2y2", sessions: [null, null] }] });
    expect(games).toHaveLength(1);
    expect(games[0]).toMatchObject({ videoId: "x1x1x1x1x1x1", sessionNum: 1, title: "x1x1x1x1x1x1", played_at: null, folder: null });
    expect(filterGames(games, { days: 30 }).total_matching).toBe(0); // undated games drop out of date filters
  });

  it("namespaces keys so a Redis database can be shared", async () => {
    const inner = new MemoryKV();
    const kv2 = new PrefixedKV(inner, keyPrefixFromEnv({}));
    await kv2.set("at:x", "1");
    expect(await kv2.get("at:x")).toBe("1");
    expect(await inner.get("at:x")).toBeNull(); // another app's "at:" keys are untouched
    expect(inner.keys()).toEqual(["pbvision-mcp:at:x"]);
    expect(await kv2.take("at:x")).toBe("1");
    expect(keyPrefixFromEnv({ REDIS_KEY_PREFIX: "" })).toBe("");
  });

  it("talks to the documented API base", () => {
    expect(PBV_API_BASE).toBe("https://api-2o2klzx4pa-uc.a.run.app");
  });

  it("keeps sign-ins from before SESSION_EPOCH existed", () => {
    expect(loadConfig(env).sessionEpoch).toBe("1");
  });

  it("requires its secrets", () => {
    expect(() => loadConfig({ PUBLIC_URL: BASE })).toThrow(/PBV_CLIENT_ID/);
    expect(loadConfig({ ...env, PUBLIC_URL: undefined, VERCEL_PROJECT_PRODUCTION_URL: "x.vercel.app" }).baseUrl).toBe(
      "https://x.vercel.app",
    );
  });
});
