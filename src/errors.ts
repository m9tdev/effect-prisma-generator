import { Data } from "effect";

/**
 * What every Prisma error carries.
 *
 * `cause` is the error Prisma threw, unchanged. The other fields come from the
 * database error behind it, when there is one: Prisma 8 reports a PostgreSQL
 * error with its SQLSTATE code (`23505`, ...) and, for constraint errors, the
 * constraint, table and column it names.
 */
export interface PrismaErrorFields {
  readonly cause: unknown;
  readonly message: string;
  readonly sqlState?: string | undefined;
  readonly constraint?: string | undefined;
  readonly table?: string | undefined;
  readonly column?: string | undefined;
}

/** A unique constraint was violated (SQLSTATE `23505`). */
export class PrismaUniqueConstraintError extends Data.TaggedError(
  "PrismaUniqueConstraintError",
)<PrismaErrorFields> {}

/** A foreign key constraint was violated (SQLSTATE `23503` or `23001`). */
export class PrismaForeignKeyConstraintError extends Data.TaggedError(
  "PrismaForeignKeyConstraintError",
)<PrismaErrorFields> {}

/** `firstOrThrow()` found no row (`RUNTIME.NO_ROWS`). */
export class PrismaRecordNotFoundError extends Data.TaggedError(
  "PrismaRecordNotFoundError",
)<PrismaErrorFields> {}

/** A nested `connect()` or `disconnect()` found no related row (`ORM.RELATION_ROW_MISSING`). */
export class PrismaRelatedRecordNotFoundError extends Data.TaggedError(
  "PrismaRelatedRecordNotFoundError",
)<PrismaErrorFields> {}

/** A serialization failure or deadlock (SQLSTATE `40001` or `40P01`); retrying the transaction can succeed. */
export class PrismaTransactionConflictError extends Data.TaggedError(
  "PrismaTransactionConflictError",
)<PrismaErrorFields> {}

/** A transaction ran past its `timeout` and was rolled back (`RUNTIME.TRANSACTION_TIMEOUT`). */
export class PrismaTransactionTimeoutError extends Data.TaggedError(
  "PrismaTransactionTimeoutError",
)<PrismaErrorFields> {}

/** A value is too long for its column (SQLSTATE `22001`). */
export class PrismaValueTooLongError extends Data.TaggedError(
  "PrismaValueTooLongError",
)<PrismaErrorFields> {}

/** A number is out of range for its column (SQLSTATE `22003`). */
export class PrismaValueOutOfRangeError extends Data.TaggedError(
  "PrismaValueOutOfRangeError",
)<PrismaErrorFields> {}

/** A check or exclusion constraint was violated (SQLSTATE `23514`, `23P01` or `23000`). */
export class PrismaDbConstraintError extends Data.TaggedError(
  "PrismaDbConstraintError",
)<PrismaErrorFields> {}

/** A not-null constraint was violated (SQLSTATE `23502`). */
export class PrismaMissingRequiredValueError extends Data.TaggedError(
  "PrismaMissingRequiredValueError",
)<PrismaErrorFields> {}

/**
 * A value was refused: a codec could not encode it (`RUNTIME.ENCODE_FAILED`),
 * or the database could not read it as its column's type (SQLSTATE `22P02`,
 * `22007`, `22008`, `22021` or `22023`).
 */
export class PrismaInputValidationError extends Data.TaggedError(
  "PrismaInputValidationError",
)<PrismaErrorFields> {}

/**
 * The database could not be reached or the connection was lost: a driver
 * connection error (including a full pool), SQLSTATE class `08`, `53300` (too
 * many connections), or `DRIVER.CONNECTION_FAILED` / `DRIVER.NOT_CONNECTED`.
 */
export class PrismaConnectionError extends Data.TaggedError(
  "PrismaConnectionError",
)<PrismaErrorFields> {}

/** Every error a query or transaction of this package can fail with. */
export type PrismaError =
  | PrismaUniqueConstraintError
  | PrismaForeignKeyConstraintError
  | PrismaRecordNotFoundError
  | PrismaRelatedRecordNotFoundError
  | PrismaTransactionConflictError
  | PrismaTransactionTimeoutError
  | PrismaValueTooLongError
  | PrismaValueOutOfRangeError
  | PrismaDbConstraintError
  | PrismaMissingRequiredValueError
  | PrismaInputValidationError
  | PrismaConnectionError;

