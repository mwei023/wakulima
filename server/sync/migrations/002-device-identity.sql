-- 002: device identity for store-wide receipt numbering + pull observability.
--
-- Receipts were numbered by a per-device counter, so two tills both issued
-- #0001..#N. A device now gets a stable numeric identity at registration, and
-- the client derives its receipt block as device_no × 1,000,000 + local seq:
-- globally unique while staying fully offline-capable (the block is learned
-- once, when the till is configured, and cached in local storage).

alter table devices add column if not exists device_no bigint generated always as identity;
alter table devices add column if not exists last_pull_seq bigint not null default 0;

create unique index if not exists devices_device_no_key on devices (device_no);
create index if not exists sync_log_device_idx on sync_log (device_id);

create table if not exists sync_gaps (
  device_id  uuid not null references devices(id),
  device_seq bigint not null,
  table_name text,
  record_id  text,
  reason     text not null default '',
  created_at timestamptz not null default now(),
  primary key (device_id, device_seq)
);
