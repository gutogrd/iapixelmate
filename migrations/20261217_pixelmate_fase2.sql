-- IA Pixelmate, Fase 2: renders por camadas, anexos, OAuth/MCP e registro de uso.
-- Aplicar: docker exec -i supabase-db psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 < migrations/20261217_pixelmate_fase2.sql
begin;

-- Versao gerada pelo motor de camadas (kind = 'render'): sem imagem original propria quando a base e cor solida.
alter table public.pixelmate_versions alter column original_path drop not null;
alter table public.pixelmate_versions add column if not exists kind text not null default 'marcacoes' check (kind in ('marcacoes','render'));
alter table public.pixelmate_versions add column if not exists composition_rev integer;
alter table public.pixelmate_versions add column if not exists thumb_path text;      -- miniatura WebP leve do resultado
alter table public.pixelmate_versions add column if not exists result_width integer;
alter table public.pixelmate_versions add column if not exists result_height integer;
alter table public.pixelmate_versions add column if not exists note text;
alter table public.pixelmate_projects add column if not exists entrance_thumb_path text;

-- Imagens anexadas ao projeto (logo, fotos) para usar como camada de imagem.
create table if not exists public.pixelmate_assets (
  id uuid primary key default gen_random_uuid(),
  project_id text not null references public.pixelmate_projects(id) on delete cascade,
  name text not null,
  path text not null,
  size bigint,
  thumb_path text,
  status text not null default 'pending' check (status in ('pending','ready')),
  created_at timestamptz not null default now(),
  created_by_id text,
  created_by_email text
);
create index if not exists pixelmate_assets_project_idx on public.pixelmate_assets (project_id);

-- OAuth do conector MCP (claude.ai / ChatGPT). Segredos so como hash.
create table if not exists public.pixelmate_oauth_clients (
  client_id text primary key,
  name text not null,
  redirect_uris text[] not null,
  created_at timestamptz not null default now()
);
create table if not exists public.pixelmate_oauth_codes (
  code_hash text primary key,
  client_id text not null references public.pixelmate_oauth_clients(client_id) on delete cascade,
  user_id text not null,
  user_email text,
  user_name text,
  redirect_uri text not null,
  code_challenge text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz
);
create table if not exists public.pixelmate_mcp_tokens (
  id uuid primary key default gen_random_uuid(),
  token_hash text not null unique,
  kind text not null check (kind in ('access','refresh')),
  name text not null,
  client_id text,
  user_id text not null,
  user_email text,
  grant_id uuid not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index if not exists pixelmate_mcp_tokens_grant_idx on public.pixelmate_mcp_tokens (grant_id);
create index if not exists pixelmate_mcp_tokens_user_idx on public.pixelmate_mcp_tokens (user_id);

-- Quem usou cada ferramenta do MCP.
create table if not exists public.pixelmate_mcp_log (
  id bigserial primary key,
  at timestamptz not null default now(),
  user_id text,
  user_email text,
  client text,
  tool text not null,
  project_id text,
  ok boolean not null default true,
  ms integer,
  detail text
);
create index if not exists pixelmate_mcp_log_at_idx on public.pixelmate_mcp_log (at desc);

alter table public.pixelmate_assets enable row level security;
alter table public.pixelmate_oauth_clients enable row level security;
alter table public.pixelmate_oauth_codes enable row level security;
alter table public.pixelmate_mcp_tokens enable row level security;
alter table public.pixelmate_mcp_log enable row level security;

revoke all on public.pixelmate_assets, public.pixelmate_oauth_clients, public.pixelmate_oauth_codes,
  public.pixelmate_mcp_tokens, public.pixelmate_mcp_log from anon, authenticated;
grant all on public.pixelmate_assets, public.pixelmate_oauth_clients, public.pixelmate_oauth_codes,
  public.pixelmate_mcp_tokens, public.pixelmate_mcp_log to service_role;
grant usage, select on sequence public.pixelmate_mcp_log_id_seq to service_role;

commit;
