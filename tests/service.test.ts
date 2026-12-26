import { describe, expect, layer } from "@effect/vitest";
import {
  Cause,
  Context,
  Data,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
} from "effect";

import {
  makePrismaService,
  PrismaConnectionError,
  PrismaDbConstraintError,
  type PrismaError,
  PrismaForeignKeyConstraintError,
  PrismaInputValidationError,
  PrismaMissingRequiredValueError,
  PrismaRecordNotFoundError,
  PrismaRelatedRecordNotFoundError,
  type PrismaServiceShape,
  PrismaTransactionConflictError,
  PrismaTransactionTimeoutError,
  PrismaUniqueConstraintError,
  PrismaValueOutOfRangeError,
  PrismaValueTooLongError,
} from "../src/index.js";
import {
  clientLayer,
  type Db,
  PrismaClientService,
  PrismaService,
  TestLayer,
} from "./db.js";

const uniqueEmail = (label: string) => `${label}-${crypto.randomUUID()}@test`;

const findUser = (email: string) =>
  PrismaService.use((prisma) =>
    prisma.query((db) => db.orm.public.User.where({ email }).first()),
  );

const createUser = (email: string, name = "Ada") =>
  PrismaService.use((prisma) =>
    prisma.query((db) => db.orm.public.User.create({ email, name })),
  );

// The transaction a statement runs in, as PostgreSQL numbers it.
const currentTxid = PrismaService.use((prisma) =>
  prisma.query((db) =>
    db.query(
      db.raw.sql`SELECT txid_current()::text AS id`
        .returnsRow({ id: "pg/text@1" })
        .build(),
    ),
  ),
);

const isolationLevel = PrismaService.use((prisma) =>
  prisma.query((db) =>
    db.query(
      db.raw.sql`SELECT current_setting('transaction_isolation') AS level`
        .returnsRow({ level: "pg/text@1" })
        .build(),
    ),
  ),
);

class Boom extends Data.TaggedError("Boom")<{ readonly reason: string }> {}

