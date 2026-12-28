-- FORGE Rental quiz fix-forward (#918 post-merge re-review, Dec 28,
-- 2026) -- append-only intake, no unauthenticated note replacement.
--
-- The defects (ChatGPT NEEDS CHANGES on #918, gate still OFF):
--   1. rental_quiz_submit selected an existing lead by owner +
--      lower(email) + 'rental-quiz' tag, then unconditionally
--      UPDATEed crm_contacts.notes to the anonymous submission text.
--      No email-ownership proof exists on the public route, so any
--      visitor who knew a prior lead's address could replace the
--      original answers/UTM and any owner-added CRM notes.
--   2. The only advisory lock was owner:IP. Two different IPs racing
--      the first submission for the same email could both miss the
--      existing-lead select and create duplicate contacts (CRM
--      contact emails are intentionally nonunique), and two IPs
--      racing initial 'rental-quiz' tag creation could throw a
--      unique violation on idx_crm_tags_owner_name_unique.
--
-- The fix, in the database where the guarantee belongs:
--   1. Repeat submissions NEVER mutate the existing contact. Every
--      accepted submission is appended as its own untrusted intake
--      event in rental_quiz_intake_events (anon/authenticated
--      revoked, no policies -- only this security-definer function
--      writes it; owner read goes through service_role until a CRM
--      surface for intake events is built, which is owed before the
--      gate is ever flipped on). The contact keeps the first
--      submission's note plus whatever the owner writes afterwards.
--   2. Submissions serialize per (owner, normalized email) in
--      addition to the existing per (owner, IP hash) rate-limit
--      lock, always in IP-then-email order, so simultaneous first
--      submissions for one email from distinct IPs produce exactly
--      one contact; the loser appends an intake event instead.
--   3. Tag creation is an atomic upsert against
--      idx_crm_tags_owner_name_unique (insert ... on conflict do
--      nothing, then select), so concurrent first submissions for
--      different emails cannot throw on tag creation.
--
-- Unchanged from 20261226230000: service_role-only EXECUTE (anon /
-- authenticated / public revoked), hardcoded 5/hour/IP-hash limit,
-- email shape + length validation, {rate_limited, created} booleans
-- only, gate FORGE_RENTAL_QUIZ_ENABLED default OFF.
--
-- FILE ONLY -- applying to production needs Jason's separate word.
-- Apply order: after 20261226230000_forge_rental_quiz_lead.sql.

create table if not exists rental_quiz_intake_events (
    owner_id text not null,
    id text not null,
    contact_id text not null,
    email text not null,
    note text not null,
    ip_hash text not null,
    created_at timestamptz not null default now(),
    primary key (owner_id, id),
    foreign key (owner_id, contact_id)
        references crm_contacts(owner_id, id) on delete cascade
);

create index if not exists idx_rental_quiz_intake_events_owner_contact_time
    on rental_quiz_intake_events(owner_id, contact_id, created_at desc);

alter table rental_quiz_intake_events enable row level security;
alter table rental_quiz_intake_events force row level security;
revoke all on table rental_quiz_intake_events from public;
revoke all on table rental_quiz_intake_events from anon;
revoke all on table rental_quiz_intake_events from authenticated;
-- No policies: only the security-definer function below writes it.

create or replace function public.rental_quiz_submit(
    p_owner_id text,
    p_email text,
    p_note text,
    p_ip_hash text
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
    v_email text := lower(trim(coalesce(p_email, '')));
    v_note text := left(coalesce(p_note, ''), 4000);
    v_recent integer;
    v_contact_id text;
    v_tag_id text;
    v_created boolean := false;
begin
    if length(trim(coalesce(p_owner_id, ''))) = 0
       or v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'
       or length(v_email) > 254
       or length(trim(coalesce(p_ip_hash, ''))) = 0 then
        raise exception 'invalid rental quiz submission';
    end if;

    -- Serialize per (owner, ip) for the rate limit, then per
    -- (owner, email) for lead reuse -- always in this order so two
    -- submissions cannot deadlock. Distinct IPs racing one email
    -- now queue on the email lock instead of duplicating the lead.
    perform pg_advisory_xact_lock(
        hashtextextended(p_owner_id || ':' || p_ip_hash, 0));
    perform pg_advisory_xact_lock(
        hashtextextended(p_owner_id || ':email:' || v_email, 0));
    select count(*) into v_recent
    from rental_quiz_attempts
    where owner_id = p_owner_id
      and ip_hash = p_ip_hash
      and created_at > now() - interval '1 hour';
    if v_recent >= 5 then
        return jsonb_build_object('rate_limited', true, 'created', false);
    end if;
    insert into rental_quiz_attempts (owner_id, ip_hash)
    values (p_owner_id, p_ip_hash);
    -- Opportunistic cleanup keeps the attempts table bounded.
    delete from rental_quiz_attempts
    where owner_id = p_owner_id
      and created_at < now() - interval '7 days';

    -- Reuse an existing rental-quiz contact for this email; otherwise
    -- create a prospect contact. First name is the email local part --
    -- the quiz asks no name (email last, Monarch pattern). An
    -- existing contact is NEVER updated by an anonymous submission:
    -- its notes (first answers + owner edits) are preserved exactly.
    select c.id into v_contact_id
    from crm_contacts c
    join crm_tag_links l
      on l.owner_id = c.owner_id and l.contact_id = c.id
    join crm_tags t
      on t.owner_id = l.owner_id and t.id = l.tag_id
     and lower(trim(t.name)) = 'rental-quiz'
    where c.owner_id = p_owner_id
      and lower(c.email) = v_email
    limit 1;

    if v_contact_id is null then
        v_contact_id := 'crm_contact_' || gen_random_uuid()::text;
        insert into crm_contacts (
            owner_id, id, first_name, email, relationship, notes)
        values (
            p_owner_id, v_contact_id,
            left(split_part(v_email, '@', 1), 100),
            v_email, 'prospect', v_note);
        v_created := true;
    end if;

    -- Append-only provenance: every accepted submission, first or
    -- repeat, lands as its own untrusted intake event.
    insert into rental_quiz_intake_events (
        owner_id, id, contact_id, email, note, ip_hash)
    values (
        p_owner_id, 'rental_quiz_event_' || gen_random_uuid()::text,
        v_contact_id, v_email, v_note, p_ip_hash);

    -- Atomic tag upsert: concurrent first submissions for different
    -- emails race here; on conflict do nothing + select returns the
    -- winner's tag instead of throwing a unique violation.
    insert into crm_tags (owner_id, id, name)
    values (p_owner_id, 'crm_tag_' || gen_random_uuid()::text, 'rental-quiz')
    on conflict (owner_id, lower(trim(name))) do nothing;
    select id into v_tag_id
    from crm_tags
    where owner_id = p_owner_id and lower(trim(name)) = 'rental-quiz'
    limit 1;

    insert into crm_tag_links (owner_id, id, tag_id, contact_id)
    values (p_owner_id, 'crm_tag_link_' || gen_random_uuid()::text,
            v_tag_id, v_contact_id)
    on conflict do nothing;

    return jsonb_build_object('rate_limited', false, 'created', v_created);
end;
$$;

revoke all on function public.rental_quiz_submit(text, text, text, text) from public;
revoke all on function public.rental_quiz_submit(text, text, text, text) from anon;
revoke all on function public.rental_quiz_submit(text, text, text, text) from authenticated;
grant execute on function public.rental_quiz_submit(text, text, text, text) to service_role;
