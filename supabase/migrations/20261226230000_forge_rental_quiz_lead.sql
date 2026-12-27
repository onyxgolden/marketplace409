-- FORGE Rental quiz funnel slice 1 (Muse lane, Jason Dec 26, 2026) --
-- public /start/rental lead intake into CRM.
--
-- Reuses CRM tables (crm_contacts + crm_tags + crm_tag_links, applied
-- Dec 25): a quiz lead is a prospect contact tagged 'rental-quiz' with
-- answers + UTM in notes. No new lead table. rental_quiz_submit(...)
-- is a security-definer function granted to service_role ONLY (Claude
-- #918 NEEDS CHANGES fix): base CRM tables stay anon-revoked AND anon
-- cannot EXECUTE the RPC, so a direct PostgREST call with the
-- publishable key is refused -- caller-chosen owner_id / rate limits
-- can never bypass the Next.js route. Rate limit (5/hour/IP hash) is
-- hardcoded below, not a parameter. Returns {rate_limited, created}
-- booleans only (no contact id, no owner data).
--
-- Abuse guards inside the function (defense in depth behind the route's
-- allowlist validation): email shape re-checked, note length capped,
-- owner must be non-empty, and submissions are rate-limited per IP hash
-- (advisory-lock serialized check-and-record in rental_quiz_attempts,
-- anon-revoked, no policies -- only this function touches it).
-- Repeat submissions from the same email in the same workspace reuse
-- the existing rental-quiz contact and refresh its note instead of
-- piling up duplicates.
--
-- Gate: FORGE_RENTAL_QUIZ_ENABLED (default OFF) + pinned
-- FORGE_RENTAL_QUIZ_OWNER_ID in app env. Merged + applied is still not
-- public until Jason flips both. No email is sent by this slice.
--
-- FILE ONLY -- applying to production needs Jason's separate word.

create table if not exists rental_quiz_attempts (
    owner_id text not null,
    ip_hash text not null,
    created_at timestamptz not null default now()
);

create index if not exists idx_rental_quiz_attempts_owner_ip_time
    on rental_quiz_attempts(owner_id, ip_hash, created_at desc);

alter table rental_quiz_attempts enable row level security;
alter table rental_quiz_attempts force row level security;
revoke all on table rental_quiz_attempts from public;
revoke all on table rental_quiz_attempts from anon;
revoke all on table rental_quiz_attempts from authenticated;
-- No policies: only the security-definer function below reads/writes it.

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

    -- Serialize per (owner, ip) so a double-submit race cannot slip
    -- past the limit; count + record in the same transaction.
    perform pg_advisory_xact_lock(
        hashtextextended(p_owner_id || ':' || p_ip_hash, 0));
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
    -- the quiz asks no name (email last, Monarch pattern).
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
    else
        update crm_contacts
        set notes = v_note, updated_at = now()
        where owner_id = p_owner_id and id = v_contact_id;
    end if;

    select id into v_tag_id
    from crm_tags
    where owner_id = p_owner_id and lower(trim(name)) = 'rental-quiz'
    limit 1;
    if v_tag_id is null then
        v_tag_id := 'crm_tag_' || gen_random_uuid()::text;
        insert into crm_tags (owner_id, id, name)
        values (p_owner_id, v_tag_id, 'rental-quiz');
    end if;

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
