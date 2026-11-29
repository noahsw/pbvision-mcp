import { createHash } from "node:crypto";

// A fake of PB Vision's Connected Apps OAuth and API, enough for the tests.

export interface FakePbv {
  fetch: typeof fetch;
  calls: string[];
  uid: string;
  /** The code_challenge PB Vision saw on /oauth/authorize (tests copy it from the redirect). */
  challenge: string;
  validTokens: Set<string>;
  revoked: string[];
  library: Record<string, unknown>;
}

export const fixtures = {
  library: {
    folders: [
      { fid: 11, name: "League Night", epoch: 1_784_000_000 },
      { fid: 22, name: "Drills", epoch: 1_784_100_000 },
    ],
    videos: [
      { vid: "aaaaaaaaaaaa", name: "Tuesday league", epoch: 1_795_000_000, secs: 1500, fid: 11,
        sessions: [
          { name: "Game 1", epoch: 1_795_000_000, secs: 700 },
          null,
          { name: "Game 3", epoch: 1_795_001_500, secs: 610 },
        ] },
      { vid: "bbbbbbbbbbbb", name: "Rec play", epoch: 1_794_000_000, secs: 698, fid: 22, starred: true },
      { vid: "cccccccccccc", name: "Old hidden", epoch: 1_790_000_000, secs: 600, hidden: true },
      { vid: "dddddddddddd", name: "Uploading", epoch: 1_795_500_000, secs: 300, processingWorkflowIds: ["wf1"], new: true },
    ],
  },
  trends: { games: [{ vid: "bbbbbbbbbbbb", rating: { overall: 3.9 } }] },
};

export function fakePbv(uid = "user_abc"): FakePbv {
  const state: FakePbv = {
    calls: [],
    uid,
    challenge: "",
    validTokens: new Set(),
    revoked: [],
    library: fixtures.library,
    fetch: undefined as unknown as typeof fetch,
  };
  let n = 0;

  state.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
    state.calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, string>) : {};
    const err = (status: number, error: string) =>
      Response.json({ code: "BadRequestException", message: error, data: { error, error_description: error } }, { status });

    if (url.pathname === "/oauth/token") {
      if (body.client_id !== "test-client" || body.client_secret !== "test-secret") return err(401, "invalid_client");
      if (body.code !== "pbv-code") return err(400, "invalid_grant");
      const computed = createHash("sha256").update(body.code_verifier ?? "").digest("base64url");
      if (computed !== state.challenge) return err(400, "invalid_grant");
      n++;
      const token = `pbv_pat_${state.uid}_${String(n).padStart(32, "0")}`;
      state.validTokens.add(token);
      return Response.json({ access_token: token, token_type: "Bearer", scope: "profile:read library:read trends:read" });
    }
    if (url.pathname === "/oauth/revoke") {
      state.revoked.push(body.token!);
      state.validTokens.delete(body.token!);
      return Response.json({});
    }

    const auth = new Headers(init?.headers).get("authorization") ?? "";
    if (!state.validTokens.has(auth.replace(/^Bearer /, ""))) return new Response("forbidden", { status: 403 });
    switch (url.pathname) {
      case "/user/profile/get":
        return Response.json({ uid: state.uid, name: "Test Player" });
      case "/library/get":
        return Response.json(state.library);
      case "/trend/get":
        if (body.forUID !== state.uid) return new Response("forbidden", { status: 403 });
        return Response.json(fixtures.trends);
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return state;
}
