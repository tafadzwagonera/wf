---
name: typeorm
description: >-
  TypeORM conventions for entities, migrations, queries, and transactions. Use before writing or
  editing any *.entity.ts, migrations/*.ts, or *data-source*.ts file, or any .ts file in a package
  that depends on typeorm, in an interactive session — always before the first Edit/Write of this
  session, not only when a database question comes up.
---

**Category:** Stack skill.

Write code that reads like the surrounding code. These are the team's opinions on the points where a model's defaults differ; treat them as the standard to write new code to, not as a checklist. Where the surrounding code and this guidance disagree, the guidance wins: write the new code to it and mention the gap, so the drift is visible and the reader can decide whether to bring the rest of the file in line.

## Schema and queries (hard constraints)

These protect data. Do not relax them.

- Change the schema only through reviewed migrations. Never enable `synchronize: true` outside local development.
- Use parameterised queries only. Never build SQL by concatenating or interpolating input.

## Data access

- Load relations deliberately (`relations`, joins, or a query builder) so a loop does not cause N+1 queries.
- Wrap multi-write operations in an explicit transaction, and use the transactional entity manager inside the callback, not the injected repository.
- Index foreign keys and columns used for lookups.
- Keep entities free of business logic and map them to DTOs at the boundary.

## Repository access

> Some services inject `DataSource` and reach their repository through a private getter instead of `@InjectRepository`.

When the surrounding service already uses this pattern, follow it. Do not mix it with `@InjectRepository` in the same service.

```ts
constructor(private readonly dataSource: DataSource) {}

private get repository(): Repository<TransactionEntity> {
  return this.dataSource.getRepository(TransactionEntity);
}
```

- One getter per entity the service owns. Keep it private and name it for the entity (`repository` when there is only one). A service that needs several entities from other modules calls those modules' services instead of adding more getters.
- The getter resolves the repository on each access, so it always reflects the current `DataSource`. Never cache it in a field.
- The service depends on `DataSource` only, so a unit test provides one `DataSource` stub whose `getRepository` returns the fake repository, and asserts that `getRepository` was called with the entity class.
- Inside `dataSource.transaction(async manager => ...)`, use `manager`, not the getter. The getter's repository runs outside the transaction, so its reads and writes are not rolled back with the rest.
- Parameterise every value in query-builder strings, JSON path keys included. Do not copy an interpolated `'$.${key}'` path from existing code. Validate the key against an allow-list, or bind the whole path as a parameter.

## Scope

Applies to `*.entity.ts`, `migrations/`, data source files, and `.ts` files in a repo that depends on `typeorm`. Column typing, soft deletes, and data source options follow the codebase.
