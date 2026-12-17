"use client";

// The signed-in user, with links to history, accounts and sign-out.

import { useEffect, useRef, useState } from "react";
import type { User } from "@/server/control-api";

const ROLE: Record<User["role"], string> = { viewer: "Viewer", operator: "Operator", admin: "Admin" };

export function UserMenu({ user }: { user: User }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", close);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", close);
    };
  }, [open]);

  return (
    <div className="user-menu" ref={ref}>
      <button type="button" className="pill user-pill" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span className="avatar" aria-hidden>
          {user.name.slice(0, 1).toUpperCase()}
        </span>
        {user.callsign || user.name}
        <span className="muted"> · {ROLE[user.role]}</span>
      </button>
      {open && (
        <div className="menu" role="menu">
          <div className="menu-head">
            <b>{user.name}</b>
            <div className="muted small">
              {user.username} · {ROLE[user.role]} · {user.licensed ? "licensed" : "not licensed"}
            </div>
          </div>
          <a role="menuitem" href="/">
            Console
          </a>
          <a role="menuitem" href="/history">
            History
          </a>
          {user.role === "admin" && (
            <a role="menuitem" href="/admin/users">
              Users
            </a>
          )}
          <a role="menuitem" href="/account">
            Account & password
          </a>
          <button type="button" role="menuitem" onClick={signOut}>
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}

export async function signOut() {
  await fetch("/api/auth/logout", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => {});
  window.location.assign("/login");
}
