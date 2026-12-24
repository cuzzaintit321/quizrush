import { z } from "zod";
import { act, expire, GameRuleError, newGame, view, type Game } from "./engine";

const ROOM_CODE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/;
const MAX_BODY_BYTES = 4_096;
const RATE_LIMIT = 720;
const RATE_WINDOW_MS = 60_000;
const CREATE_LIMIT = 8;
const CREATE_WINDOW_MS = 10 * 60_000;
const MAX_RATE_KEYS = 10_000;

const requestSchema = z
  .object({
    action: z.enum(["create", "join", "state", "start", "answer", "next", "rematch"]),
    name: z.string().max(200).optional(),
    code: z.string().regex(ROOM_CODE).optional(),
    id: z.string().uuid().optional(),
    round: z.number().int().min(0).max(14).optional(),
    choice: z.number().int().min(0).max(3).optional(),
  })
  .strict();

const playerSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string().min(1).max(20),
    score: z.number().int().min(0).max(15_000),
  })
  .strict();

const questionSchema = z
  .object({
    category: z.string().min(1).max(80),
    text: z.string().min(1).max(500),
    options: z.array(z.string().min(1).max(200)).length(4),
    correct: z.string().min(1).max(200),
  })
  .strict()
  .refine((question) => question.options.includes(question.correct));

const persistedGameSchema = z
  .object({
    host: z.string().uuid(),
    players: z.array(playerSchema).min(1).max(8),
    phase: z.enum(["lobby", "question", "reveal", "finished"]),
    round: z.number().int().min(0).max(14),
    started: z.number().int().nonnegative(),
    answers: z.record(
      z.string().uuid(),
      z
        .object({
          choice: z.number().int().min(0).max(3),
          points: z.number().int().min(0).max(1_000),
        })
        .strict(),
    ),
    deck: z.array(questionSchema).length(15),
  })
  .strict()
  .refine((game) =>
    game.players.every(
      (player) =>
        player.name.trim() === player.name &&
        !/[\u0000-\u001f\u007f]/.test(player.name),
    ),
  )
  .refine((game) => game.players.some((player) => player.id === game.host))
  .refine((game) =>
    Object.keys(game.answers).every((id) =>
      game.players.some((player) => player.id === id),
    ),
  );

export interface GameStatement {
  bind(...values: unknown[]): GameStatement;
  run(): Promise<{ meta: { changes: number } }>;
  first<T>(): Promise<T | null>;
}

export interface GameDatabase {
  prepare(query: string): GameStatement;
}

type RequestBody = z.infer<typeof requestSchema>;
const allowedFields: Record<RequestBody["action"], readonly string[]> = {
  create: ["action", "name"],
  join: ["action", "name", "code"],
  state: ["action", "code", "id"],
  start: ["action", "code", "id"],
  answer: ["action", "code", "id", "round", "choice"],
  next: ["action", "code", "id"],
  rematch: ["action", "code", "id"],
};

class GameApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

type RateEntry = { count: number; resetAt: number };

function createRateLimiter() {
  const entries = new Map<string, RateEntry>();
  return (key: string, limit: number, windowMs: number, now: number): number => {
    let entry = entries.get(key);
    if (!entry || entry.resetAt <= now) {
      if (entries.size >= MAX_RATE_KEYS) {
        for (const [oldKey, oldEntry] of entries) {
          if (oldEntry.resetAt <= now) entries.delete(oldKey);
        }
        if (entries.size >= MAX_RATE_KEYS) {
          const oldestKey = entries.keys().next().value;
          if (oldestKey !== undefined) entries.delete(oldestKey);
        }
      }
      entry = { count: 0, resetAt: now + windowMs };
      entries.set(key, entry);
    }
    if (entry.count >= limit) {
      return Math.max(1, Math.ceil((entry.resetAt - now) / 1_000));
    }
    entry.count += 1;
    return 0;
  };
}

const requestLimiter = createRateLimiter();
const createLimiter = createRateLimiter();

function json(body: unknown, status = 200, extraHeaders: HeadersInit = {}): Response {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  });
  new Headers(extraHeaders).forEach((value, key) => headers.set(key, value));
  return Response.json(body, {
    status,
    headers,
  });
}

function sameOrigin(request: Request): boolean {
  const expectedOrigin = new URL(request.url).origin;
  const origin = request.headers.get("Origin");
  const referer = request.headers.get("Referer");
  const fetchSite = request.headers.get("Sec-Fetch-Site");

  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return false;
  }
  if (origin) {
    try {
      if (new URL(origin).origin !== expectedOrigin) return false;
    } catch {
      return false;
    }
  } else if (referer) {
    try {
      if (new URL(referer).origin !== expectedOrigin) return false;
    } catch {
      return false;
    }
  } else {
    return false;
  }
  return true;
}

async function readJson(request: Request): Promise<unknown> {
  const contentType = request.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    throw new GameApiError("Send a JSON request.", 415);
  }

  const contentLength = request.headers.get("Content-Length");
  if (contentLength !== null) {
    const length = Number(contentLength);
    if (!Number.isSafeInteger(length) || length < 0) {
      throw new GameApiError("Invalid content length.", 400);
    }
    if (length > MAX_BODY_BYTES) {
      throw new GameApiError("Request is too large.", 413);
    }
  }

  const reader = request.body?.getReader();
  if (!reader) throw new GameApiError("Request body is required.", 400);

  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new GameApiError("Request is too large.", 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new GameApiError("Invalid JSON request.", 400);
  }
}

