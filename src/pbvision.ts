import { decrypt, encrypt, pkceChallenge } from "./crypto.js";
import type { Config } from "./config.js";
import type { KV } from "./store.js";

// PB Vision Connected Apps API (https://help.pb.vision/en/articles/5852988).
// Every scope is read-only, and this client only calls read endpoints.

export const PBV_AUTH_URL = "https://pb.vision/oauth/authorize";
export const PBV_API_BASE = "https://api-2o2klzx4pa-uc.a.run.app";

export const PBV_SCOPES = ["profile:read", "library:read", "trends:read"];

const TOKEN_KEY = "pbv:token";

export interface PbvToken {
  accessToken: string;
  scope?: string;
  uid?: string;
}

export interface PbvFolder {
  fid: number | string;
  name?: string;
  epoch?: number;
  [k: string]: unknown;
}

export interface PbvSession {
  name?: string;
  epoch?: number;
  secs?: number;
  fid?: number | string;
  hidden?: boolean;
  [k: string]: unknown;
}

export interface PbvVideo {
  vid: string;
  name?: string;
  epoch?: number;
  secs?: number;
  fid?: number | string;
  hidden?: boolean;
  starred?: boolean;
  new?: boolean;
  /** Multi-game videos only. An entry is null when the user can't see that session. */
  sessions?: Array<PbvSession | null>;
  processingWorkflowIds?: unknown;
  [k: string]: unknown;
}

export interface PbvLibrary {
  folders?: PbvFolder[];
  videos?: PbvVideo[];
}

export class PbvError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    /** True when the user has to reconnect the connector in Claude. */
    readonly needsReconnect = false,
  ) {
    super(message);
  }
}

type Fetch = typeof fetch;

export interface PbvDeps {
  config: Config;
  kv: KV;
  fetch?: Fetch;
}

export class PbvClient {
  private readonly fetch: Fetch;

  constructor(private readonly deps: PbvDeps) {
    this.fetch = deps.fetch ?? fetch;
  }

  // ---------- OAuth with PB Vision (confidential client, PKCE S256) ----------

  redirectUri(): string {
    return `${this.deps.config.baseUrl}/pbvision/callback`;
  }

  authorizeUrl(state: string, codeVerifier: string): string {
    const u = new URL(PBV_AUTH_URL);
    u.searchParams.set("client_id", this.deps.config.pbvClientId);
    u.searchParams.set("redirect_uri", this.redirectUri());
    u.searchParams.set("response_type", "code");
    u.searchParams.set("scope", PBV_SCOPES.join(" "));
    u.searchParams.set("state", state);
    u.searchParams.set("code_challenge", pkceChallenge(codeVerifier));
    u.searchParams.set("code_challenge_method", "S256");
    // URLSearchParams encodes spaces as "+"; PB Vision documents %20.
    return u.toString().replace(/\+/g, "%20");
  }

  /** Codes are single-use and live 60 seconds, so this runs straight from the callback. */
  async exchangeCode(code: string, codeVerifier: string): Promise<PbvToken> {
    const res = await this.fetch(`${PBV_API_BASE}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        code_verifier: codeVerifier,
        client_id: this.deps.config.pbvClientId,
        client_secret: this.deps.config.pbvClientSecret,
        redirect_uri: this.redirectUri(),
      }),
    });
    if (!res.ok) throw new PbvError(`PB Vision token request failed (${res.status}): ${await errorDetail(res)}`, res.status);
    const json = (await res.json()) as { access_token?: string; scope?: string };
    if (!json.access_token) throw new PbvError("PB Vision returned no access token.");
    return { accessToken: json.access_token, scope: json.scope };
  }

  /** Best-effort revoke of a token at PB Vision (it answers 200 either way). */
  async revokeToken(token: string): Promise<void> {
    await this.fetch(`${PBV_API_BASE}/oauth/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token,
        client_id: this.deps.config.pbvClientId,
        client_secret: this.deps.config.pbvClientSecret,
      }),
    }).catch(() => undefined);
  }

  // ---------- Token storage (encrypted). PB Vision tokens don't expire and there are no refresh tokens. ----------

  async loadToken(): Promise<PbvToken | null> {
    const raw = await this.deps.kv.get(TOKEN_KEY);
    if (!raw) return null;
    return JSON.parse(decrypt(raw, this.deps.config.encryptionKey)) as PbvToken;
  }

  async saveToken(token: PbvToken): Promise<void> {
    await this.deps.kv.set(TOKEN_KEY, encrypt(JSON.stringify(token), this.deps.config.encryptionKey));
  }

  // ---------- Read-only API calls ----------

  async postWithToken<T>(path: string, body: unknown, accessToken: string): Promise<T> {
    const res = await this.fetch(PBV_API_BASE + path, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body ?? {}),
    });
    if (res.status === 401 || res.status === 403) {
      throw new PbvError(
        "PB Vision refused the request: the connection was revoked or is missing a scope. Reconnect this connector in Claude.",
        res.status,
        true,
      );
    }
    if (res.status === 429) throw new PbvError("PB Vision rate limit reached. Try again in a minute.", 429);
    if (!res.ok) throw new PbvError(`PB Vision API ${path} failed (${res.status}): ${await errorDetail(res)}`, res.status);
    return (await res.json()) as T;
  }

  async post<T>(path: string, body: unknown = {}): Promise<T> {
    const token = await this.loadToken();
    if (!token) throw new PbvError("PB Vision isn't connected yet. Reconnect this connector in Claude.", undefined, true);
    return this.postWithToken<T>(path, body, token.accessToken);
  }

  profile(accessToken?: string): Promise<{ uid: string; name?: string }> {
    return accessToken ? this.postWithToken("/user/profile/get", {}, accessToken) : this.post("/user/profile/get");
  }

  library(): Promise<PbvLibrary> {
    return this.post<PbvLibrary>("/library/get");
  }

  async trends(): Promise<unknown> {
    const token = await this.loadToken();
    const uid = token?.uid ?? (await this.profile()).uid;
    return this.post("/trend/get", { forUID: uid });
  }
}

/** PB Vision wraps OAuth errors as { code, message, data: { error, error_description } }. */
async function errorDetail(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const j = JSON.parse(text) as { message?: string; data?: { error?: string; error_description?: string } };
    if (j.data?.error) return `${j.data.error}${j.data.error_description ? `: ${j.data.error_description}` : ""}`;
    if (j.message) return j.message.slice(0, 200);
  } catch {
    // not JSON
  }
  return text.slice(0, 200);
}
