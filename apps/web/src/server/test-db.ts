// A fresh in-memory database for tests: one PGlite per test file, emptied before each test.

import { afterAll, beforeAll, beforeEach } from "vitest";
import type { Role } from "@/lib/types";
import { migrate, openPglite, type Db } from "./db/db";
import { Store, type User } from "./db/store";
import { SEED_PRESETS } from "./seed-presets";

export function useTestDb() {
  const ctx = {} as { db: Db; store: Store };
  beforeAll(async () => {
    ctx.db = await openPglite();
    await migrate(ctx.db);
    ctx.store = new Store(ctx.db);
  });
  beforeEach(async () => {
    await ctx.db.query("truncate users, sessions, presets, audit, approvals, alarms, state_changes, telemetry cascade");
    await ctx.store.seedPresets(SEED_PRESETS);
  });
  afterAll(() => ctx.db?.close());
  return ctx;
}

/** A user with a throwaway password hash (tests that sign in use Auth instead). */
export function makeUser(store: Store, username: string, role: Role, licensed = true, name = username): Promise<User> {
  return store.createUser({ username, name, callsign: "", role, licensed, password_hash: "scrypt$1$1$1$x$x" });
}
