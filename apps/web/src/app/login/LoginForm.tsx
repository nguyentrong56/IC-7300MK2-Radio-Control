"use client";

// Sign in, or on first run create the admin account.

import { useState } from "react";

export function LoginForm({ setup }: { setup: boolean }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    if (setup && form.password !== form.confirm) return setError("The two passwords do not match.");
    setBusy(true);
    setError(null);
    const body = setup
      ? { username: form.username, name: form.name, callsign: form.callsign, password: form.password, licensed: form.licensed === "on" }
      : { username: form.username, password: form.password };
    const r = await fetch(setup ? "/api/auth/setup" : "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(
      () => null,
    );
    if (r?.ok) return window.location.assign("/");
    setBusy(false);
    setError(r ? ((await r.json().catch(() => ({}))).error ?? "Could not sign in.") : "Cannot reach the server.");
  }

  return (
    <main className="auth-page">
      <form className="card auth-card" onSubmit={submit}>
        <h1>
          <span className="logo" aria-hidden>
            ◉
          </span>
          {setup ? "Set up Radio Control" : "Sign in"}
        </h1>
        {setup && <p className="muted" style={{ margin: 0 }}>No accounts yet. Create the admin account for this station; you can add operators afterwards.</p>}
        <label className="field">
          <span>Username</span>
          <input name="username" autoComplete="username" required autoFocus minLength={2} maxLength={32} />
        </label>
        {setup && (
          <>
            <label className="field">
              <span>Your name</span>
              <input name="name" autoComplete="name" required maxLength={60} />
            </label>
            <label className="field">
              <span>Callsign (optional)</span>
              <input name="callsign" maxLength={12} style={{ textTransform: "uppercase" }} />
            </label>
          </>
        )}
        <label className="field">
          <span>Password{setup && " (at least 10 characters)"}</span>
          <input name="password" type="password" autoComplete={setup ? "new-password" : "current-password"} required minLength={setup ? 10 : 1} />
        </label>
        {setup && (
          <>
            <label className="field">
              <span>Password again</span>
              <input name="confirm" type="password" autoComplete="new-password" required minLength={10} />
            </label>
            <label className="check">
              <input type="checkbox" name="licensed" defaultChecked /> I hold an amateur radio license (lets this account transmit)
            </label>
          </>
        )}
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
        <button type="submit" className="btn primary" disabled={busy}>
          {busy ? "…" : setup ? "Create admin and sign in" : "Sign in"}
        </button>
      </form>
    </main>
  );
}