layer(TestLayer, { excludeTestServices: true })("PrismaService", (it) => {
  describe("query", () => {
    it.effect("returns the result of the Prisma query", () =>
      Effect.gen(function* () {
        const prisma = yield* PrismaService;
        const email = uniqueEmail("query");

        const created = yield* prisma.query((db) =>
          db.orm.public.User.create({
            email,
            name: "Ada",
            posts: (posts) => posts.create([{ title: "First" }]),
          }),
        );
        const found = yield* prisma.query((db) =>
          db.orm.public.User.where({ email }).include("posts").first(),
        );

        expect(found).toMatchObject({
          id: created.id,
          email,
          name: "Ada",
          score: 0,
          posts: [{ title: "First", authorId: created.id }],
        });
      }),
    );

    it.effect("dies on an error that is not a database error", () =>
      Effect.gen(function* () {
        const prisma = yield* PrismaService;

        const exit = yield* Effect.exit(
          prisma.query((db) =>
            db.query(
              db.raw.sql`SELEC 1 AS one`
                .returnsRow({ one: "pg/int4@1" })
                .build(),
            ),
          ),
        );

        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.hasDies(exit.cause)).toBe(true);
          expect(Cause.hasFails(exit.cause)).toBe(false);
        }
      }),
    );
  });

  describe("errors", () => {
    const failureOf = <A>(
      effect: Effect.Effect<A, PrismaError, PrismaService>,
    ) => Effect.flip(effect);

    it.effect("unique violation: PrismaUniqueConstraintError", () =>
      Effect.gen(function* () {
        const email = uniqueEmail("unique");
        yield* createUser(email);

        const error = yield* failureOf(createUser(email, "Bob"));

        expect(error).toBeInstanceOf(PrismaUniqueConstraintError);
        expect(error).toMatchObject({
          _tag: "PrismaUniqueConstraintError",
          sqlState: "23505",
          constraint: "User_email_key",
          table: "User",
        });
      }),
    );

    it.effect("foreign key violation: PrismaForeignKeyConstraintError", () =>
      Effect.gen(function* () {
        const prisma = yield* PrismaService;

        const error = yield* failureOf(
          prisma.query((db) =>
            db.orm.public.Post.create({ title: "Orphan", authorId: -1 }),
          ),
        );

        expect(error).toBeInstanceOf(PrismaForeignKeyConstraintError);
        expect(error).toMatchObject({
          sqlState: "23503",
          constraint: "Post_authorId_fkey",
        });
      }),
    );

    it.effect(
      "deleting a referenced row: PrismaForeignKeyConstraintError",
      () =>
        Effect.gen(function* () {
          const prisma = yield* PrismaService;
          const user = yield* createUser(uniqueEmail("referenced"));
          yield* prisma.query((db) =>
            db.orm.public.Post.create({ title: "Kept", authorId: user.id }),
          );

          const error = yield* failureOf(
            prisma.query((db) =>
              db.orm.public.User.where({ id: user.id }).deleteFirst(),
            ),
          );

          expect(error).toBeInstanceOf(PrismaForeignKeyConstraintError);
          expect(error.sqlState).toBe("23503");
        }),
    );

    it.effect("no row for firstOrThrow: PrismaRecordNotFoundError", () =>
      Effect.gen(function* () {
        const prisma = yield* PrismaService;

        const error = yield* failureOf(
          prisma.query((db) =>
            db.orm.public.User.where({
              email: uniqueEmail("missing"),
            }).firstOrThrow(),
          ),
        );

        expect(error).toBeInstanceOf(PrismaRecordNotFoundError);
        expect((error.cause as { code: string }).code).toBe("RUNTIME.NO_ROWS");
      }),
    );

    it.effect(
      "nested connect to a missing row: PrismaRelatedRecordNotFoundError",
      () =>
        Effect.gen(function* () {
          const prisma = yield* PrismaService;

          const error = yield* failureOf(
            prisma.query((db) =>
              db.orm.public.Post.create({
                title: "Lost",
                author: (author) => author.connect({ id: -1 }),
              }),
            ),
          );

          expect(error).toBeInstanceOf(PrismaRelatedRecordNotFoundError);
        }),
    );

    it.effect("check constraint: PrismaDbConstraintError", () =>
      Effect.gen(function* () {
        const prisma = yield* PrismaService;

        const error = yield* failureOf(
          prisma.query((db) =>
            db.orm.public.User.create({
              email: uniqueEmail("check"),
              name: "Neg",
              score: -1,
            }),
          ),
        );

        expect(error).toBeInstanceOf(PrismaDbConstraintError);
        expect(error.sqlState).toBe("23514");
        expect(error.constraint).toMatch(/^user_score_not_negative/);
      }),
    );

    it.effect("value too long: PrismaValueTooLongError", () =>
      Effect.gen(function* () {
        const error = yield* failureOf(
          createUser(uniqueEmail("long"), "x".repeat(21)),
        );

        expect(error).toBeInstanceOf(PrismaValueTooLongError);
        expect(error.sqlState).toBe("22001");
      }),
    );

    it.effect("number out of range: PrismaValueOutOfRangeError", () =>
      Effect.gen(function* () {
        const prisma = yield* PrismaService;

        const error = yield* failureOf(
          prisma.query((db) =>
            db.orm.public.User.create({
              email: uniqueEmail("range"),
              name: "Old",
              age: 40_000,
            }),
          ),
        );

        expect(error).toBeInstanceOf(PrismaValueOutOfRangeError);
        expect(error.sqlState).toBe("22003");
      }),
    );

    it.effect(
      "null in a required column: PrismaMissingRequiredValueError",
      () =>
        Effect.gen(function* () {
          const prisma = yield* PrismaService;
          const email = uniqueEmail("null");

          const error = yield* failureOf(
            prisma.query((db) =>
              db.execute(
                db.raw
                  .sql`INSERT INTO "User" (email, name) VALUES (${email}, NULL)`
                  .affectedCount()
                  .build(),
              ),
            ),
          );

          expect(error).toBeInstanceOf(PrismaMissingRequiredValueError);
          expect(error).toMatchObject({ sqlState: "23502", column: "name" });
        }),
    );

    it.effect(
      "value the database cannot read: PrismaInputValidationError",
      () =>
        Effect.gen(function* () {
          const prisma = yield* PrismaService;

          const error = yield* failureOf(
            prisma.query((db) =>
              db.query(
                db.raw.sql`SELECT ${"not a number"}::int AS n`
                  .returnsRow({ n: "pg/int4@1" })
                  .build(),
              ),
            ),
          );

          expect(error).toBeInstanceOf(PrismaInputValidationError);
          expect(error.sqlState).toBe("22P02");
        }),
    );

    it.effect("value a codec refuses: PrismaInputValidationError", () =>
      Effect.gen(function* () {
        const prisma = yield* PrismaService;
        const email = uniqueEmail("encode");

        const error = yield* failureOf(
          prisma.query((db) =>
            db.orm.public.User.create({ email, name: "Big", views: 2 ** 60 }),
          ),
        );

        expect(error).toBeInstanceOf(PrismaInputValidationError);
        expect((error.cause as { code: string }).code).toBe(
          "RUNTIME.ENCODE_FAILED",
        );
        expect(yield* findUser(email)).toBeNull();
      }),
    );

    it.effect("unreachable database: PrismaConnectionError", () =>
      Effect.gen(function* () {
        const prisma = yield* PrismaService;

        const error = yield* failureOf(
          prisma.query((db) => db.orm.public.User.first()),
        );

        expect(error).toBeInstanceOf(PrismaConnectionError);
        expect((error.cause as { kind: string }).kind).toBe("sql_connection");
      }).pipe(
        Effect.provide(
          // fresh: the suite's layer memoizes PrismaService.layer.
          Layer.fresh(PrismaService.layer).pipe(
            Layer.provide(
              clientLayer(PrismaClientService, {
                url: "postgresql://nobody@127.0.0.1:1/none",
                poolOptions: { connectionTimeoutMillis: 2_000 },
              }),
            ),
          ),
        ),
      ),
    );

    it.effect(
      "deadlock between two transactions: PrismaTransactionConflictError",
      () =>
        Effect.gen(function* () {
          const prisma = yield* PrismaService;
          const a = yield* createUser(uniqueEmail("deadlock-a"));
          const b = yield* createUser(uniqueEmail("deadlock-b"));
          const firstLocked = yield* Deferred.make<true>();
          const secondLocked = yield* Deferred.make<true>();
          const setScore = (id: number, score: number) =>
            prisma.query((db) =>
              db.orm.public.User.where({ id }).updateFirst({ score }),
            );
          // Each transaction locks one row, then waits for the other's.
          const lockBoth = (
            first: number,
            second: number,
            mine: Deferred.Deferred<true>,
            theirs: Deferred.Deferred<true>,
          ) =>
            prisma.transaction(
              Effect.gen(function* () {
                yield* setScore(first, 1);
                yield* Deferred.succeed(mine, true);
                yield* Deferred.await(theirs);
                yield* setScore(second, 1);
              }),
            );

          const results = yield* Effect.all(
            [
              Effect.exit(lockBoth(a.id, b.id, firstLocked, secondLocked)),
              Effect.exit(lockBoth(b.id, a.id, secondLocked, firstLocked)),
            ],
            { concurrency: "unbounded" },
          );

          const [failure, ...otherFailures] = results.filter(Exit.isFailure);
          expect(otherFailures).toHaveLength(0);
          const error = failure && Cause.squash(failure.cause);
          expect(error).toBeInstanceOf(PrismaTransactionConflictError);
          expect((error as PrismaTransactionConflictError).sqlState).toBe(
            "40P01",
          );
        }),
    );
  });

  describe("transaction", () => {
    it.effect("commits when the effect succeeds", () =>
      Effect.gen(function* () {
        const prisma = yield* PrismaService;
        const first = uniqueEmail("commit-1");
        const second = uniqueEmail("commit-2");

        const result = yield* prisma.transaction(
          Effect.gen(function* () {
            yield* createUser(first);
            yield* createUser(second);
            return "done";
          }),
        );

        expect(result).toBe("done");
        expect(yield* findUser(first)).not.toBeNull();
        expect(yield* findUser(second)).not.toBeNull();
      }),
    );

    it.effect(
      "rolls back on a failure and returns the effect's own error",
      () =>
        Effect.gen(function* () {
          const prisma = yield* PrismaService;
          const email = uniqueEmail("rollback");

          const error = yield* Effect.flip(
            prisma.transaction(
              Effect.gen(function* () {
                yield* createUser(email);
                return yield* new Boom({ reason: "after the write" });
              }),
            ),
          );

          expect(error).toBeInstanceOf(Boom);
          expect(error).toMatchObject({ reason: "after the write" });
          expect(yield* findUser(email)).toBeNull();
        }),
    );

    it.effect("rolls back on a defect and keeps it a defect", () =>
      Effect.gen(function* () {
        const prisma = yield* PrismaService;
        const email = uniqueEmail("defect");

        const exit = yield* Effect.exit(
          prisma.transaction(
            Effect.gen(function* () {
              yield* createUser(email);
              return yield* Effect.die("kaboom");
            }),
          ),
        );

        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.hasDies(exit.cause)).toBe(true);
          expect(Cause.hasFails(exit.cause)).toBe(false);
          expect(Cause.squash(exit.cause)).toBe("kaboom");
        }
        expect(yield* findUser(email)).toBeNull();
      }),
    );

    it.effect(
      "on interruption, rolls back and returns only once the row lock is released",
      () =>
        Effect.gen(function* () {
          const prisma = yield* PrismaService;
          const user = yield* createUser(uniqueEmail("interrupt"));
          const written = yield* Deferred.make<true>();

          const fiber = yield* Effect.forkChild(
            prisma.transaction(
              Effect.gen(function* () {
                yield* prisma.query((db) =>
                  db.orm.public.User.where({ id: user.id }).updateFirst({
                    score: 7,
                  }),
                );
                yield* Deferred.succeed(written, true);
                // Still running when the interrupt comes, so the rollback
                // waits for it.
                yield* prisma.query((db) =>
                  db.query(
                    db.raw.sql`SELECT pg_sleep(0.5)::text AS slept`
                      .returnsRow({ slept: "pg/text@1" })
                      .build(),
                  ),
                );
              }),
            ),
          );
          yield* Deferred.await(written);
          yield* Effect.sleep("50 millis");
          yield* Fiber.interrupt(fiber);

          // NOWAIT fails at once (as a defect) while another transaction still
          // holds the row lock.
          const locked = yield* prisma.transaction(
            prisma.query((db) =>
              db.query(
                db.raw
                  .sql`SELECT score FROM "User" WHERE id = ${user.id} FOR UPDATE NOWAIT`
                  .returnsRow({ score: "pg/int4@1" })
                  .build(),
              ),
            ),
          );
          expect(locked).toEqual([{ score: 0 }]);
        }),
    );

    it.effect("passes the isolation level to the database", () =>
      Effect.gen(function* () {
        const prisma = yield* PrismaService;

        const serializable = yield* prisma.transaction(isolationLevel, {
          isolationLevel: "Serializable",
        });
        const byDefault = yield* prisma.transaction(isolationLevel);

        expect(serializable).toEqual([{ level: "serializable" }]);
        expect(byDefault).toEqual([{ level: "read committed" }]);
      }),
    );

    it.effect(
      "fails with PrismaTransactionConflictError when RepeatableRead loses a concurrent update",
      () =>
        Effect.gen(function* () {
          const prisma = yield* PrismaService;
          const user = yield* createUser(uniqueEmail("conflict"));
          const read = yield* Deferred.make<true>();
          const updatedElsewhere = yield* Deferred.make<true>();
          const setScore = (score: number) =>
            prisma.query((db) =>
              db.orm.public.User.where({ id: user.id }).updateFirst({ score }),
            );

          const fiber = yield* Effect.forkChild(
            prisma.transaction(
              Effect.gen(function* () {
                yield* findUser(user.email);
                yield* Deferred.succeed(read, true);
                yield* Deferred.await(updatedElsewhere);
                yield* setScore(1);
              }),
              { isolationLevel: "RepeatableRead" },
            ),
          );
          yield* Deferred.await(read);
          yield* setScore(2);
          yield* Deferred.succeed(updatedElsewhere, true);

          const error = yield* Effect.flip(Fiber.join(fiber));
          expect(error).toBeInstanceOf(PrismaTransactionConflictError);
          expect(error.sqlState).toBe("40001");
          expect((yield* findUser(user.email))?.score).toBe(2);
        }),
    );

    it.effect(
      "fails with PrismaTransactionTimeoutError, rolls back and interrupts the effect",
      () =>
        Effect.gen(function* () {
          const prisma = yield* PrismaService;
          const email = uniqueEmail("timeout");
          const interrupted = yield* Deferred.make<true>();

          const error = yield* Effect.flip(
            prisma.transaction(
              Effect.gen(function* () {
                yield* createUser(email);
                yield* Effect.sleep("5 seconds");
              }).pipe(
                Effect.onInterrupt(() => Deferred.succeed(interrupted, true)),
              ),
              { timeout: 200 },
            ),
          );

          expect(error).toBeInstanceOf(PrismaTransactionTimeoutError);
          yield* Deferred.await(interrupted).pipe(Effect.timeout("2 seconds"));
          expect(yield* findUser(email)).toBeNull();
        }),
    );

    it.effect("maps a failed commit to the database error behind it", () =>
      Effect.gen(function* () {
        const prisma = yield* PrismaService;
        // A deferred foreign key is only checked at COMMIT.
        yield* prisma.query((db) =>
          db.execute(
            db.raw
              .sql`CREATE TABLE IF NOT EXISTS "Ledger" ("userId" integer NOT NULL REFERENCES "User"(id) DEFERRABLE INITIALLY DEFERRED)`
              .affectedCount()
              .build(),
          ),
        );
        const email = uniqueEmail("commit-fails");

        const error = yield* Effect.flip(
          prisma.transaction(
            Effect.gen(function* () {
              yield* createUser(email);
              yield* prisma.query((db) =>
                db.execute(
                  db.raw.sql`INSERT INTO "Ledger" ("userId") VALUES (-1)`
                    .affectedCount()
                    .build(),
                ),
              );
            }),
          ),
        );

        expect(error).toBeInstanceOf(PrismaForeignKeyConstraintError);
        expect(error.sqlState).toBe("23503");
        expect((error.cause as { code: string }).code).toBe(
          "RUNTIME.TRANSACTION_COMMIT_FAILED",
        );
        expect(yield* findUser(email)).toBeNull();
      }),
    );

    it.effect(
      "fails with a caught database error that aborted the transaction",
      () =>
        Effect.gen(function* () {
          const prisma = yield* PrismaService;
          const taken = uniqueEmail("taken");
          const fresh = uniqueEmail("fresh");
          yield* createUser(taken);

          // PostgreSQL aborts the transaction at the unique violation, even
          // though the effect catches it, and turns COMMIT into ROLLBACK.
          const error = yield* Effect.flip(
            prisma.transaction(
              Effect.gen(function* () {
                yield* createUser(fresh);
                yield* createUser(taken).pipe(
                  Effect.catchTag(
                    "PrismaUniqueConstraintError",
                    () => Effect.void,
                  ),
                );
                return "ok";
              }),
            ),
          );

          expect(error).toBeInstanceOf(PrismaUniqueConstraintError);
          expect(yield* findUser(fresh)).toBeNull();
        }),
    );

    it.effect(
      "fails a later query of the aborted transaction with the caught error",
      () =>
        Effect.gen(function* () {
          const prisma = yield* PrismaService;
          const taken = uniqueEmail("taken-later");
          yield* createUser(taken);

          // The second create reaches an aborted transaction (25P02); it
          // fails with the error that aborted it.
          const error = yield* Effect.flip(
            prisma.transaction(
              Effect.gen(function* () {
                yield* createUser(taken).pipe(
                  Effect.catchTag(
                    "PrismaUniqueConstraintError",
                    () => Effect.void,
                  ),
                );
                yield* createUser(uniqueEmail("after"));
                return "ok";
              }),
            ),
          );

          expect(error).toBeInstanceOf(PrismaUniqueConstraintError);
          expect(error.sqlState).toBe("23505");
        }),
    );

    it.effect(
      "commits after a caught error that rolled back only a nested write's savepoint",
      () =>
        Effect.gen(function* () {
          const prisma = yield* PrismaService;
          const taken = uniqueEmail("taken-nested");
          const fresh = uniqueEmail("fresh-nested");
          yield* createUser(taken);

          const result = yield* prisma.transaction(
            Effect.gen(function* () {
              yield* createUser(fresh);
              // A create with a nested relation runs in a savepoint, so its
              // failure leaves the transaction usable.
              yield* prisma
                .query((db) =>
                  db.orm.public.User.create({
                    email: taken,
                    name: "Dup",
                    posts: (posts) => posts.create([{ title: "Lost" }]),
                  }),
                )
                .pipe(
                  Effect.catchTag(
                    "PrismaUniqueConstraintError",
                    () => Effect.void,
                  ),
                );
              return "ok";
            }),
          );

          expect(result).toBe("ok");
          expect(yield* findUser(fresh)).not.toBeNull();
        }),
    );

    it.effect("a nested transaction joins the outer one", () =>
      Effect.gen(function* () {
        const prisma = yield* PrismaService;

        const [outer, inner] = yield* prisma.transaction(
          Effect.all([
            currentTxid,
            prisma.transaction(currentTxid, { isolationLevel: "Serializable" }),
          ]),
        );
        const separate = yield* prisma.transaction(currentTxid);

        expect(inner).toEqual(outer);
        expect(separate).not.toEqual(outer);
      }),
    );

    it.effect("a failure after a nested transaction rolls back both", () =>
      Effect.gen(function* () {
        const prisma = yield* PrismaService;
        const outerEmail = uniqueEmail("outer");
        const innerEmail = uniqueEmail("inner");

        const error = yield* Effect.flip(
          prisma.transaction(
            Effect.gen(function* () {
              yield* createUser(outerEmail);
              yield* prisma.transaction(createUser(innerEmail));
              return yield* new Boom({
                reason: "after the nested transaction",
              });
            }),
          ),
        );

        expect(error).toBeInstanceOf(Boom);
        expect(yield* findUser(outerEmail)).toBeNull();
        expect(yield* findUser(innerEmail)).toBeNull();
      }),
    );

    it.effect("runs concurrent queries of one transaction one at a time", () =>
      Effect.gen(function* () {
        const prisma = yield* PrismaService;
        const email = uniqueEmail("concurrent");

        // A create with a nested relation runs in a savepoint; Prisma refuses
        // any other statement on the transaction while it is open.
        const [created, ...reads] = yield* prisma.transaction(
          Effect.all(
            [
              prisma.query((db) =>
                db.orm.public.User.create({
                  email,
                  name: "Many",
                  posts: (posts) =>
                    posts.create([{ title: "One" }, { title: "Two" }]),
                }),
              ),
              findUser(email),
              findUser(email),
              findUser(email),
            ],
            { concurrency: "unbounded" },
          ),
        );

        expect(created.email).toBe(email);
        expect(reads).toHaveLength(3);
        const posts = yield* prisma.query((db) =>
          db.orm.public.Post.where({ authorId: created.id }).all(),
        );
        expect(posts).toHaveLength(2);
      }),
    );

    it.effect("queries of a service over another client stay outside it", () =>
      Effect.gen(function* () {
        class OtherClient extends Context.Service<OtherClient, Db>()(
          "OtherClient",
        ) {}
        const Other = Context.Service<PrismaServiceShape<Db>>("Other");
        const prisma = yield* PrismaService;
        const email = uniqueEmail("other-client");

        const [insideSees, otherSees] = yield* prisma
          .transaction(
            Effect.gen(function* () {
              const other = yield* Other;
              yield* createUser(email);
              return [
                yield* findUser(email),
                yield* other.query((db) =>
                  db.orm.public.User.where({ email }).first(),
                ),
              ] as const;
            }),
          )
          .pipe(
            Effect.provide(
              Layer.effect(Other, makePrismaService(OtherClient)).pipe(
                Layer.provide(clientLayer(OtherClient)),
              ),
            ),
          );

        expect(insideSees?.email).toBe(email);
        expect(otherSees).toBeNull();
      }),
    );
  });
});
