---
name: express
description: >-
  Express service conventions for handlers, validation, error handling, and hardening. Use before
  writing or editing any .ts file in a package that depends on express, or any .js or .ts file when
  the changes include both, in an interactive session — always before the first Edit/Write of this
  session, not only when an Express question comes up.
---

**Category:** Stack skill.

The existing codebase is the reference. Match its layout, naming, and idiom for the area you are touching. Where the code and any written guidance disagree, follow the code and mention the gap. The sections below describe the standard new code is held to when the surrounding code gives no clearer lead.

## Structure

- Keep handlers thin: parse input, call a service, shape the response. Business logic lives outside the handler.
- Group routes, services, and schemas by feature folder rather than one large `app.ts`.
- Validate configuration and environment variables once at startup and fail fast when they are wrong.
- Carry a request id through the request with `AsyncLocalStorage` so every log line can be tied to one request.
- Expose a `/health` endpoint.
- On Lambda, wrap the app with `serverless-http` once at module scope, not per invocation.

## Boundary rules (hard constraints)

These protect against security and contract failures. Do not relax them.

- Validate body, query, params, and headers against a schema at the boundary and reject bad input with a 4xx.
- Register one four-argument error middleware last. Wrap async handlers so rejections reach it (or use Express 5, which does this natively).
- Return one consistent error shape. Never send stack traces or internal messages to clients.
- Set an explicit JSON body size limit.

## Hardening

- Use `helmet`.
- Restrict CORS to named origins. Never combine `*` with credentials.

## Scope

Applies to `.ts` files in a repo that depends on `express`. Where the repo also uses NestJS, follow `nestjs` for the Nest layer.
