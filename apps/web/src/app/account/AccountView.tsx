"use client";

import { useState } from "react";
import { PageShell } from "@/components/PageShell";
import type { User } from "@/server/control-api";

export function AccountView({ user }: { user: User }) {
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  return (
    <PageShell user={user} title="Account">
      <section className="card">
        <h2>You</h2>
        <table className="data">
          <tbody>
            <tr><td className="muted">Name</td><td>{user.name}</td></tr>
            <tr><td className="muted">Username</td><td>{user.username}</td></tr>
            <tr><td className="muted">Callsign</td><td>{user.callsign || "—"}</td></tr>
            <tr><td className="muted">Role</td><td>{user.role}</td></tr>
            <tr><td className="muted">Licensed</td><td>{user.licensed ? "Yes: can transmit and approve requests" : "No: transmit settings need approval"}</td></tr>
          </tbody>
        </table>
        <p className="hint">An admin changes your role, license and name.</p>
      </section>
      <section className="card">
        <h2>Change password</h2>
        <form
          className="form-grid"
          onSubmit={async (e) => {
            e.preventDefault();
            const formEl = e.currentTarget;
            const f = Object.fromEntries(new FormData(formEl)) as Record<string, string>;
            if (f.password !== f.confirm) return setMsg({ ok: false, text: "The two new passwords do not match." });
            const r = await fetch("/api/auth/password", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ current: f.current, password: f.password }) });
            if (r.ok) {
              formEl.reset();
              setMsg({ ok: true, text: "Password changed. Your other sessions were signed out." });
            } else setMsg({ ok: false, text: (await r.json().catch(() => ({}))).error ?? "Could not change the password." });
          }}
        >
          <label className="field">
            <span>Current password</span>
            <input name="current" type="password" autoComplete="current-password" required />
          </label>
          <label className="field">
            <span>New password</span>
            <input name="password" type="password" autoComplete="new-password" required minLength={10} />
          </label>
          <label className="field">
            <span>New password again</span>
            <input name="confirm" type="password" autoComplete="new-password" required minLength={10} />
          </label>
          <button type="submit" className="btn primary">
            Change password
          </button>
        </form>
        {msg && (
          <p className={msg.ok ? "ok-text" : "error-text"} role="status" style={{ marginTop: 10 }}>
            {msg.text}
          </p>
        )}
      </section>
    </PageShell>
  );
}
