-- FORGE Cost Tracking slice 1 (Muse lane, Jason Dec 24, 2026) -- cost code tree.
--
-- First vertical workflow of the Cost Tracking module (route /forge/cost): an
-- unlimited-depth cost code tree, owner-scoped, everything editable incl. delete.
-- Later slices add transactions/budgets/commitments/variance/rate tables/daily
-- logs/import on top of this table; nothing here carries a dollar figure yet.
--
-- Ownership/RLS matches the scheduling convention (post-20261110060000):
-- owner_id text, composite (owner_id, id) primary key, has_workspace_access(owner_id)
-- for all authenticated access (owner + co-owner, e.g. Jason + Brandy), force RLS,
-- no public/anon access -- cost data is never public.
--
-- Delete rule: parent_id is ON DELETE RESTRICT. Deleting a code that still has
-- children is refused (the API turns it into a plain-words 409) instead of
-- cascade-destroying a subtree or silently reparenting children.
--
-- Cycle rule: a trigger walks the ancestor chain on insert/update of parent_id
-- and refuses any parent assignment that would make a code its own ancestor.
-- The API checks first for a friendly message; the trigger is the guarantee
-- that holds even for direct writes.
--
-- FILE ONLY -- applying this to production needs Jason's separate word
-- (money-adjacent rule, scope brief Dec 23, 2026). Dev/preview only until then.

create table if not exists cost_codes (
    owner_id text not null,
    id text not null,
    parent_id text,
    code text not null check (length(trim(code)) > 0),
    name text not null check (length(trim(name)) > 0),
    cost_type text not null default 'other'
        check (cost_type in ('labor', 'material', 'equipment', 'subcontract', 'other')),
    unit_of_measure text,
    sort_order integer not null default 0,
    is_active boolean not null default true,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    unique (owner_id, code),
    check (parent_id is null or parent_id <> id),
    foreign key (owner_id, parent_id) references cost_codes(owner_id, id) on delete restrict
);

create index if not exists idx_cost_codes_owner_parent
    on cost_codes(owner_id, parent_id, sort_order, code);

create or replace function public.cost_codes_prevent_cycle()
returns trigger
language plpgsql
set search_path = public
as $$
declare
    ancestor_id text := new.parent_id;
    hops integer := 0;
begin
    while ancestor_id is not null loop
        if ancestor_id = new.id then
            raise exception 'cost code % cannot be its own ancestor', new.code
                using errcode = '23514';
        end if;
        hops := hops + 1;
        if hops > 10000 then
            raise exception 'cost code ancestor chain too deep'
                using errcode = '23514';
        end if;
        select parent_id into ancestor_id
          from cost_codes
         where owner_id = new.owner_id and id = ancestor_id;
    end loop;
    return new;
end;
$$;

drop trigger if exists cost_codes_prevent_cycle_trigger on cost_codes;
create trigger cost_codes_prevent_cycle_trigger
    before insert or update of parent_id on cost_codes
    for each row execute function public.cost_codes_prevent_cycle();

alter table cost_codes enable row level security;
alter table cost_codes force row level security;

-- Default privileges in this project grant broadly on new tables; take it back
-- explicitly so anon/public get nothing and authenticated gets only CRUD
-- (still bounded by the RLS policy below).
revoke all on table cost_codes from public;
revoke all on table cost_codes from anon;
grant select, insert, update, delete on table cost_codes to authenticated;

drop policy if exists "cost_codes_owner_all" on cost_codes;
create policy "cost_codes_owner_all" on cost_codes
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));
