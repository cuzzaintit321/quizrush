# Security Policy

## Security Model

QuizRush is an anonymous multiplayer game. A room code is an invitation to join
its lobby; a per-player UUID is a bearer credential for that player's session.
Do not use real names or share sensitive information in nicknames. Anyone with a
room invitation can observe the game state intended for its participants.

The Cloudflare D1 database stores room codes, nicknames, scores, and game state.
The API validates same-origin requests, bounds JSON bodies, rate-limits requests
per Cloudflare client address, validates persisted game records, and withholds
correct answers until the reveal phase. Rate limits are best-effort per Worker
isolate and are not a substitute for a distributed abuse-control service.

## Reporting a Vulnerability

Please do not publish exploitable vulnerabilities in a public issue. Report
them through GitHub Private Vulnerability Reporting for this repository or
contact the maintainer through [jasonpauledwards.com](https://jasonpauledwards.com/).
Include affected endpoints, reproduction steps, impact, and any relevant logs
with secrets or personal information removed.

## Deployment

Keep the D1 binding private to the Cloudflare Worker and protect administrative
access to the Cloudflare account. Do not expose service credentials in browser
code or commit local environment files. No live deployment was performed as
part of the production-readiness work.
