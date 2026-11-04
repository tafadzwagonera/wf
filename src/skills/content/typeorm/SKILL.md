---
name: typeorm
description: TypeORM conventions for entities, migrations, queries, and transactions.
---

**Category:** Stack skill.

The existing codebase is the reference. Match its layout, naming, and idiom for the area you are touching. Where the code and any written guidance disagree, follow the code and mention the gap. The sections below describe the standard new code is held to when the surrounding code gives no clearer lead.

## Schema and queries (hard constraints)

These protect data. Do not relax them.

- Change the schema only through reviewed migrations. Never enable `synchronize: true` outside local development.
- Use parameterised queries only. Never build SQL by concatenating or interpolating input.

## Data access

- Load relations deliberately (`relations`, joins, or a query builder) so a loop does not cause N+1 queries.
- Wrap multi-write operations in an explicit transaction, and use the transactional entity manager inside the callback, not the injected repository.
- Index foreign keys and columns used for lookups.
- Keep entities free of business logic and map them to DTOs at the boundary.

## Scope

Applies to `*.entity.ts`, `migrations/`, data source files, and `.ts` files in a repo that depends on `typeorm`. Column typing, soft deletes, and data source options follow the codebase.
