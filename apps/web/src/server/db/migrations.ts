// Schema migrations, oldest first. Never edit one that has shipped: add a
// new one. Each statement runs on its own (no multi-statement strings), the
// same on Postgres and PGlite.

export interface Migration {
  version: number;
  name: string;
  up: string[];
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "accounts, presets, audit, approvals, history",
    up: [
      `create table users (
        id text primary key,
        username text not null,
        name text not null,
        callsign text not null default '',
        role text not null check (role in ('viewer', 'operator', 'admin')),
        licensed boolean not null default false,
        password_hash text not null,
        disabled boolean not null default false,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      )`,
      `create unique index users_username on users (lower(username))`,

      `create table sessions (
        id_hash text primary key,
        user_id text not null references users (id) on delete cascade,
        created_at timestamptz not null default now(),
        last_seen timestamptz not null default now(),
        expires_at timestamptz not null,
        user_agent text not null default ''
      )`,
      `create index sessions_user on sessions (user_id)`,

      `create table presets (
        id text primary key,
        name text not null,
        "values" jsonb not null,
        builtin boolean not null default false,
        created_by text references users (id) on delete set null,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      )`,

      `create table audit (
        seq bigserial,
        id text primary key,
        time timestamptz not null default now(),
        device_id text not null,
        actor jsonb not null,
        actor_id text not null,
        kind text not null,
        status text not null,
        summary text not null,
        changes jsonb,
        action text,
        diff jsonb,
        violations jsonb not null default '[]',
        reason text,
        preset_id text,
        approval_id text,
        approved_by text
      )`,
      `create index audit_device_seq on audit (device_id, seq desc)`,

      `create table approvals (
        seq bigserial,
        id text primary key,
        device_id text not null,
        created_at timestamptz not null default now(),
        expires_at timestamptz not null,
        requested_by text not null references users (id) on delete cascade,
        actor jsonb not null,
        changes jsonb not null,
        diff jsonb not null,
        reason text,
        status text not null check (status in ('pending', 'approved', 'rejected', 'cancelled', 'expired', 'applied', 'failed')),
        decided_by text references users (id) on delete set null,
        decided_at timestamptz,
        note text,
        result jsonb
      )`,
      `create index approvals_device_status on approvals (device_id, status, created_at desc)`,

      `create table alarms (
        id text primary key,
        device_id text not null,
        code text not null,
        severity text not null,
        message text not null,
        raised_at timestamptz not null default now(),
        cleared_at timestamptz
      )`,
      `create index alarms_device_time on alarms (device_id, raised_at desc)`,
      `create unique index alarms_open on alarms (device_id, code) where cleared_at is null`,

      `create table state_changes (
        seq bigserial,
        id text primary key,
        time timestamptz not null default now(),
        device_id text not null,
        version bigint not null,
        source text not null,
        actor jsonb,
        changeset_id text,
        changes jsonb not null
      )`,
      `create index state_changes_device_time on state_changes (device_id, time desc)`,

      `create table telemetry (
        device_id text not null,
        time timestamptz not null default now(),
        meters jsonb not null,
        primary key (device_id, time)
      )`,
    ],
  },
];
