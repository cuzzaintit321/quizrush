import { questions } from "./questions";

type Player = { id: string; name: string; score: number };
type Answer = { choice: number; points: number };
type Question = {
  category: string;
  text: string;
  options: string[];
  correct: string;
};

export type Game = {
  host: string;
  players: Player[];
  phase: "lobby" | "question" | "reveal" | "finished";
  round: number;
  started: number;
  answers: Record<string, Answer>;
  deck: Question[];
};

export class GameRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GameRuleError";
  }
}

function randomIndex(maxExclusive: number): number {
  const range = 0x1_0000_0000;
  const limit = range - (range % maxExclusive);
  let value: number;
  do {
    value = crypto.getRandomValues(new Uint32Array(1))[0];
  } while (value >= limit);
  return value % maxExclusive;
}

export function shuffle<T>(values: T[]): T[] {
  const result = [...values];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const other = randomIndex(index + 1);
    [result[index], result[other]] = [result[other], result[index]];
  }
  return result;
}

export function newGame(id: string, name: string): Game {
  return {
    host: id,
    players: [{ id, name, score: 0 }],
    phase: "lobby",
    round: 0,
    started: 0,
    answers: {},
    deck: shuffle(questions)
      .slice(0, 15)
      .map(([category, text, correct, ...wrongAnswers]) => ({
        category,
        text,
        options: shuffle([correct, ...wrongAnswers]),
        correct,
      })),
  };
}

export function expire(game: Game, now: number): void {
  if (game.phase === "question" && now >= game.started + 20_000) {
    game.phase = "reveal";
  }
}

export function act(
  game: Game,
  id: string,
  action: string,
  body: Record<string, unknown>,
  now: number,
): void {
  expire(game, now);
  const player = game.players.find((candidate) => candidate.id === id);
  if (!player) throw new GameRuleError("Session not found. Join the room again.");

  if (action === "start" || action === "next" || action === "rematch") {
    if (game.host !== id) {
      throw new GameRuleError("Only the host can advance the game.");
    }

    if (action === "start") {
      if (game.phase !== "lobby" || game.players.length < 2) {
        throw new GameRuleError("At least two players are needed.");
      }
      game.phase = "question";
      game.started = now;
      return;
    }

    if (action === "next") {
      if (game.phase !== "reveal") {
        throw new GameRuleError("Wait for this question to finish.");
      }
      if (game.round === 14) {
        game.phase = "finished";
      } else {
        game.round += 1;
        game.answers = {};
        game.started = now;
        game.phase = "question";
      }
      return;
    }

    if (game.phase !== "finished") {
      throw new GameRuleError("Finish this game first.");
    }
    const rematch = newGame(game.host, player.name);
    game.deck = rematch.deck;
    game.round = 0;
    game.phase = "lobby";
    game.started = 0;
    game.answers = {};
    for (const participant of game.players) participant.score = 0;
    return;
  }

  if (action !== "answer") throw new GameRuleError("Unknown action.");
  if (game.phase !== "question" || body.round !== game.round) {
    throw new GameRuleError("This question has ended.");
  }
  if (game.answers[id]) throw new GameRuleError("Your answer is already locked.");
  if (
    typeof body.choice !== "number" ||
    !Number.isInteger(body.choice) ||
    body.choice < 0 ||
    body.choice > 3
  ) {
    throw new GameRuleError("Choose an answer.");
  }

  const question = game.deck[game.round];
  const elapsed = Math.max(0, now - game.started);
  const points =
    question.options[body.choice] === question.correct
      ? Math.max(500, Math.min(1_000, 1_000 - Math.floor(elapsed / 40)))
      : 0;
  game.answers[id] = { choice: body.choice, points };
  player.score += points;
  if (Object.keys(game.answers).length === game.players.length) {
    game.phase = "reveal";
  }
}

export function view(game: Game, id: string, now: number) {
  const question = game.deck[game.round];
  const reveal = game.phase === "reveal" || game.phase === "finished";
  return {
    phase: game.phase,
    round: game.round,
    started: game.started,
    serverTime: now,
    host: game.host === id,
    players: game.players.map((player, index) => ({
      name: player.name,
      id: player.id === id ? id : `player-${index}`,
      score:
        game.phase === "question"
          ? player.score - (game.answers[player.id]?.points ?? 0)
          : player.score,
      answered: Boolean(game.answers[player.id]),
      points: reveal ? (game.answers[player.id]?.points ?? 0) : undefined,
    })),
    question:
      game.phase === "lobby"
        ? null
        : {
            category: question.category,
            text: question.text,
            options: question.options,
            correct: reveal ? question.options.indexOf(question.correct) : undefined,
          },
    answer: game.answers[id]?.choice,
    points: reveal ? (game.answers[id]?.points ?? 0) : undefined,
  };
}
