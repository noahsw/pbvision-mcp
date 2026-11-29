import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { PbvError, type PbvClient, type PbvLibrary } from "./pbvision.js";
import type { KV } from "./store.js";

// Tools over the PB Vision Connected Apps API: find your games and read your
// trends. Shot-by-shot insights come from PB Vision's own MCP server
// (share.pb.vision/mcp), which takes the videoId + sessionNum returned here.
// The coach tools keep a small amount of the agent's own state (notes and
// which games it has reviewed) in this server's Redis; they never write to PB Vision.

const NOTES_KEY = "coach:notes";
const REVIEWED_KEY = "coach:reviewed";
const MAX_NOTES_CHARS = 20_000;
const MAX_REVIEWED = 5_000;
const MAX_TRENDS_CHARS = 150_000;

export interface Game {
  videoId: string;
  sessionNum: number;
  title: string;
  played_at: string | null;
  minutes: number | null;
  folder: string | null;
  starred: boolean;
  is_new: boolean;
  processing: boolean;
  hidden: boolean;
  reviewed: boolean;
  url: string;
}

const gameKey = (videoId: string, sessionNum: number) => `${videoId}#${sessionNum}`;
const isoFromEpoch = (e: unknown) => (typeof e === "number" && e > 0 ? new Date(e * 1000).toISOString() : null);
const mins = (s: unknown) => (typeof s === "number" ? Math.round((s / 60) * 10) / 10 : null);

/** One entry per game: multi-game videos are split into their sessions (sessionNum is 1-based). */
export function flattenLibrary(lib: PbvLibrary, reviewed: Set<string> = new Set()): Game[] {
  const folders = new Map((lib.folders ?? []).map((f) => [String(f.fid), f.name ?? null]));
  const folderName = (fid: unknown) => (fid === undefined || fid === null ? null : (folders.get(String(fid)) ?? null));
  const out: Game[] = [];
  for (const v of lib.videos ?? []) {
    if (!v?.vid) continue;
    const processing = Array.isArray(v.processingWorkflowIds) ? v.processingWorkflowIds.length > 0 : Boolean(v.processingWorkflowIds);
    const base = {
      videoId: v.vid,
      starred: Boolean(v.starred),
      is_new: Boolean(v.new),
      processing,
      url: `https://pb.vision/video/${v.vid}`,
    };
    const sessions = Array.isArray(v.sessions) && v.sessions.length > 0 ? v.sessions : null;
    if (!sessions) {
      out.push({
        ...base,
        sessionNum: 1,
        title: v.name ?? v.vid,
        played_at: isoFromEpoch(v.epoch),
        minutes: mins(v.secs),
        folder: folderName(v.fid),
        hidden: Boolean(v.hidden),
        reviewed: reviewed.has(gameKey(v.vid, 1)),
      });
      continue;
    }
    sessions.forEach((s, i) => {
      if (!s) return; // not entitled to this session
      const n = i + 1;
      out.push({
        ...base,
        sessionNum: n,
        title: [v.name, s.name].filter(Boolean).join(" / ") || `${v.vid} game ${n}`,
        played_at: isoFromEpoch(s.epoch ?? v.epoch),
        minutes: mins(s.secs),
        folder: folderName(s.fid ?? v.fid),
        hidden: Boolean(v.hidden || s.hidden),
        reviewed: reviewed.has(gameKey(v.vid, n)),
      });
    });
  }
  return out.sort((a, b) => (b.played_at ?? "").localeCompare(a.played_at ?? ""));
}

export function parseDate(s: string, label: string): number {
  const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00Z` : s);
  if (Number.isNaN(t)) throw new PbvError(`Couldn't read ${label} date "${s}". Use ISO 8601, like 2026-11-01.`);
  return t;
}

export interface GameFilter {
  days?: number;
  since?: string;
  until?: string;
  folder?: string;
  unreviewed_only?: boolean;
  include_hidden?: boolean;
  limit?: number;
}

export function filterGames(games: Game[], f: GameFilter, now = Date.now()) {
  const since = f.since ? parseDate(f.since, "since") : f.days ? now - f.days * 86_400_000 : undefined;
  const until = f.until ? parseDate(f.until, "until") : undefined;
  const folder = f.folder?.trim().toLowerCase();
  const matching = games.filter((g) => {
    if (!f.include_hidden && g.hidden) return false;
    if (f.unreviewed_only && g.reviewed) return false;
    if (folder && !(g.folder ?? "").toLowerCase().includes(folder)) return false;
    const t = g.played_at ? Date.parse(g.played_at) : undefined;
    if (since !== undefined && (t === undefined || t < since)) return false;
    if (until !== undefined && (t === undefined || t >= until)) return false;
    return true;
  });
  const limit = f.limit ?? 50;
  return { total_matching: matching.length, returned: Math.min(limit, matching.length), games: matching.slice(0, limit) };
}

async function loadReviewed(kv: KV): Promise<string[]> {
  const raw = await kv.get(REVIEWED_KEY);
  return raw ? (JSON.parse(raw) as string[]) : [];
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
const LOCAL_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data) }] };
}

