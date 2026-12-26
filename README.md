# Effect Prisma Generator

Effect services for [Prisma ORM 8](https://www.prisma.io/docs/orm) on PostgreSQL: run Prisma queries as `Effect`s, group them in transactions, and handle database errors as typed, tagged errors.

The name is historical. Up to 0.11 this package was a Prisma 7 generator. Prisma ORM 8 has no generators, and its client is fully typed from your contract, so the package is now a small runtime library: nothing is generated.

> **On Prisma 7?** Stay on 0.11.x (`npm install effect-prisma-generator@0.11`). Prisma 7 keeps getting fixes until June 2028.

## Features

- 🚀 **Effect integration**: every Prisma query becomes an `Effect`, typed by Prisma's own result types.
- 🔁 **Transactions**: `transaction(effect)` commits or rolls back with the effect, and nested calls join the outer transaction.
- 🔍 **Typed errors**: unique, foreign key and other database errors arrive as tagged errors you can `catchTag`.
- 🧩 **Layers**: the client and the service are ordinary Effect services.

## Requirements

- Prisma ORM 8 for PostgreSQL: `@prisma/orm-postgres` ^8.0.1
- Effect 4: `effect` ^4.0.0

## Installation

```bash
npm install effect-prisma-generator
# or
pnpm add effect-prisma-generator
```

The package is used at run time, so it is a regular dependency (0.11.x was a dev dependency). `effect` and `@prisma/orm-postgres` are peer dependencies.

## Setup

### 1. The Prisma client

Prisma's `prisma orm init` writes a `src/prisma/db.ts` that creates the client from the files `prisma contract emit` writes:

```typescript
// src/prisma/db.ts
import postgres from "@prisma/orm-postgres/runtime";
import { contractFromJson } from "@prisma/orm-postgres/static";
import type { Contract } from "./contract.d.js";
import contractJson from "./contract.json" with { type: "json" };

export const contract = contractFromJson<Contract>(contractJson);

export const db = postgres({ contract, url: process.env.DATABASE_URL! });
```

### 2. The services

Declare two services next to it: one that holds the client, and the `PrismaService` built over it.

```typescript
// src/prisma/effect.ts
import { Context, Layer } from "effect";
import {
  makePrismaService,
  type PrismaServiceShape,
} from "effect-prisma-generator";
import type { db } from "./db.js";

export class PrismaClientService extends Context.Service<
  PrismaClientService,
  typeof db
>()("PrismaClientService") {}

export class PrismaService extends Context.Service<
  PrismaService,
  PrismaServiceShape<typeof db>
>()("PrismaService", { make: makePrismaService(PrismaClientService) }) {
  static readonly layer = Layer.effect(this, this.make);
}
```

### 3. The layer

```typescript
import { Effect, Layer } from "effect";
import { db } from "./prisma/db.js";
import { PrismaClientService, PrismaService } from "./prisma/effect.js";

const PrismaLive = PrismaService.layer.pipe(
  Layer.provideMerge(Layer.succeed(PrismaClientService, db)),
);
```

To close the client's pool when the layer is released:

```typescript
const PrismaClientLive = Layer.effect(
  PrismaClientService,
  Effect.acquireRelease(
    Effect.sync(() => db),
    (db) => Effect.promise(() => db.close()),
  ),
);
```

## Usage

### Queries

`query` takes a function that gets the client and returns a Prisma query, and runs it as an `Effect`. The result type is the one Prisma gives the query.

```typescript
import { Effect } from "effect";
import { PrismaService } from "./prisma/effect.js";

const program = Effect.gen(function* () {
  const prisma = yield* PrismaService;

  const users = yield* prisma.query((db) =>
    db.orm.public.User.where({ active: true })
      .select("id", "email")
      .include("posts")
      .orderBy((u) => u.createdAt.desc())
      .limit(10)
      .all(),
  );
  // users: ReadonlyArray<{ id: string; email: string; posts: ... }>

  const created = yield* prisma.query((db) =>
    db.orm.public.User.create({ email: "ada@example.com", name: "Ada" }),
  );

  return { users, created };
});
```

Everything the Prisma 8 client offers works inside the callback: the ORM (`db.orm`), the SQL query builder (`db.sql` with `db.query` / `db.execute`) and raw SQL (`db.raw.sql`). The callback gets no `transaction`; use the service's `transaction` instead.

### Transactions

`transaction` runs an effect in a database transaction. Every `query` inside it runs in the transaction, which commits when the effect succeeds and rolls back when it fails, dies or is interrupted.

```typescript
const program = Effect.gen(function* () {
  const prisma = yield* PrismaService;

  yield* prisma.transaction(
    Effect.gen(function* () {
      const user = yield* prisma.query((db) =>
        db.orm.public.User.create({
          email: "alice@example.com",
          name: "Alice",
        }),
      );
      yield* prisma.query((db) =>
        db.orm.public.Post.create({ title: "Hello", authorId: user.id }),
      );
    }),
    { isolationLevel: "Serializable", timeout: 5_000 },
  );
});
```

- The effect's own error comes back unchanged. A failed commit, a timeout or a lost connection fail with a Prisma error (below).
- **A database error ends the transaction**, even when the effect catches it: PostgreSQL aborts the whole transaction at the error and would turn its COMMIT into a ROLLBACK. Such a transaction fails with that error instead of reporting success. A failed write with nested relations is the exception: it rolls back only its own savepoint, and the transaction goes on.
- **Nested transactions** join the outer one: a `transaction` inside another reuses its transaction (and ignores its own options), with no savepoint of its own. A failure that leaves the outer effect rolls back all of it. When the outer effect catches a nested transaction's failure, the nested writes stay and commit with the outer transaction.
- **Options**: `isolationLevel` (`"ReadUncommitted"`, `"ReadCommitted"`, `"RepeatableRead"`, `"Serializable"`) and `timeout` in milliseconds. Prisma 8 has no `maxWait`. Client-wide defaults go in `postgres({ transactionOptions })`.
- Prisma 8 runs the statements of a transaction one at a time. The service queues the queries of one transaction, so `Effect.all(..., { concurrency })` inside a transaction is safe.
- A service over another client service (another database, see below) runs its queries outside the transaction.

### Error handling

A database error fails the effect with a tagged error. Each error has `cause` (the error Prisma threw) and `message`, and database errors also have `sqlState`, `constraint`, `table` and `column` where PostgreSQL reports them. Any other error, such as an invalid query argument, is a defect.

| Error                              | Raised for                                                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `PrismaUniqueConstraintError`      | unique violation (`23505`)                                                                                          |
| `PrismaForeignKeyConstraintError`  | foreign key violation (`23503`, `23001`)                                                                            |
| `PrismaRecordNotFoundError`        | `firstOrThrow()` found no row (`RUNTIME.NO_ROWS`)                                                                   |
| `PrismaRelatedRecordNotFoundError` | nested `connect()` / `disconnect()` found no row (`ORM.RELATION_ROW_MISSING`)                                       |
| `PrismaDbConstraintError`          | check or exclusion constraint (`23514`, `23P01`, `23000`)                                                           |
| `PrismaMissingRequiredValueError`  | not-null violation (`23502`)                                                                                        |
| `PrismaValueTooLongError`          | value too long for its column (`22001`)                                                                             |
| `PrismaValueOutOfRangeError`       | number out of range (`22003`)                                                                                       |
| `PrismaInputValidationError`       | value refused by a codec (`RUNTIME.ENCODE_FAILED`) or by the database (`22P02`, `22007`, `22008`, `22021`, `22023`) |
| `PrismaTransactionConflictError`   | serialization failure or deadlock (`40001`, `40P01`); retrying can succeed                                          |
| `PrismaTransactionTimeoutError`    | transaction ran past its `timeout` (`RUNTIME.TRANSACTION_TIMEOUT`)                                                  |
| `PrismaConnectionError`            | connection failed or lost, pool full (class `08`, `53300`, driver errors)                                           |

`PrismaError` is the union of all of them. A failed commit is reported by the database error behind it: a serialization failure at commit is a `PrismaTransactionConflictError`.

```typescript
import { Effect } from "effect";
import { PrismaService } from "./prisma/effect.js";

const program = Effect.gen(function* () {
  const prisma = yield* PrismaService;

  yield* prisma
    .query((db) =>
      db.orm.public.User.create({ email: "test@example.com", name: "Test" }),
    )
    .pipe(
      Effect.catchTag("PrismaUniqueConstraintError", (error) =>
        Effect.logError(`Already taken (${error.constraint})`),
      ),
    );
});
```

`toPrismaError(error)` maps an error from your own Prisma calls the same way, or returns `undefined`.

### More than one database

The transaction in progress belongs to the client service. For a second database, declare a second client service and a service over it; its queries never join the first one's transactions.

```typescript
export class ReplicaClientService extends Context.Service<
  ReplicaClientService,
  typeof replica
>()("ReplicaClientService") {}

export class ReplicaService extends Context.Service<
  ReplicaService,
  PrismaServiceShape<typeof replica>
>()("ReplicaService", { make: makePrismaService(ReplicaClientService) }) {
  static readonly layer = Layer.effect(this, this.make);
}
```

## API

- `makePrismaService(clientService)`: `Effect<PrismaServiceShape<Db>, never, ClientService>`, the service over the client that `clientService` holds.
- `PrismaServiceShape<Db>`: `{ query, transaction }`.
- `PrismaQueryClient<Db>`: what a `query` callback gets (the client, or the transaction inside one).
- `PrismaTransactionClient<Db>`, `TransactionOptions`, `AnyPrismaClient`: the matching Prisma types.
- The error classes above, `PrismaError`, `PrismaErrorFields` and `toPrismaError`.

## Migrating from 0.11.x (Prisma 7)

Prisma 8 changes every query, so the port goes with Prisma's own [upgrade guide](https://www.prisma.io/docs/guides/upgrade-prisma-orm/postgresql-incremental). For this package:

| 0.11.x                                                                   | Now                                                                                  |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `generator effect { ... }` block, `prisma generate`                      | Remove the block; declare the two services yourself (see Setup)                      |
| `import { PrismaService } from "~prisma/effect"` (generated)             | Your own `src/prisma/effect.ts`; error classes from `effect-prisma-generator`        |
| `Layer.succeed(PrismaClientService, prisma)` (a `PrismaClient`)          | `Layer.succeed(PrismaClientService, db)` (the Prisma 8 client)                       |
| `prisma.user.findMany({ where, select })`                                | `prisma.query((db) => db.orm.public.User.where(...).select(...).all())`              |
| `prisma.$transaction(effect, { isolationLevel, timeout, maxWait })`      | `prisma.transaction(effect, { isolationLevel, timeout })`; no `maxWait`              |
| `$queryRaw`, `$executeRaw`, `$queryRawTyped` (TypedSQL)                  | `db.raw.sql` with `db.query` / `db.execute` inside `query`; Prisma 8 has no TypedSQL |
| `layerFromPrismaClient` (`$extends` clients)                             | Gone: Prisma 8 has no `$extends`                                                     |
| `PrismaTransactionClientService`                                         | Internal now; `query` picks the transaction up by itself                             |
| `error.operation`, `error.model`, `cause: PrismaClientKnownRequestError` | `error.sqlState`, `constraint`, `table`, `column`; `cause` is Prisma 8's error       |
| Per-operation unions (`PrismaCreateError`, `PrismaFindError`, ...)       | `PrismaError`                                                                        |
| `PrismaRelationViolationError`                                           | Gone: Prisma 8 has no such error                                                     |
| `PrismaService.Default` (Effect 3), `effectVersion` option               | Gone: Effect 4 only                                                                  |

The error tags are the same as before, so `catchTag("PrismaUniqueConstraintError", ...)` keeps working.

## Development

The tests run against a real PostgreSQL server. Point `TEST_POSTGRES_URL` at a server where the user may create databases:

```bash
npm install
TEST_POSTGRES_URL=postgresql://postgres:postgres@localhost:5432/postgres npm test
```

`npm test` builds the package, emits the test contract (`tests/prisma/contract.prisma`), creates a database with a unique name, creates its tables with `prisma db init`, type-checks the tests (`tests/types.ts` holds the type-level checks), runs vitest, and drops the database again. Pass `-- --keep-db` to keep it.
