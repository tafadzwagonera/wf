---
name: nestjs
description: >-
  NestJS conventions for modules, controllers, validation, errors, configuration, and testing. Use
  before writing or editing any .ts file in a package that depends on @nestjs/core in an interactive
  session — always before the first Edit/Write of this session, not only when a NestJS question comes
  up.
---

**Category:** Stack skill.

Write code that reads like the surrounding code. These are the team's opinions on the points where a model's defaults differ; treat them as the standard, not a checklist. Where the surrounding code disagrees with this guidance, follow the guidance and mention the gap, so the reader can decide whether to bring the rest of the file in line.

## Modules and providers

- A feature module owns its controllers, providers, and DTOs. Export only what other modules consume.
- Use constructor injection. Never `new` a provider, so tests and modules can swap it.
- Inject the framework logger through its DI token. Do not call `new Logger()` beside an injected one, and match the logger the repo already uses.
- Read configuration through `ConfigModule` and a typed, validated `ConfigService`, not scattered `process.env`. Build async providers with `registerAsync({ inject, useFactory })`.
- Apply guards with `@UseGuards`. A guard that is defined but never applied is a bug waiting to happen.
- In message handlers, ack or nak in a `finally` block, so a failing handler never leaves a message unacknowledged.

## Controllers and validation

- Keep controllers thin and map entities to response DTOs. Never return persistence entities. (Hard: leaks columns and couples the API to the schema.)
- Register a global `ValidationPipe` with `whitelist` and `forbidNonWhitelisted`. (Hard: prevents mass assignment.)
- Type `@Query()` and `@Body()` with DTO classes, never `any` or `Record<string, any>`; those skip validation.

## Errors

- Map domain errors with exception filters. Services throw `HttpException` subclasses.
- A catch-all filter logs 5xx at error level and everything else at warn.

## Testing

- In `beforeEach`, instantiate the unit under test using `Test.createTestingModule({...}).compile()` and `module.get()` for each class that participates in dependency injection, such as those decorated with `@Controller(...)` or `@Injectable()`.
- Solitary tests replace every collaborator with `jest.mock('./x.service')` or a `useValue` stub. Sociable tests keep real collaborators such as mappers and pure helpers, and fake only I/O boundaries (`DataSource`, `ConfigService`, HTTP or SDK clients).
- Provide the logger with `getLoggerToken(Class.name)`.
- Use `useValue` with an instance, never the class itself. Do not monkey-patch `configService.get = ...`.
- Call `jest.restoreAllMocks()` in `afterEach`, adding `jest.clearAllMocks()` when the repo's mocks are shared across tests.
- Keep specs co-located as `*.spec.ts`. An e2e suite boots `AppModule` with infrastructure overrides. If the repo's e2e suite is empty or skipped, say so rather than copying it.

## Scope

Applies to `.ts` files in a repo that depends on `@nestjs/core`.
