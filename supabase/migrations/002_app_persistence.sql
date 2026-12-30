-- ============================================================
-- AWLAD ALTAHER — Serverless Persistence Tables (Migration 002)
-- Designed for single-owner backend persistence on Vercel
-- using server-side service_role key ONLY.
-- ============================================================

-- 1. Key-value store for serialized app state (projects, chats, runs,
--    inbox, memories, approvals, grants, audit chain metadata).
--    NOTE: Raw API keys from .env are NEVER stored in this table.
create table if not exists public.app_state_blobs (
  key text primary key check (char_length(key) between 1 and 128),
  value jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- 2. Generated workspace files persisted across serverless cold starts.
create table if not exists public.project_file_blobs (
  project_id text not null check (project_id ~ '^[a-z0-9][a-z0-9-]{0,60}$'),
  path text not null check (char_length(path) between 1 and 512),
  content text not null default '',
  last_edited_by text not null default 'system'
    check (last_edited_by in ('ambassador', 'widaa', 'georgina', 'system')),
  manual_lock boolean not null default false,
  version integer not null default 1 check (version >= 1),
  updated_at timestamptz not null default now(),
  primary key (project_id, path)
);

create index if not exists idx_project_file_blobs_updated
  on public.project_file_blobs (project_id, updated_at desc);

-- 3. Strict Row-Level Security: deny-by-default for anon/authenticated.
--    Only the server-side service_role key may read/write these tables.
alter table public.app_state_blobs enable row level security;
alter table public.project_file_blobs enable row level security;

revoke all on public.app_state_blobs from anon, authenticated;
revoke all on public.project_file_blobs from anon, authenticated;