type ErrorClass = new (fields: PrismaErrorFields) => PrismaError;

const bySqlState: Record<string, ErrorClass> = {
  "23505": PrismaUniqueConstraintError,
  "23503": PrismaForeignKeyConstraintError,
  "23001": PrismaForeignKeyConstraintError,
  "23502": PrismaMissingRequiredValueError,
  "23514": PrismaDbConstraintError,
  "23P01": PrismaDbConstraintError,
  "23000": PrismaDbConstraintError,
  "22001": PrismaValueTooLongError,
  "22003": PrismaValueOutOfRangeError,
  "22P02": PrismaInputValidationError,
  "22007": PrismaInputValidationError,
  "22008": PrismaInputValidationError,
  "22021": PrismaInputValidationError,
  "22023": PrismaInputValidationError,
  "40001": PrismaTransactionConflictError,
  "40P01": PrismaTransactionConflictError,
  "53300": PrismaConnectionError,
};

const byCode: Record<string, ErrorClass> = {
  "RUNTIME.NO_ROWS": PrismaRecordNotFoundError,
  "RUNTIME.TRANSACTION_TIMEOUT": PrismaTransactionTimeoutError,
  "RUNTIME.ENCODE_FAILED": PrismaInputValidationError,
  "ORM.RELATION_ROW_MISSING": PrismaRelatedRecordNotFoundError,
  "DRIVER.CONNECTION_FAILED": PrismaConnectionError,
  "DRIVER.NOT_CONNECTED": PrismaConnectionError,
};

// The error Prisma 8 throws for a database error is a `SqlQueryError` (kind
// "sql_query") or `SqlConnectionError` (kind "sql_connection") from
// @prisma/orm-family-sql. Those classes are not exported by
// @prisma/orm-postgres, so they are recognised by their `kind`, the same check
// their own `is()` makes.
interface DriverError {
  readonly kind: "sql_query" | "sql_connection";
  readonly message: string;
  readonly sqlState?: string | undefined;
  readonly constraint?: string | undefined;
  readonly table?: string | undefined;
  readonly column?: string | undefined;
}

const isObject = (u: unknown): u is Record<string, unknown> =>
  typeof u === "object" && u !== null;

const isDriverError = (u: unknown): u is DriverError =>
  isObject(u) &&
  Object.hasOwn(u, "kind") &&
  (u["kind"] === "sql_query" || u["kind"] === "sql_connection");

/** A database error a statement failed with (not a connection error). @internal */
export const isQueryError = (u: unknown): u is DriverError =>
  isDriverError(u) && u.kind === "sql_query";

const codeOf = (u: unknown): string | undefined =>
  isObject(u) && typeof u["code"] === "string" ? u["code"] : undefined;

const messageOf = (u: unknown): string =>
  isObject(u) && typeof u["message"] === "string" ? u["message"] : String(u);

/**
 * Maps an error Prisma 8 threw to a {@link PrismaError}, or `undefined` when
 * it is none of them (a bug, such as an invalid argument, which the service
 * turns into a defect).
 */
export const toPrismaError = (error: unknown): PrismaError | undefined => {
  // A failed COMMIT is reported as RUNTIME.TRANSACTION_COMMIT_FAILED, with the
  // database error (a serialization failure, a deferred constraint) as cause.
  const source =
    codeOf(error) === "RUNTIME.TRANSACTION_COMMIT_FAILED" && isObject(error)
      ? error["cause"]
      : error;

  if (isDriverError(source)) {
    const sqlState = source.sqlState;
    const ErrorClass =
      source.kind === "sql_connection" || sqlState?.startsWith("08")
        ? PrismaConnectionError
        : sqlState !== undefined
          ? bySqlState[sqlState]
          : undefined;
    return ErrorClass === undefined
      ? undefined
      : new ErrorClass({
          cause: error,
          message: source.message,
          sqlState,
          constraint: source.constraint,
          table: source.table,
          column: source.column,
        });
  }

  const code = codeOf(source);
  const ErrorClass = code === undefined ? undefined : byCode[code];
  return ErrorClass === undefined
    ? undefined
    : new ErrorClass({ cause: error, message: messageOf(source) });
};
