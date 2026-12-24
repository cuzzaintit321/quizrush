import assert from "node:assert/strict";
import { test } from "node:test";
import {
  handleGameRequest,
  type GameDatabase,
  type GameStatement,
} from "../lib/game-api";
import { newGame, view } from "../lib/engine";

const endpoint = "https://quizrush.example/api/game";
const origin = "https://quizrush.example";

type StoredRoom = { data: string; version: number };

class MemoryDatabase implements GameDatabase {
  readonly rooms = new Map<string, StoredRoom>();

  prepare(query: string): GameStatement {
    let values: unknown[] = [];
    const statement: GameStatement = {
      bind: (...boundValues) => {
        values = boundValues;
        return statement;
      },
      run: async () => {
        if (query.startsWith("INSERT")) {
          const [code, data] = values as [string, string];
          if (this.rooms.has(code)) return { meta: { changes: 0 } };
          this.rooms.set(code, { data, version: 0 });
          return { meta: { changes: 1 } };
        }

        if (query.startsWith("UPDATE")) {
          const [data, code, version] = values as [string, string, number];
          const room = this.rooms.get(code);
          if (!room || room.version !== version) return { meta: { changes: 0 } };
          this.rooms.set(code, { data, version: version + 1 });
          return { meta: { changes: 1 } };
        }

        throw new Error("Unexpected query.");
      },
      first: async <T>() => {
        const [code] = values as [string];
        return (this.rooms.get(code) ?? null) as T | null;
      },
    };
    return statement;
  }
}

function makeRequest(
  body: unknown,
  options: { ip?: string; origin?: string; contentType?: string } = {},
): Request {
  return new Request(endpoint, {
    method: "POST",
    headers: {
      Origin: options.origin ?? origin,
      "Sec-Fetch-Site": "same-origin",
      "Content-Type": options.contentType ?? "application/json",
      "CF-Connecting-IP": options.ip ?? "192.0.2.10",
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function send(
  database: GameDatabase,
  body: unknown,
  options: { ip?: string; origin?: string; contentType?: string } = {},
  now = 1_000,
): Promise<Response> {
  return handleGameRequest(makeRequest(body, options), database, now);
}

test("rejects cross-origin and oversized requests before database access", async () => {
  const database = new MemoryDatabase();

  const crossOrigin = await send(
    database,
    { action: "create", name: "Host" },
    { origin: "https://attacker.example" },
  );
  assert.equal(crossOrigin.status, 403);

  const oversized = await send(database, JSON.stringify({ name: "x".repeat(5_000) }));
  assert.equal(oversized.status, 413);

  const wrongContentType = await send(
    database,
    { action: "create", name: "Host" },
    { contentType: "text/plain" },
  );
  assert.equal(wrongContentType.status, 415);
});

test("creates isolated rooms and withholds answers until every player answers", async () => {
  const database = new MemoryDatabase();
  const createdResponse = await send(database, {
    action: "create",
    name: "  Host\u0000 ",
  });
  assert.equal(createdResponse.status, 200);
  const created = (await createdResponse.json()) as {
    code: string;
    id: string;
    phase: string;
    players: Array<{ id: string; name: string }>;
  };
  assert.match(created.code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
  assert.equal(created.phase, "lobby");
  assert.equal(created.players[0].name, "Host");

  const tooEarly = await send(database, {
    action: "start",
    code: created.code,
    id: created.id,
  });
  assert.equal(tooEarly.status, 409);

  const joinedResponse = await send(database, {
    action: "join",
    code: created.code,
    name: "Guest",
  });
  assert.equal(joinedResponse.status, 200);
  const joined = (await joinedResponse.json()) as { id: string; players: Array<{ id: string }> };
  assert.notEqual(joined.id, created.id);
  assert.equal(joined.players[0].id, "player-0");

  const started = await send(database, {
    action: "start",
    code: created.code,
    id: created.id,
  });
  assert.equal(started.status, 200);
  const question = (await started.json()) as {
    phase: string;
    question: { correct?: number; options: string[] };
  };
  assert.equal(question.phase, "question");
  assert.equal(question.question.correct, undefined);

  const stored = database.rooms.get(created.code);
  assert.ok(stored);
  const game = JSON.parse(stored.data) as ReturnType<typeof newGame>;
  const correctChoice = game.deck[game.round].options.indexOf(
    game.deck[game.round].correct,
  );

  const firstAnswer = await send(
    database,
    { action: "answer", code: created.code, id: created.id, round: 0, choice: correctChoice },
    {},
    1_100,
  );
  assert.equal(firstAnswer.status, 200);
  assert.equal(((await firstAnswer.json()) as { phase: string }).phase, "question");

  const duplicateAnswer = await send(database, {
    action: "answer",
    code: created.code,
    id: created.id,
    round: 0,
    choice: correctChoice,
  });
  assert.equal(duplicateAnswer.status, 409);

  const finalAnswer = await send(
    database,
    {
      action: "answer",
      code: created.code,
      id: joined.id,
      round: 0,
      choice: correctChoice,
    },
    {},
    1_200,
  );
  assert.equal(finalAnswer.status, 200);
  const revealed = (await finalAnswer.json()) as {
    phase: string;
    question: { correct?: number; options: string[] };
    players: Array<{ id: string }>;
  };
  assert.equal(revealed.phase, "reveal");
  assert.equal(
    revealed.question.options[revealed.question.correct!],
    game.deck[0].correct,
  );
  assert.equal(revealed.players[0].id, "player-0");
  assert.ok(!revealed.players.some((player) => player.id === created.id));

  const advanced = await send(database, {
    action: "next",
    code: created.code,
    id: created.id,
  });
  assert.equal(advanced.status, 200);
  assert.equal(((await advanced.json()) as { round: number }).round, 1);
});

test("masks correct answers and other player identifiers in game views", () => {
  const game = newGame("host-id", "Host");
  game.players.push({ id: "guest-id", name: "Guest", score: 0 });
  game.phase = "question";
  const currentView = view(game, "guest-id", 1_000);

  assert.equal(currentView.question?.correct, undefined);
  assert.equal(currentView.players[0].id, "player-0");
  assert.equal(currentView.players[1].id, "guest-id");
});

test("applies bounded room-creation rate limits with Retry-After", async () => {
  const database = new MemoryDatabase();
  let response: Response | undefined;
  for (let index = 0; index < 9; index += 1) {
    response = await send(
      database,
      { action: "create", name: `Player ${index}` },
      { ip: "192.0.2.99" },
    );
  }
  assert.equal(response?.status, 429);
  assert.equal(response?.headers.get("Retry-After"), "600");
});
