// The test app: a Prisma 8 client over tests/prisma/contract.prisma and the
// two services an app declares, as the README shows.
import postgres, {
  type PostgresOptionsBase,
} from "@prisma/orm-postgres/runtime";
import { contractFromJson } from "@prisma/orm-postgres/static";
import { Context, Effect, Layer } from "effect";

import { makePrismaService, type PrismaServiceShape } from "../src/index.js";
import type { Contract } from "./prisma/generated/contract.d.js";
import contractJson from "./prisma/generated/contract.json" with { type: "json" };

const databaseUrl = process.env["TEST_DATABASE_URL"];
if (databaseUrl === undefined) {
  throw new Error(
    "TEST_DATABASE_URL is not set: run the tests with `npm test`, which creates the test database.",
  );
}
export const url: string = databaseUrl;

export const contract = contractFromJson<Contract>(contractJson);

export const makeDb = (options: PostgresOptionsBase & { url?: string } = {}) =>
  postgres({ contract, url, ...options });

export type Db = ReturnType<typeof makeDb>;

export class PrismaClientService extends Context.Service<
  PrismaClientService,
  Db
>()("PrismaClientService") {}

export class PrismaService extends Context.Service<
  PrismaService,
  PrismaServiceShape<Db>
>()("PrismaService", { make: makePrismaService(PrismaClientService) }) {
  static readonly layer = Layer.effect(this, this.make);
}

/** A client that is closed when the layer is released. */
export const clientLayer = <I>(
  tag: Context.Key<I, Db>,
  options?: Parameters<typeof makeDb>[0],
) =>
  Layer.effect(
    tag,
    Effect.acquireRelease(
      Effect.sync(() => makeDb(options)),
      (db) => Effect.promise(() => db.close()),
    ),
  );

export const TestLayer = PrismaService.layer.pipe(
  Layer.provideMerge(clientLayer(PrismaClientService)),
);
