-- IA Pixelmate: tabelas e bucket no Supabase da VPS (supabase-gc).
-- RLS LIGADO e SEM policies: so o servidor do Pixelmate acessa, com a service role.
-- Aplicar: docker exec -i supabase-db psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 < migrations/20261217_pixelmate_inicial.sql

begin;

create table if not exists public.pixelmate_projects (
  id text primary key check (id ~ '^[a-z0-9]+(-[a-z0-9]+)*-[a-f0-9]{16}$'),
  name text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  created_by_id text,
  created_by_email text,
  entrance_path text,          -- imagem de entrada (equivale a entrada.* do formato de pasta)
  draft jsonb,                 -- equivale a rascunho.json: { review, source }
  active jsonb,                -- equivale a ativa.json: { key, source, date }
  entrance_size bigint
);

create table if not exists public.pixelmate_versions (
  key text primary key check (key ~ '^PM-[A-Za-z0-9_-]{22}$'),
  project_id text not null references public.pixelmate_projects(id) on delete cascade,
  created_at timestamptz not null default now(),
  created_by_id text,
  created_by_email text,
  review jsonb not null,       -- equivale a revisao.json
  original_path text not null, -- imagem original no bucket
  result_path text,            -- imagem devolvida pela IA (uma por chave)
  result_at timestamptz,
  result_by_id text,
  result_by_email text,
  original_size bigint,
  result_size bigint
);
create index if not exists pixelmate_versions_project_idx on public.pixelmate_versions (project_id, created_at);

-- Documento de composicao em camadas (futuro: a IA "diretora" manda comandos JSON e o Pixelmate aplica).
-- Versionado e imutavel (uma linha por revisao do documento); o motor de edicao NAO existe nesta fase.
create table if not exists public.pixelmate_compositions (
  project_id text not null references public.pixelmate_projects(id) on delete cascade,
  rev integer not null check (rev > 0),
  created_at timestamptz not null default now(),
  created_by_id text,
  created_by_email text,
  base_version_key text references public.pixelmate_versions(key) on delete set null,
  note text,
  document jsonb not null,     -- { schema, canvas:{w,h,format}, layers:[{id,type:'image|text|shape|logo|crop|adjust',...}] }
  primary key (project_id, rev)
);

-- Tokens pessoais do plugin (ChatGPT/Codex): so o hash SHA-256 e guardado.
create table if not exists public.pixelmate_tokens (
  id uuid primary key default gen_random_uuid(),
  token_hash text not null unique,
  name text not null default '',
  user_id text not null,
  user_email text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index if not exists pixelmate_tokens_user_idx on public.pixelmate_tokens (user_id);

alter table public.pixelmate_projects enable row level security;
alter table public.pixelmate_versions enable row level security;
alter table public.pixelmate_tokens enable row level security;
alter table public.pixelmate_compositions enable row level security;

revoke all on public.pixelmate_projects, public.pixelmate_versions, public.pixelmate_tokens, public.pixelmate_compositions from anon, authenticated;
grant all on public.pixelmate_projects, public.pixelmate_versions, public.pixelmate_tokens, public.pixelmate_compositions to service_role;

-- Bucket privado, so imagens. Sem limite proprio: vale o limite global do Storage (FILE_SIZE_LIMIT).
-- Upload e download vao direto ao Storage por links assinados (nao passam pelo container do app).
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('pixelmate', 'pixelmate', false, null, array['image/png','image/jpeg','image/webp'])
on conflict (id) do update set public = false, file_size_limit = null,
  allowed_mime_types = excluded.allowed_mime_types;

commit;
