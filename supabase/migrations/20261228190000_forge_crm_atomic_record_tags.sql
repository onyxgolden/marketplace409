-- FORGE CRM fix-forward (#898 post-merge re-review, Dec 28, 2026) --
-- atomic record + tag writes.
--
-- The defect: contacts/companies POST inserted the record first and
-- only then validated/synced tag assignments, so an unknown tag id
-- returned 400 with the contact/company already committed (retry =
-- duplicate, contact emails are intentionally nonunique). PATCH
-- updated the record, then deleted all tag links in one request and
-- inserted replacements in another; an insert failure (e.g. a tag
-- deleted between validation and insert -- FK race) lost the
-- previous tag set and reported failure after the record mutation.
--
-- The fix: crm_save_record_with_tags(...) performs tag validation,
-- the record insert/update, link delete, and link insert in ONE
-- transaction. Any failure -- unknown/other-owner tag, FK race,
-- forced link-insert failure -- rolls back everything, so a retry
-- starts from the exact pre-save state. Security INVOKER: the
-- caller's RLS policies (has_workspace_access) govern every table
-- touched, exactly as the direct PostgREST writes did; execute is
-- granted to authenticated only (anon/public revoked). Record
-- columns are restricted to a per-kind allowlist; owner/id/timestamps
-- are set inside the function, never taken from the payload.
--
-- Routes call this RPC only when tag assignments are part of the
-- save (POST with tagIds, PATCH with tagIds present). Tag-free saves
-- stay single-statement writes. Until this file is applied, a
-- tag-bearing save gets the plain-words 503 not-applied response
-- (fail closed) instead of the old partial-write path.
--
-- FILE ONLY -- applying to production needs Jason's separate word.

create or replace function public.crm_save_record_with_tags(
    p_owner_id text,
    p_kind text,
    p_record_id text,
    p_is_new boolean,
    p_record jsonb,
    p_tag_ids text[]
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
    v_table text;
    v_key_field text;
    v_allowlist text[];
    v_cols text[];
    v_col text;
    v_sql text;
    v_row jsonb;
    v_tag_ids text[];
    v_found integer;
begin
    if p_kind = 'contact' then
        v_table := 'crm_contacts';
        v_key_field := 'contact_id';
        v_allowlist := array[
            'company_id', 'first_name', 'last_name', 'title', 'email',
            'phone', 'relationship', 'notes',
            'rental_tenant_id', 'rental_vendor_id', 'rental_contractor_id'];
    elsif p_kind = 'company' then
        v_table := 'crm_companies';
        v_key_field := 'company_id';
        v_allowlist := array[
            'name', 'kind', 'website', 'email', 'phone', 'city',
            'state', 'notes',
            'rental_vendor_id', 'rental_contractor_id', 'cost_company_name'];
    else
        raise exception 'crm_invalid_kind';
    end if;
    if length(trim(coalesce(p_owner_id, ''))) = 0
       or length(trim(coalesce(p_record_id, ''))) = 0 then
        raise exception 'crm_invalid_record';
    end if;

    -- Dedupe the desired set, then validate every tag belongs to
    -- this workspace BEFORE anything writes.
    select coalesce(array_agg(distinct t), array[]::text[])
      into v_tag_ids
      from unnest(coalesce(p_tag_ids, array[]::text[])) as t;
    if array_length(v_tag_ids, 1) is not null then
        select count(*) into v_found
        from crm_tags
        where owner_id = p_owner_id and id = any (v_tag_ids);
        if v_found <> array_length(v_tag_ids, 1) then
            raise exception 'crm_tag_not_found';
        end if;
    end if;

    -- Allowlisted columns actually present in the payload.
    v_cols := array[]::text[];
    foreach v_col in array v_allowlist loop
        if coalesce(p_record, '{}'::jsonb) ? v_col then
            v_cols := v_cols || v_col;
        end if;
    end loop;

    if p_is_new then
        v_sql := format(
            'insert into %I (owner_id, id, created_at, updated_at%s) '
            'values ($1, $2, now(), now()%s) returning to_jsonb(%I.*)',
            v_table,
            case when array_length(v_cols, 1) is null then ''
                 else ', ' || (select string_agg(quote_ident(c), ', ')
                               from unnest(v_cols) as c) end,
            case when array_length(v_cols, 1) is null then ''
                 else ', ' || (select string_agg(
                                   format('($3 ->> %L)', c), ', ')
                               from unnest(v_cols) as c) end,
            v_table);
        execute v_sql into v_row
            using p_owner_id, p_record_id, coalesce(p_record, '{}'::jsonb);
    else
        v_sql := format(
            'update %I set updated_at = now()%s '
            'where owner_id = $1 and id = $2 returning to_jsonb(%I.*)',
            v_table,
            case when array_length(v_cols, 1) is null then ''
                 else ', ' || (select string_agg(
                                   format('%I = ($3 ->> %L)', c, c), ', ')
                               from unnest(v_cols) as c) end,
            v_table);
        execute v_sql into v_row
            using p_owner_id, p_record_id, coalesce(p_record, '{}'::jsonb);
        if v_row is null then
            raise exception 'crm_record_not_found';
        end if;
    end if;

    -- Replace the tag set in the same transaction. A tag deleted
    -- after validation fails the link insert FK and rolls back the
    -- record write and the link delete with it.
    execute format(
        'delete from crm_tag_links where owner_id = $1 and %I = $2',
        v_key_field)
        using p_owner_id, p_record_id;
    if array_length(v_tag_ids, 1) is not null then
        execute format(
            'insert into crm_tag_links '
            '(owner_id, id, tag_id, %I, created_at) '
            'select $1, ''crm_tag_link_'' || gen_random_uuid()::text, '
            't, $2, now() from unnest($3) as t',
            v_key_field)
            using p_owner_id, p_record_id, v_tag_ids;
    end if;

    return v_row;
end;
$$;

revoke all on function public.crm_save_record_with_tags(text, text, text, boolean, jsonb, text[]) from public;
revoke all on function public.crm_save_record_with_tags(text, text, text, boolean, jsonb, text[]) from anon;
grant execute on function public.crm_save_record_with_tags(text, text, text, boolean, jsonb, text[]) to authenticated;