function parseGame(raw: string): Game {
  const stored: unknown = JSON.parse(raw);
  const parsed = persistedGameSchema.safeParse(stored);
  if (!parsed.success) throw new Error("Stored game data failed validation.");
  return parsed.data;
}

function playerName(raw: string | undefined): string {
  const name = (raw ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 20);
  if (!name) throw new GameApiError("Enter a nickname.", 400);
  return name;
}

function clientKey(request: Request): string {
  const value = request.headers.get("CF-Connecting-IP") ?? "";
  return /^[0-9a-f:.]{1,64}$/i.test(value) ? value.toLowerCase() : "unknown";
}

function validateActionFields(body: RequestBody): void {
  if (Object.keys(body).some((key) => !allowedFields[body.action].includes(key))) {
    throw new GameApiError("Invalid game request.", 400);
  }
  if (body.action === "create" || body.action === "join") {
    if (!body.name) throw new GameApiError("Enter a nickname.", 400);
  }
  if (body.action !== "create" && !body.code) {
    throw new GameApiError("Enter a valid room code.", 400);
  }
  if (body.action !== "create" && body.action !== "join" && !body.id) {
    throw new GameApiError("Session not found. Join the room again.", 400);
  }
  if (body.action === "answer" && (body.round === undefined || body.choice === undefined)) {
    throw new GameApiError("Choose an answer.", 400);
  }
}

export async function handleGameRequest(
  request: Request,
  db: GameDatabase | undefined,
  now = Date.now(),
): Promise<Response> {
  try {
    if (request.method !== "POST") {
      throw new GameApiError("Method not allowed.", 405);
    }
    if (!sameOrigin(request)) {
      throw new GameApiError("Request origin is not allowed.", 403);
    }
    const key = clientKey(request);
    const retryAfter = requestLimiter(key, RATE_LIMIT, RATE_WINDOW_MS, now);
    if (retryAfter) {
      throw new GameApiError("Too many requests. Please retry shortly.", 429, retryAfter);
    }

    const raw = await readJson(request);
    const parsed = requestSchema.safeParse(raw);
    if (!parsed.success) throw new GameApiError("Invalid game request.", 400);
    const body = parsed.data;
    validateActionFields(body);

    if (body.action === "create") {
      const retryCreate = createLimiter(key, CREATE_LIMIT, CREATE_WINDOW_MS, now);
      if (retryCreate) {
        throw new GameApiError(
          "Too many rooms created. Please retry later.",
          429,
          retryCreate,
        );
      }
    }
    if (!db) throw new GameApiError("Game service is warming up. Please retry.", 503);

    if (body.action === "create") {
      const name = playerName(body.name);
      for (let attempt = 0; attempt < 5; attempt += 1) {
          const code = Array.from(crypto.getRandomValues(new Uint8Array(6)), (value) =>
            "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[value % 32],
          ).join("");
        const id = crypto.randomUUID();
        const game = newGame(id, name);
        const result = await db
          .prepare("INSERT OR IGNORE INTO rooms(code,data,version) VALUES(?,?,0)")
          .bind(code, JSON.stringify(game))
          .run();
        if (result.meta.changes) {
          return json({ code, id, ...view(game, id, now) });
        }
      }
      throw new GameApiError("Please try creating a room again.", 503);
    }

    for (let attempt = 0; attempt < 12; attempt += 1) {
      const code = body.code!;
      const row = await db
        .prepare("SELECT data,version FROM rooms WHERE code=?")
        .bind(code)
        .first<{ data: string; version: number }>();
      if (!row) throw new GameApiError("Room not found. Check the code.", 404);
      if (typeof row.data !== "string" || !Number.isSafeInteger(row.version) || row.version < 0) {
        throw new Error("Stored game record is invalid.");
      }

      const game = parseGame(row.data);
      const original = JSON.stringify(game);
      const id = body.id!;
      expire(game, now);

      if (body.action === "join") {
        if (game.phase !== "lobby") {
          throw new GameApiError("This game has started. Ask the host for the next game.", 409);
        }
        if (game.players.length >= 8) {
          throw new GameApiError("This room is full.", 409);
        }
        const name = playerName(body.name);
        if (game.players.some((player) => player.name.toLowerCase() === name.toLowerCase())) {
          throw new GameApiError("That nickname is taken.", 409);
        }
        const joinedId = crypto.randomUUID();
        game.players.push({ id: joinedId, name, score: 0 });
        body.id = joinedId;
      } else if (!game.players.some((player) => player.id === id)) {
        throw new GameApiError("Session not found. Join the room again.", 401);
      } else if (body.action !== "state") {
        try {
          act(game, id, body.action, body, now);
        } catch (error) {
          if (error instanceof GameRuleError) {
            throw new GameApiError(error.message, 409);
          }
          throw error;
        }
      }

      if (JSON.stringify(game) !== original) {
        const result = await db
          .prepare("UPDATE rooms SET data=?,version=version+1 WHERE code=? AND version=?")
          .bind(JSON.stringify(game), code, row.version)
          .run();
        if (!result.meta.changes) continue;
      }
      return json({ code, id: body.id!, ...view(game, body.id!, now) });
    }

    throw new GameApiError("Room is busy. Please retry.", 409);
  } catch (error: unknown) {
    if (error instanceof GameApiError) {
      const headers = new Headers();
      if (error.status === 429 && error.retryAfter) {
        headers.set("Retry-After", String(error.retryAfter));
      }
      if (error.status === 405) headers.set("Allow", "POST");
      return json({ error: error.message }, error.status, headers);
    }
    console.error("QuizRush game request failed", error);
    return json({ error: "Something went wrong. Please retry." }, 500);
  }
}