function fail(err: unknown) {
  const message =
    err instanceof PbvError ? err.message : `Unexpected error: ${err instanceof Error ? err.message : String(err)}`;
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

async function guard<T>(fn: () => Promise<T>) {
  try {
    return ok(await fn());
  } catch (err) {
    return fail(err);
  }
}

export function buildMcpServer(pbv: PbvClient, kv: KV): McpServer {
  const server = new McpServer(
    { name: "personal-pbvision", version: "0.1.0" },
    {
      instructions:
        "Read-only access to one player's PB Vision library and trends. Use list_games to find games; each has a videoId " +
        "and sessionNum. For shot-by-shot analysis of a game, pass those to the PB Vision MCP tools (get_video_insights, " +
        "pbql_run) from share.pb.vision/mcp. For an ongoing coaching review: get_coach_notes, then list_games with " +
        "unreviewed_only, analyze each game, save_coach_notes with updated focus areas, then mark_games_reviewed.",
    },
  );

  server.registerTool(
    "list_games",
    {
      title: "List games",
      description:
        "Games in your PB Vision library, newest first. Multi-game videos are split into one entry per game. Each entry has " +
        "videoId and sessionNum (1-based) for PB Vision's get_video_insights / pbql_run, plus date, length, folder and whether " +
        "the coach has reviewed it. Hidden games are left out unless include_hidden is set.",
      inputSchema: {
        days: z.number().int().min(1).max(3650).optional().describe("Only games from the last N days. Ignored if since is set."),
        since: z.string().optional().describe("ISO 8601 date or date-time, inclusive. Example: 2026-11-01"),
        until: z.string().optional().describe("ISO 8601 date or date-time, exclusive."),
        folder: z.string().max(200).optional().describe("Only games in folders whose name contains this text (case-insensitive)."),
        unreviewed_only: z.boolean().optional().describe("Only games not yet marked with mark_games_reviewed."),
        include_hidden: z.boolean().optional().describe("Include games you hid in PB Vision (default false)."),
        limit: z.number().int().min(1).max(500).optional().describe("Max games (default 50)."),
      },
      annotations: { title: "List games", ...READ_ONLY },
    },
    async (args) =>
      guard(async () => {
        const [lib, reviewed] = await Promise.all([pbv.library(), loadReviewed(kv)]);
        return filterGames(flattenLibrary(lib, new Set(reviewed)), args);
      }),
  );

  server.registerTool(
    "list_folders",
    {
      title: "List folders",
      description: "Folders in your PB Vision library with how many games each holds.",
      inputSchema: {},
      annotations: { title: "List folders", ...READ_ONLY },
    },
    async () =>
      guard(async () => {
        const lib = await pbv.library();
        const games = flattenLibrary(lib).filter((g) => !g.hidden);
        return (lib.folders ?? []).map((f) => ({
          name: f.name ?? null,
          created_at: isoFromEpoch(f.epoch),
          games: games.filter((g) => g.folder !== null && g.folder === (f.name ?? null)).length,
        }));
      }),
  );

  server.registerTool(
    "get_trends",
    {
      title: "Trends",
      description:
        "Your per-game trend data from PB Vision: ratings and stats over time across all your games. Use it to see which " +
        "skills are improving or slipping before digging into individual games.",
      inputSchema: {},
      annotations: { title: "Trends", ...READ_ONLY },
    },
    async () =>
      guard(async () => {
        const text = JSON.stringify(await pbv.trends());
        return text.length > MAX_TRENDS_CHARS
          ? `${text.slice(0, MAX_TRENDS_CHARS)}\n[truncated: trend data was ${text.length} characters]`
          : text;
      }),
  );

  server.registerTool(
    "get_profile",
    {
      title: "Profile",
      description: "Your PB Vision UID and display name.",
      inputSchema: {},
      annotations: { title: "Profile", ...READ_ONLY },
    },
    async () => guard(() => pbv.profile()),
  );

  server.registerTool(
    "get_coach_notes",
    {
      title: "Get coach notes",
      description:
        "The coach's running notes from earlier reviews: focus areas, drills, what's improving. Read these before reviewing new games.",
      inputSchema: {},
      annotations: { title: "Get coach notes", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () =>
      guard(async () => {
        const raw = await kv.get(NOTES_KEY);
        return raw ? JSON.parse(raw) : { notes: "", updated_at: null, hint: "No notes yet. This is the first review." };
      }),
  );

  server.registerTool(
    "save_coach_notes",
    {
      title: "Save coach notes",
      description:
        `Replace the coach's running notes (max ${MAX_NOTES_CHARS} characters, markdown). Keep them as a living summary: current ` +
        "focus areas, evidence with dates and videoIds, drills, and what has improved. Stored on this server only.",
      inputSchema: { notes: z.string().max(MAX_NOTES_CHARS) },
      annotations: { title: "Save coach notes", ...LOCAL_WRITE },
    },
    async ({ notes }) =>
      guard(async () => {
        const record = { notes, updated_at: new Date().toISOString() };
        await kv.set(NOTES_KEY, JSON.stringify(record));
        return { saved: true, updated_at: record.updated_at, chars: notes.length };
      }),
  );

  server.registerTool(
    "mark_games_reviewed",
    {
      title: "Mark games reviewed",
      description: "Record that the coach has reviewed these games, so list_games with unreviewed_only skips them next time.",
      inputSchema: {
        games: z
          .array(z.object({ videoId: z.string().regex(/^[A-Za-z0-9]{6,32}$/), sessionNum: z.number().int().min(1).max(100) }))
          .min(1)
          .max(200),
      },
      annotations: { title: "Mark games reviewed", ...LOCAL_WRITE },
    },
    async ({ games }) =>
      guard(async () => {
        const set = new Set(await loadReviewed(kv));
        for (const g of games) {
          set.delete(gameKey(g.videoId, g.sessionNum));
          set.add(gameKey(g.videoId, g.sessionNum)); // newest last
        }
        const all = [...set].slice(-MAX_REVIEWED);
        await kv.set(REVIEWED_KEY, JSON.stringify(all));
        return { marked: games.length, total_reviewed: all.length };
      }),
  );

  return server;
}
