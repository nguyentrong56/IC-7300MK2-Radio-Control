"use client";

import { useState } from "react";
import { PageShell } from "@/components/PageShell";
import type { AuditEntry, User } from "@/server/control-api";

const ROLES: User["role"][] = ["viewer", "operator", "admin"];
const ROLE_HELP: Record<User["role"], string> = {
  viewer: "sees the radio, changes nothing",
  operator: "operates the radio",
  admin: "operates, powers the radio and manages accounts",
};

export function UsersView({ me, initialUsers, initialLog }: { me: User; initialUsers: User[]; initialLog: AuditEntry[] }) {
  const [users, setUsers] = useState(initialUsers);
  const [log, setLog] = useState(initialLog);
  const [adding, setAdding] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  async function refresh() {
    const r = await fetch("/api/users");
    if (r.ok) {
      const d = await r.json();
      setUsers(d.users);
      setLog(d.log);
    }
  }

  async function send(path: string, method: string, body: unknown, done: string) {
    const r = await fetch(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!r.ok) {
      setMsg({ ok: false, text: (await r.json().catch(() => ({}))).error ?? "That did not work." });
      return false;
    }
    setMsg({ ok: true, text: done });
    await refresh();
    return true;
  }

  const update = (u: User, patch: Record<string, unknown>, done: string) => send(`/api/users/${encodeURIComponent(u.id)}`, "PATCH", patch, done);

  return (
    <PageShell
      user={me}
      title="Users"
      actions={
        !adding && (
          <button type="button" className="btn primary" onClick={() => setAdding(true)}>
            Add user
          </button>
        )
      }
    >
      {msg && (
        <p className={msg.ok ? "ok-text" : "error-text"} role="status">
          {msg.text}
        </p>
      )}
      {adding && (
        <section className="card">
          <h2>New user</h2>
          <form
            className="form-grid"
            onSubmit={async (e) => {
              e.preventDefault();
              const formEl = e.currentTarget;
              const f = Object.fromEntries(new FormData(formEl)) as Record<string, string>;
              const ok = await send("/api/users", "POST", { ...f, licensed: f.licensed === "on" }, `Added ${f.name}.`);
              if (ok) {
                formEl.reset();
                setAdding(false);
              }
            }}
          >
            <label className="field">
              <span>Username</span>
              <input name="username" required minLength={2} maxLength={32} autoComplete="off" />
            </label>
            <label className="field">
              <span>Name</span>
              <input name="name" required maxLength={60} />
            </label>
            <label className="field">
              <span>Callsign</span>
              <input name="callsign" maxLength={12} style={{ textTransform: "uppercase" }} />
            </label>
            <label className="field">
              <span>Role</span>
              <select name="role" defaultValue="operator">
                {ROLES.map((r) => (
                  <option key={r} value={r}>
                    {r} — {ROLE_HELP[r]}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>First password (10+ characters)</span>
              <input name="password" type="password" required minLength={10} autoComplete="new-password" />
            </label>
            <label className="check">
              <input type="checkbox" name="licensed" /> Licensed (may transmit and approve)
            </label>
            <div className="row">
              <button type="submit" className="btn primary">
                Add
              </button>
              <button type="button" className="btn ghost" onClick={() => setAdding(false)}>
                Cancel
              </button>
            </div>
          </form>
        </section>
      )}
      <section className="card">
        <div className="table-scroll">
          <table className="data">
            <thead>
              <tr>
                <th>Name</th>
                <th>Username</th>
                <th>Role</th>
                <th>Licensed</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id} className={u.disabled ? "disabled" : ""}>
                  <td>
                    <b>{u.name}</b> {u.callsign && <span className="muted">{u.callsign}</span>}
                    {u.id === me.id && <span className="pill">you</span>}
                  </td>
                  <td>{u.username}</td>
                  <td>
                    <select aria-label={`Role of ${u.name}`} value={u.role} onChange={(e) => update(u, { role: e.target.value }, `${u.name} is now ${e.target.value}.`)}>
                      {ROLES.map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`${u.name} is licensed`}
                      checked={u.licensed}
                      onChange={(e) => update(u, { licensed: e.target.checked }, `${u.name} is ${e.target.checked ? "" : "no longer "}marked licensed.`)}
                    />
                  </td>
                  <td>{u.disabled ? "Disabled" : "Active"}</td>
                  <td>
                    <div className="row end">
                      <button
                        type="button"
                        className="btn ghost small"
                        onClick={() => {
                          const pw = window.prompt(`New password for ${u.name} (at least 10 characters). They will be signed out.`);
                          if (pw) void update(u, { password: pw }, `Password reset for ${u.name}.`);
                        }}
                      >
                        Reset password
                      </button>
                      {u.id !== me.id && (
                        <button type="button" className="btn ghost small" onClick={() => update(u, { disabled: !u.disabled }, `${u.name} is ${u.disabled ? "enabled" : "disabled and signed out"}.`)}>
                          {u.disabled ? "Enable" : "Disable"}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="hint">Accounts are never deleted, so the audit log keeps its names. Disable an account to sign it out and keep it out.</p>
      </section>
      <section className="card">
        <h2>Recent account changes</h2>
        {log.length === 0 && <p className="hint">None yet.</p>}
        {log.length > 0 && (
          <table className="data">
            <tbody>
              {log.map((e) => (
                <tr key={e.id}>
                  <td className="muted" style={{ whiteSpace: "nowrap" }}>
                    {new Date(e.time).toLocaleString()}
                  </td>
                  <td>
                    <b>{e.actor_name ?? e.actor.id}</b> {e.summary}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </PageShell>
  );
}
