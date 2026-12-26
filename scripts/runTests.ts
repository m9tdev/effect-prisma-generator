// Runs the test suite against a throwaway PostgreSQL database:
//
//   TEST_POSTGRES_URL=postgresql://postgres:postgres@localhost:5432/postgres npm test
//
// TEST_POSTGRES_URL names a server and a user that may create databases. The
// script builds the package, emits the test contract, creates a database with
// a unique name, creates its tables with `prisma db init`, type-checks the
// tests, runs vitest, and drops the database again (pass --keep-db to keep it).
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Console, Effect } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import pg from "pg";

const run = (
  cwd: string,
  cmd: string,
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
) =>
  Effect.gen(function* () {
    yield* Console.log(cmd, ...args);
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const exitCode = yield* spawner.exitCode(
      ChildProcess.make(cmd, args, {
        cwd,
        env,
        extendEnv: true,
        stdout: "inherit",
        stderr: "inherit",
      }),
    );
    if (exitCode !== 0) {
      return yield* Effect.fail(
        new Error(`${cmd} ${args.join(" ")} failed with exit code ${exitCode}`),
      );
    }
  });

// Runs one statement on the server's maintenance connection.
const admin = (serverUrl: string, sql: string) =>
  Effect.acquireUseRelease(
    Effect.tryPromise(async () => {
      const client = new pg.Client({ connectionString: serverUrl });
      await client.connect();
      return client;
    }),
    (client) => Effect.tryPromise(() => client.query(sql)),
    (client) => Effect.promise(() => client.end()),
  );

// The test run sends no CLI telemetry and skips the agent-skills notice.
const prismaEnv = { PRISMA_DISABLE_TELEMETRY: "1", PRISMA_SKILLS_CHECK: "0" };

const program = Effect.gen(function* () {
  const serverUrl = process.env["TEST_POSTGRES_URL"];
  if (serverUrl === undefined || serverUrl === "") {
    return yield* Effect.fail(
      new Error(
        "Set TEST_POSTGRES_URL to a PostgreSQL server where the user may create databases, " +
          "for example postgresql://postgres:postgres@localhost:5432/postgres",
      ),
    );
  }
  const keepDb = process.argv.includes("--keep-db");

  yield* run(".", "npm", ["run", "build"]);
  yield* run("./tests", "prisma", ["contract", "emit"], prismaEnv);

  const name = `effect_prisma_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const url = new URL(serverUrl);
  url.pathname = `/${name}`;
  const databaseUrl = url.toString();

  yield* Effect.acquireUseRelease(
    admin(serverUrl, `CREATE DATABASE "${name}"`).pipe(
      Effect.tap(() => Console.log(`created database ${name}`)),
    ),
    () =>
      Effect.gen(function* () {
        yield* run(
          "./tests",
          "prisma",
          ["db", "init", "--db", databaseUrl, "--no-advance-ref"],
          prismaEnv,
        );
        yield* run("./tests", "tsc", ["-p", "."]);
        yield* run("./tests", "vitest", ["run"], {
          TEST_DATABASE_URL: databaseUrl,
        });
      }),
    () =>
      keepDb
        ? Console.log(`kept database ${name}`)
        : admin(
            serverUrl,
            `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
          ).pipe(
            Effect.tap(() => Console.log(`dropped database ${name}`)),
            Effect.orDie,
          ),
  );
});

NodeRuntime.runMain(
  Effect.scoped(program).pipe(Effect.provide(NodeServices.layer)),
);
