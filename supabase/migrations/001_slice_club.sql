-- Pizza-Liciouss Slice Club: member list, order-click tracking and email log.
-- Tables are prefixed pl_ so they can share a Supabase project with other clients if needed.
-- RLS is on with NO policies: only the slice-club edge function (service role) can read or write.

create extension if not exists pgcrypto;

create table if not exists public.pl_members (
  id                  uuid primary key default gen_random_uuid(),
  token               uuid not null unique default gen_random_uuid(),  -- used in order + unsubscribe links
  first_name          text not null check (char_length(first_name) between 1 and 60),
  email               text not null check (char_length(email) <= 160),
  phone               text check (char_length(phone) <= 20),
  birthday_day        smallint check (birthday_day between 1 and 31),
  birthday_month      smallint check (birthday_month between 1 and 12),
  favourites          text[] not null default '{}',
  consent_text        text not null,                                   -- exact wording they ticked (PECR / UK GDPR record)
  consent_at          timestamptz not null default now(),
  source              text not null default 'website',
  order_clicks        integer not null default 0,
  last_order_click_at timestamptz,
  unsubscribed_at     timestamptz,
  created_at          timestamptz not null default now()
);
create unique index if not exists pl_members_email_key on public.pl_members (lower(email));

create table if not exists public.pl_clicks (
  id         bigint generated always as identity primary key,
  member_id  uuid not null references public.pl_members(id) on delete cascade,
  source     text,                                                      -- 'site', 'welcome', 'winback' ...
  created_at timestamptz not null default now()
);
create index if not exists pl_clicks_member_time on public.pl_clicks (member_id, created_at desc);

create table if not exists public.pl_emails (
  id         bigint generated always as identity primary key,
  member_id  uuid not null references public.pl_members(id) on delete cascade,
  kind       text not null,                                             -- welcome | winback | winback2 | regulars | birthday | broadcast
  period     text not null,                                             -- stops the same email going twice in one period
  resend_id  text,
  sent_at    timestamptz not null default now(),
  unique (member_id, kind, period)
);
create index if not exists pl_emails_member_time on public.pl_emails (member_id, sent_at desc);

alter table public.pl_members enable row level security;
alter table public.pl_clicks  enable row level security;
alter table public.pl_emails  enable row level security;

-- Atomic "they tapped Order" logger, called by the edge function.
create or replace function public.pl_log_click(p_token uuid, p_source text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare v_id uuid;
begin
  update pl_members
     set order_clicks = order_clicks + 1,
         last_order_click_at = now()
   where token = p_token
  returning id into v_id;
  if v_id is not null then
    insert into pl_clicks (member_id, source) values (v_id, left(p_source, 30));
  end if;
end;
$$;
revoke execute on function public.pl_log_click(uuid, text) from public, anon, authenticated;

-- Quick view for the dashboard: who's in, who's active, who's lapsed.
create or replace view public.pl_member_overview
with (security_invoker = true) as
select first_name,
       email,
       created_at::date                                       as joined,
       order_clicks,
       last_order_click_at::date                              as last_order_tap,
       (now()::date - coalesce(last_order_click_at, created_at)::date) as days_quiet,
       unsubscribed_at is not null                            as unsubscribed
  from public.pl_members
 order by created_at desc;
revoke all on public.pl_member_overview from anon, authenticated;
