import { defineConfig } from "@prisma/orm-postgres/config";
import { definePrismaConfig } from "prisma/config";

// The test database is created and dropped by scripts/runTests.ts, which
// passes its URL with --db; emitting the contract needs no database.
export default definePrismaConfig({
  parent: false,
  orm: defineConfig({
    contract: "./prisma/contract.prisma",
    output: "./prisma/generated",
  }),
});
