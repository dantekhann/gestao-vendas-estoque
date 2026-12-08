-- Estrutura da integração com o Conta Azul.

create extension if not exists pgcrypto;

-- Configuração e tokens: sempre uma única linha (id = 1).
-- RLS ligado e sem policies: só a service_role (que ignora RLS) lê.
create table if not exists conta_azul_config (
  id                     smallint primary key default 1 check (id = 1),
  access_token           text,
  refresh_token          text,
  access_token_expira_em timestamptz,
  id_categoria           uuid,
  id_conta_financeira    uuid,
  id_centro_custo        uuid,
  id_cliente_padrao      uuid,
  usar_api_financeira    boolean not null default false,
  conectado_em           timestamptz,
  atualizado_em          timestamptz not null default now()
);

alter table conta_azul_config enable row level security;
revoke all on conta_azul_config from anon, authenticated;
insert into conta_azul_config (id) values (1) on conflict (id) do nothing;

-- Vínculo das entidades locais com os UUIDs do Conta Azul
alter table clientes add column if not exists conta_azul_id uuid;
alter table produtos add column if not exists conta_azul_id uuid;

-- Estado da sincronização por venda
alter table vendas add column if not exists conta_azul_id uuid;
alter table vendas add column if not exists conta_azul_numero integer;
alter table vendas add column if not exists sync_status text;
alter table vendas add column if not exists sync_erro text;
alter table vendas add column if not exists sincronizado_em timestamptz;

-- Deduções como coluna: hoje só existem dentro da observação
alter table vendas add column if not exists desconto numeric(12,2) default 0;
alter table vendas add column if not exists tarifa   numeric(12,2) default 0;
alter table vendas add column if not exists frete    numeric(12,2) default 0;

create index if not exists idx_vendas_pendentes
  on vendas (created_at)
  where conta_azul_id is null and sync_status is distinct from 'SINCRONIZADO';

create unique index if not exists idx_clientes_ca
  on clientes (conta_azul_id) where conta_azul_id is not null;
create unique index if not exists idx_produtos_ca
  on produtos (conta_azul_id) where conta_azul_id is not null;

-- Trilha de auditoria de cada tentativa
create table if not exists conta_azul_envios (
  id          uuid primary key default gen_random_uuid(),
  venda_id    uuid not null,
  operacao    text not null default 'VENDA',
  status      text not null,
  http_status int,
  request     jsonb,
  response    jsonb,
  erro        text,
  criado_em   timestamptz not null default now()
);

create index if not exists idx_envios_venda
  on conta_azul_envios (venda_id, criado_em desc);

alter table conta_azul_envios enable row level security;
revoke all on conta_azul_envios from anon, authenticated;