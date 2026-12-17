-- Remove SOMENTE o que o IA Pixelmate criou (tabelas e registro do bucket).
-- Os arquivos do bucket 'pixelmate' ficam em /opt/supabase-gc/volumes/storage (apague antes pela API/Studio se quiser).
begin;
drop table if exists public.pixelmate_mcp_log;
drop table if exists public.pixelmate_mcp_tokens;
drop table if exists public.pixelmate_oauth_codes;
drop table if exists public.pixelmate_oauth_clients;
drop table if exists public.pixelmate_assets;
drop table if exists public.pixelmate_compositions;
drop table if exists public.pixelmate_versions;
drop table if exists public.pixelmate_projects;
drop table if exists public.pixelmate_tokens;
delete from storage.objects where bucket_id = 'pixelmate';
delete from storage.buckets where id = 'pixelmate';
commit;
