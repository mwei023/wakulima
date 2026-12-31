-- Auth and tenant foundation (Phase 1). Idempotent.


create table if not exists shops (
  id            uuid primary key default gen_random_uuid(),
  name          text not null,
  created_at    timestamptz not null default now(),
  settings      jsonb not null default '{}'::jsonb,
  recovery_secret_hash text
);

create table if not exists users (
  id            uuid primary key default gen_random_uuid(),
  shop_id       uuid not null references shops(id) on delete cascade,
  email         citext not null,
  full_name     text not null,
  role          text not null check (role in ('owner','admin','manager','cashier')),
  status        text not null default 'invited' check (status in ('invited','active','disabled')),
  password_hash text,
  password_changed_at timestamptz,
  created_at    timestamptz not null default now(),
  last_login_at timestamptz,
  unique (shop_id, email)
);

create table if not exists invites (
  id            uuid primary key default gen_random_uuid(),
  shop_id       uuid not null references shops(id) on delete cascade,
  email         citext not null,
  role          text not null check (role in ('owner','admin','manager','cashier')),
  token_hash    text not null unique,
  created_by    uuid references users(id),
  expires_at    timestamptz not null,
  used_at       timestamptz,
  created_at    timestamptz not null default now()
);

create table if not exists sessions (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references users(id) on delete cascade,
  shop_id       uuid not null references shops(id) on delete cascade,
  token_hash    text not null unique,
  created_at    timestamptz not null default now(),
  last_seen_at  timestamptz not null default now(),
  expires_at    timestamptz not null,
  revoked_at    timestamptz,
  user_agent    text,
  ip            text
);
create index sessions_user_idx on sessions (user_id);

create table if not exists password_resets (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references users(id) on delete cascade,
  token_hash    text not null unique,
  expires_at    timestamptz not null,
  used_at       timestamptz,
  created_at    timestamptz not null default now()
);

