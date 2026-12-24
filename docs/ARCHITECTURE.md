# Architecture

QuizRush is a React/TypeScript application built with Vinext and served by a
Cloudflare Worker. The interactive page calls the same-origin
`POST /api/game` endpoint. The Worker stores room state in Cloudflare D1 using
parameterized statements.

## Game flow

1. The host creates a room; the API generates a six-character room code and a
   random player UUID.
2. Guests join with the room code and a nickname. The returned UUID is kept in
   browser session storage and authorizes that participant's game actions.
3. The host advances rounds. Players submit one answer; the correct option and
   score details are returned only after the reveal phase.
4. Each D1 update uses a version compare-and-swap. Conflicting writes retry a
   bounded number of times rather than overwriting another participant's update.

## Security boundaries

- The API requires same-origin POST requests, JSON content type, a 4 KiB
  streaming request-body limit, strict action-specific fields, bounded room
  creation, and per-client request throttling.
- Room codes and UUIDs are validated before database access. Persisted JSON is
  schema-checked before any state transition.
- SQL values are bound parameters. Responses are private/no-store and include
  JSON-oriented security headers.
- The D1 binding is supplied by the Cloudflare Worker runtime. Local builds and
  tests do not connect to a deployed database or publish the site.

The in-memory rate limiter is isolate-local and provides best-effort abuse
mitigation; production abuse controls requiring global consistency should use a
distributed service.
