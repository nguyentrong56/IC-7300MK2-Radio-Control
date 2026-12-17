"use client";

// Top bar for pages other than the console.

import type { User } from "@/server/control-api";
import { UserMenu } from "./UserMenu";

export function PageShell({
  user,
  title,
  actions,
  home = "/",
  children,
}: {
  user: User;
  title: string;
  actions?: React.ReactNode;
  /** Where "← console" goes (the radio the page is about). */
  home?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="app">
      <header className="topbar">
        <a className="brand" href={home} style={{ color: "inherit", textDecoration: "none" }}>
          <span className="logo" aria-hidden>
            ◉
          </span>
          <b>Radio Control</b>
          <span className="muted">← console</span>
        </a>
        <div className="status">
          <UserMenu user={user} />
        </div>
      </header>
      <main className="page">
        <div className="page-head">
          <h1>{title}</h1>
          {actions}
        </div>
        {children}
      </main>
    </div>
  );
}
