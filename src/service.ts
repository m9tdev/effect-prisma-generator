import type {
  PostgresClient,
  PostgresQueryMembers,
  PostgresTransactionContext,
  PostgresTransactionOptions,
} from "@prisma/orm-postgres/runtime";
import { Context, Effect, Exit, Option, Semaphore } from "effect";

import { isQueryError, type PrismaError, toPrismaError } from "./errors.js";

/** A Prisma 8 PostgreSQL client, as `postgres({ contract, ... })` returns it. */
// oxlint-disable-next-line typescript/no-explicit-any -- any contract, any collections
export type AnyPrismaClient = PostgresClient<any, any>;

type ClientParts<Db> =
  Db extends PostgresClient<infer C, infer Col>
    ? { readonly contract: C; readonly collections: Col }
    : never;

/**
 * What a {@link PrismaServiceShape.query} callback gets: the client outside a
 * transaction, the transaction inside one. It has the query members both
 * share (`orm`, `sql`, `raw`, `query`, `execute`, `prepare`, ...), and no
 * `transaction`: use the service's `transaction` instead.
 */
export type PrismaQueryClient<Db extends AnyPrismaClient> =
  PostgresQueryMembers<
    ClientParts<Db>["contract"],
    ClientParts<Db>["collections"]
  >;

/** The transaction of a client, as `db.transaction(async (tx) => ...)` passes it. */
export type PrismaTransactionClient<Db extends AnyPrismaClient> =
  PostgresTransactionContext<
    ClientParts<Db>["contract"],
    ClientParts<Db>["collections"]
  >;

/**
 * Options of a transaction: `isolationLevel` (`"ReadCommitted"`,
 * `"RepeatableRead"`, `"Serializable"`, ...) and `timeout` in milliseconds
 * (`null` turns off the client's default). Prisma 8 has no `maxWait`.
 */
export type TransactionOptions = PostgresTransactionOptions;

export interface PrismaServiceShape<Db extends AnyPrismaClient> {
  /**
   * Runs a Prisma 8 query and returns its result as an Effect. Inside
   * {@link PrismaServiceShape.transaction} the callback gets the transaction,
   * so the query is part of it; elsewhere it gets the client.
   *
   * Queries of one transaction run one at a time, as Prisma 8 requires, also
   * when the effect starts them concurrently.
   *
   * A database error fails with a {@link PrismaError}; any other error (an
   * invalid argument, for example) is a defect.
   *
   * @example
   * ```ts
   * const users = yield* prisma.query((db) =>
   *   db.orm.public.User.where({ active: true }).select("id", "email").all(),
   * );
   * ```
   */
  readonly query: <A>(
    f: (client: PrismaQueryClient<Db>) => PromiseLike<A>,
  ) => Effect.Effect<A, PrismaError>;

  /**
   * Runs `effect` in a database transaction: every `query` it makes runs in
   * the transaction, which commits when the effect succeeds and rolls back
   * when it fails, dies or is interrupted. The effect's own error comes back
   * unchanged; a failed commit, a timeout or a lost connection fail with a
   * {@link PrismaError}.
   *
   * PostgreSQL aborts the whole transaction at a database error, even when
   * the effect catches it and goes on; such a transaction then fails with
   * that error instead of committing. A failed write with nested relations
   * rolls back only its own savepoint, so catching it is safe.
   *
   * A `transaction` inside another one joins the outer transaction (its
   * options are ignored), with no savepoint of its own: a failure that leaves
   * the outer effect rolls back all of it, and when the outer effect catches
   * a nested transaction's failure, the nested writes stay and commit with
   * the outer transaction.
   */
  readonly transaction: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    options?: TransactionOptions,
  ) => Effect.Effect<A, E | PrismaError, R>;
}

interface CurrentTransaction {
  readonly client: unknown;
  readonly lock: Semaphore.Semaphore;
  // The first database error a query of the transaction failed with.
  failed?: unknown;
}

// Thrown out of the transaction callback to make Prisma roll back; the
// effect's own exit is what the caller gets.
const rollback: unique symbol = Symbol("effect-prisma-generator/rollback");

const fromPrismaError = (error: unknown): Effect.Effect<never, PrismaError> => {
  const mapped = toPrismaError(error);
  return mapped === undefined ? Effect.die(error) : Effect.fail(mapped);
};

