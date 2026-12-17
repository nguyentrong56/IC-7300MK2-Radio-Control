import { describe, expect, it } from "vitest";
import { Accounts } from "./accounts";
import { Auth, hashPassword, verifyPassword } from "./auth";
import { useTestDb } from "./test-db";

const t = useTestDb();
const PW = "correct horse battery";

describe("passwords", () => {
  it("hashes with a salt and verifies", async () => {
    const a = await hashPassword(PW);
    expect(a).toMatch(/^scrypt\$16384\$8\$1\$/);
    expect(a).not.toBe(await hashPassword(PW));
    expect(await verifyPassword(PW, a)).toBe(true);
    expect(await verifyPassword("wrong", a)).toBe(false);
    expect(await verifyPassword(PW, "garbage")).toBe(false);
  });
});

describe("Auth", () => {
  it("sets up the first admin once, then signs in", async () => {
    const auth = new Auth(t.store);
    expect(await auth.needsSetup()).toBe(true);
    await expect(auth.setup({ username: "a", name: "A", callsign: "", password: PW }, "")).rejects.toThrow("Usernames");
    await expect(auth.setup({ username: "alex", name: "Alex", callsign: "", password: "short" }, "")).rejects.toThrow("at least 10");
    const { user, token } = await auth.setup({ username: "alex", name: "Alex", callsign: "w1aw", password: PW }, "test");
    expect(user).toMatchObject({ role: "admin", licensed: true, callsign: "W1AW" });
    expect(await auth.needsSetup()).toBe(false);
    await expect(auth.setup({ username: "eve", name: "Eve", callsign: "", password: PW }, "")).rejects.toThrow("already set up");

    expect((await auth.resolve(token))?.user.id).toBe(user.id);
    const rows = await t.db.query<{ id_hash: string }>("select id_hash from sessions");
    expect(rows[0].id_hash).not.toBe(token); // only the hash is stored

    const again = await auth.login("ALEX", PW, "1.2.3.4", "");
    expect(again.user.id).toBe(user.id);
    await auth.logout(token);
    expect(await auth.resolve(token)).toBeNull();
    expect(await auth.resolve("not-a-token")).toBeNull();
  });

  it("throttles repeated failures", async () => {
    const auth = new Auth(t.store);
    await auth.setup({ username: "alex", name: "Alex", callsign: "", password: PW }, "");
    for (let i = 0; i < 5; i++) await expect(auth.login("alex", "nope nope nope", "9.9.9.9", "")).rejects.toThrow("Wrong username or password");
    await expect(auth.login("alex", PW, "9.9.9.9", "")).rejects.toThrow("Too many");
  });

  it("changes a password and ends the other sessions", async () => {
    const auth = new Auth(t.store);
    const first = await auth.setup({ username: "alex", name: "Alex", callsign: "", password: PW }, "");
    const second = await auth.login("alex", PW, "x", "");
    const p = (await auth.resolve(first.token))!;
    await expect(auth.changePassword(p, "wrong", "a new password!")).rejects.toThrow("current password");
    await auth.changePassword(p, PW, "a new password!");
    expect(await auth.resolve(first.token)).not.toBeNull();
    expect(await auth.resolve(second.token)).toBeNull();
    await expect(auth.login("alex", PW, "y", "")).rejects.toThrow();
    expect((await auth.login("alex", "a new password!", "y", "")).user.username).toBe("alex");
  });
});

describe("Accounts", () => {
  it("lets admins add and change accounts, and keeps one admin", async () => {
    const auth = new Auth(t.store);
    const accounts = new Accounts(t.store);
    const { token } = await auth.setup({ username: "alex", name: "Alex", callsign: "", password: PW }, "");
    const admin = (await auth.resolve(token))!;

    const sam = await accounts.create(admin, { username: "sam", name: "Sam", callsign: "k1abc", role: "operator", licensed: false, password: PW });
    expect(sam).toMatchObject({ role: "operator", licensed: false, callsign: "K1ABC" });
    await expect(accounts.create(admin, { username: "SAM", name: "x", role: "viewer", password: PW })).rejects.toThrow("taken");

    const samLogin = await auth.login("sam", PW, "s", "");
    const samP = (await auth.resolve(samLogin.token))!;
    await expect(accounts.list(samP)).rejects.toThrow("Only an admin");

    await accounts.update(admin, sam.id, { licensed: true });
    expect(await auth.resolve(samLogin.token)).not.toBeNull(); // licensing someone keeps them signed in
    await accounts.update(admin, sam.id, { disabled: true });
    expect(await auth.resolve(samLogin.token)).toBeNull();
    await expect(auth.login("sam", PW, "s", "")).rejects.toThrow("disabled");

    await expect(accounts.update(admin, admin.user.id, { role: "operator" })).rejects.toThrow("only admin");
    await expect(accounts.update(admin, admin.user.id, { disabled: true })).rejects.toThrow("only admin");

    const log = await accounts.recent(admin);
    expect(log.map((e) => e.summary)).toEqual(["Changed Sam (K1ABC): disabled", "Changed Sam (K1ABC): licensed", "Added Sam (K1ABC) as operator"]);
  });
});
