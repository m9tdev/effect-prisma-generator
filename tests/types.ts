// Type-level checks, run by `tsc -p tests` (see scripts/runTests.ts). Each
// `@ts-expect-error` must stay an error: if a type widened to `any` or lost a
// requirement, the directive would be unused and tsc would fail.
import { Context, Effect, type Layer } from "effect";

import {
  makePrismaService,
  type PrismaError,
  type PrismaQueryClient,
  type PrismaServiceShape,
  PrismaUniqueConstraintError,
} from "../src/index.js";
import { type Db, PrismaClientService, PrismaService } from "./db.js";

declare const prisma: PrismaServiceShape<Db>;

// query: the row type comes from the contract.
const selected = prisma.query((db) =>
  db.orm.public.User.where({ score: 0 }).select("id", "email").all(),
);
export const selectedRows: Effect.Effect<
  ReadonlyArray<{ id: number; email: string }>,
  PrismaError
> = selected;
// @ts-expect-error the id of User is a number
export const wrongRowType: Effect.Effect<
  ReadonlyArray<{ id: string }>,
  PrismaError
> = selected;
// @ts-expect-error select("id", "email") has no name
export const missingColumn: Effect.Effect<
  ReadonlyArray<{ name: string }>,
  PrismaError
> = selected;

const first = prisma.query((db) =>
  db.orm.public.User.where({ score: 0 }).first(),
);
// @ts-expect-error first() is null when no row matches
export const notNullable: Effect.Effect<{ id: number }, PrismaError> = first;
export const nullable: Effect.Effect<
  { id: number; name: string; age: number | null; views: number } | null,
  PrismaError
> = first;

export const included = prisma
  .query((db) => db.orm.public.User.include("posts").all())
  .pipe(
    Effect.map((users) =>
      users.map((user) => user.posts.map((post) => post.title)),
    ),
  );

// The contract also types what goes in.
// @ts-expect-error email is a string
prisma.query((db) => db.orm.public.User.create({ email: 1, name: "Ada" }));
// @ts-expect-error name is required
prisma.query((db) => db.orm.public.User.create({ email: "a@b.c" }));
// @ts-expect-error the contract has no Comment model
prisma.query((db) => db.orm.public.Comment.all());

// A query callback must return a promise-like, and cannot open a transaction
// of its own (that would bypass the service's).
// @ts-expect-error not a promise
prisma.query((db) => db.orm.public.User);
// @ts-expect-error no transaction on the query client
prisma.query((db) => db.transaction(async () => 1));

// query fails with PrismaError only, and catchTag sees each tag.
export const recovered: Effect.Effect<
  ReadonlyArray<unknown>,
  Exclude<PrismaError, PrismaUniqueConstraintError>
> = selected.pipe(
  Effect.catchTag("PrismaUniqueConstraintError", () => Effect.succeed([])),
);
// @ts-expect-error not one of the error tags
selected.pipe(Effect.catchTag("PrismaNoSuchError", () => Effect.succeed([])));

// transaction keeps the effect's success, error and requirements, and adds PrismaError.
class Needed extends Context.Service<Needed, { readonly n: number }>()(
  "Needed",
) {}
declare const inner: Effect.Effect<number, "inner error", Needed>;
const tx = prisma.transaction(inner, {
  isolationLevel: "Serializable",
  timeout: 1_000,
});
export const txType: Effect.Effect<
  number,
  "inner error" | PrismaError,
  Needed
> = tx;
// @ts-expect-error the transaction can also fail with a PrismaError
export const txWithoutPrismaError: Effect.Effect<
  number,
  "inner error",
  Needed
> = tx;
// @ts-expect-error the effect's requirement stays
export const txWithoutRequirement: Effect.Effect<
  number,
  "inner error" | PrismaError
> = tx;
// @ts-expect-error not an isolation level
prisma.transaction(inner, { isolationLevel: "Chaos" });
// @ts-expect-error Prisma 8 has no maxWait
prisma.transaction(inner, { maxWait: 1_000 });

// The service is built from the client service it names.
export const made: Effect.Effect<
  PrismaServiceShape<Db>,
  never,
  PrismaClientService
> = makePrismaService(PrismaClientService);
export const layer: Layer.Layer<PrismaService, never, PrismaClientService> =
  PrismaService.layer;
// @ts-expect-error the layer needs the client
export const layerWithoutClient: Layer.Layer<PrismaService> =
  PrismaService.layer;

// db and its transaction are both query clients.
export const clientIsQueryClient = (db: Db): PrismaQueryClient<Db> => db;