const run = <C, A>(
  f: (client: C) => PromiseLike<A>,
  client: C,
  current?: CurrentTransaction,
): Effect.Effect<A, PrismaError> =>
  Effect.tryPromise({
    try: () => f(client),
    catch: (error) => {
      if (current && isQueryError(error)) {
        // A later statement of a transaction that PostgreSQL aborted fails
        // with 25P02; report the error that aborted it instead.
        if (current.failed !== undefined && error.sqlState === "25P02") {
          return current.failed;
        }
        current.failed ??= error;
      }
      return error;
    },
  }).pipe(Effect.catch(fromPrismaError));

/**
 * Builds the {@link PrismaServiceShape} over the Prisma 8 client that the
 * `client` service holds (`postgres({ contract, ... })`).
 *
 * The transaction in progress belongs to the client service: services built
 * over the same client service share it, and a service over another client
 * service (another database) runs its queries outside it.
 *
 * @example
 * ```ts
 * class PrismaClientService extends Context.Service<
 *   PrismaClientService,
 *   typeof db
 * >()("PrismaClientService") {}
 *
 * class PrismaService extends Context.Service<
 *   PrismaService,
 *   PrismaServiceShape<typeof db>
 * >()("PrismaService", { make: makePrismaService(PrismaClientService) }) {
 *   static readonly layer = Layer.effect(this, this.make);
 * }
 * ```
 */
export const makePrismaService = <I, Db extends AnyPrismaClient>(
  client: Context.Key<I, Db>,
): Effect.Effect<PrismaServiceShape<Db>, never, I> =>
  Effect.map(client, (db): PrismaServiceShape<Db> => {
    const Current = Context.Service<CurrentTransaction>(
      `effect-prisma-generator/Transaction/${client.key}`,
    );

    const query = <A>(
      f: (client: PrismaQueryClient<Db>) => PromiseLike<A>,
    ): Effect.Effect<A, PrismaError> =>
      Effect.flatMap(Effect.serviceOption(Current), (current) =>
        Option.isSome(current)
          ? current.value.lock.withPermits(1)(
              run(
                f,
                current.value.client as PrismaQueryClient<Db>,
                current.value,
              ),
            )
          : run(f, db as PrismaQueryClient<Db>),
      );

    const begin = <A, E, R>(
      effect: Effect.Effect<A, E, R>,
      options: TransactionOptions | undefined,
    ): Effect.Effect<A, E | PrismaError, R> =>
      Effect.flatMap(Effect.context<R>(), (context) =>
        Effect.callback<A, E | PrismaError>((resume, signal) => {
          // The effect runs in a fiber of its own inside Prisma's transaction
          // callback. Interrupting the caller interrupts it, which rolls the
          // transaction back; when the transaction ends first (a timeout), it
          // is interrupted too.
          const inner = new AbortController();
          const abort = () => inner.abort();
          signal.addEventListener("abort", abort, { once: true });
          let exit: Exit.Exit<A, E> | undefined;
          let aborted: unknown;
          const settled = db
            .transaction(async (tx) => {
              const current: CurrentTransaction = {
                client: tx,
                lock: Semaphore.makeUnsafe(1),
              };
              exit = await Effect.runPromiseExitWith(context)(
                Effect.provideService(effect, Current, current),
                { signal: inner.signal },
              );
              if (Exit.isFailure(exit)) throw rollback;
              // PostgreSQL aborts the whole transaction at a database error,
              // even one the effect caught, and then turns COMMIT into a
              // silent ROLLBACK. (A failed nested write only rolls back its
              // own savepoint.) After such an error, check before committing.
              if (current.failed !== undefined) {
                await tx
                  .execute(tx.raw.sql`SELECT 1`.affectedCount().build())
                  .catch((error: unknown) => {
                    if (!isQueryError(error) || error.sqlState !== "25P02") {
                      throw error;
                    }
                    aborted = current.failed;
                    throw rollback;
                  });
              }
              return exit.value;
            }, options)
            .then(
              (value: A) => resume(Effect.succeed(value)),
              (error: unknown) =>
                resume(
                  exit !== undefined && Exit.isFailure(exit)
                    ? exit
                    : fromPrismaError(aborted ?? error),
                ),
            )
            .finally(() => {
              signal.removeEventListener("abort", abort);
              inner.abort();
            });
          // When the caller is interrupted, wait for the rollback to finish.
          return Effect.promise(() => settled);
        }),
      );

    const transaction = <A, E, R>(
      effect: Effect.Effect<A, E, R>,
      options?: TransactionOptions,
    ): Effect.Effect<A, E | PrismaError, R> =>
      Effect.flatMap(Effect.serviceOption(Current), (current) =>
        Option.isSome(current) ? effect : begin(effect, options),
      );

    return { query, transaction };
  });
