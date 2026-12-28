-- FORGE Notifications fix-forward (#899 post-merge re-review, Dec 28,
-- 2026) -- atomic/resumable payment_failed delivery plan.
--
-- The defect: queuePaymentFailedNotification inserted the
-- dedupe-bearing notification first, then read preferences, then
-- inserted delivery rows as separate PostgREST calls. A transient
-- failure after the first insert left a notification with no delivery
-- rows; the helper swallowed the error, the Stripe webhook settled,
-- and every replay died on the dedupe unique index without repairing
-- the plan -- the owner's payment-failure email was permanently lost.
--
-- The fix, in the database where the guarantee belongs:
--   1. queue_payment_failed_notification(...) does the whole plan in
--      ONE transaction: verify the exact owner subscriber, insert the
--      notification (or find the existing one by exact
--      owner_id + dedupe_key), read that subscriber's payment_failed
--      preferences, and insert any missing in_app/email delivery
--      rows. A failure anywhere rolls back everything; a replay of
--      the same event+subscriber repairs a legacy partial plan
--      (notification present, deliveries missing) instead of hitting
--      UNIQUE_VIOLATION. Delivery ids are deterministic per
--      notification+channel, so the provider idempotency key
--      (rental-<delivery id>) is stable across repair/replay.
--   2. A unique index on (owner_id, notification_id, channel): one
--      delivery row per channel per notification, so concurrent
--      webhook + repair-sweep runs cannot double-plan a channel.
--      (Retry updates the existing row; planDeliveries already
--      dedupes channels, so no legitimate flow writes two.)
--   3. list_incomplete_payment_failed_notifications(...) is the
--      durable recovery scan, independent of the settled Stripe
--      event: payment_failed notifications missing a channel row, or
--      whose email row queued but was never attempted (crash between
--      commit and dispatch) and is old enough not to race a live
--      webhook dispatch. A cron sweep repairs + dispatches them.
--
-- Both functions are service_role only (the webhook/sweep client);
-- authenticated/anon/public get nothing. Preference semantics mirror
-- planDeliveries in src/domains/notifications/notifications.js
-- exactly (default-on, explicit opt-out suppresses, inbox row always
-- exists). Sending stays behind FORGE_NOTIFICATIONS_EMAIL_ENABLED
-- (default off) in the application layer -- this migration activates
-- nothing.
--
-- FILE ONLY -- applying this to production needs Jason's separate
-- word, same as slices 1+2 (20261225130000 / 20261225140000), which
-- must be applied first. Production untouched by this change.

create unique index if not exists uq_notification_deliveries_owner_notification_channel
    on notification_deliveries(owner_id, notification_id, channel);

create or replace function public.queue_payment_failed_notification(
    p_owner_id text,
    p_subscriber_id text,
    p_dedupe_key text,
    p_title text,
    p_body text,
    p_link_path text,
    p_now timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
    v_notification_id text;
    v_existing_subscriber_id text;
    v_created boolean := false;
    v_inserted integer := 0;
    v_channel text;
    v_enabled boolean;
    v_status text;
    v_detail text;
    v_attempted_at timestamptz;
begin
    if coalesce(trim(p_owner_id), '') = ''
        or coalesce(trim(p_subscriber_id), '') = ''
        or coalesce(trim(p_dedupe_key), '') = ''
        or coalesce(trim(p_title), '') = '' then
        raise exception 'queue_payment_failed_notification requires owner, subscriber, dedupe key, and title';
    end if;

    -- Exact event+subscriber: the recipient must be an owner-kind
    -- subscriber of this workspace. Never invent a recipient, never
    -- plan into another owner's workspace.
    if not exists (
        select 1 from notification_subscribers
        where owner_id = p_owner_id and id = p_subscriber_id and kind = 'owner'
    ) then
        raise exception 'owner subscriber not found for payment_failed notification';
    end if;

    insert into notifications (
        owner_id, id, subscriber_id, category, title, body, link_path,
        dedupe_key, read_at, created_at, updated_at
    ) values (
        p_owner_id,
        'notification_' || md5(p_owner_id || ':' || p_dedupe_key),
        p_subscriber_id, 'payment_failed', p_title, p_body, p_link_path,
        p_dedupe_key, null, p_now, p_now
    )
    on conflict (owner_id, dedupe_key) where dedupe_key is not null
    do nothing
    returning id into v_notification_id;

    if v_notification_id is not null then
        v_created := true;
    else
        -- Replay/repair: the exact existing row for this event. The
        -- dedupe key embeds the subscriber id; a mismatch means the
        -- key was reused for someone else -- refuse, do not repair
        -- another subscriber's plan.
        select id, subscriber_id into v_notification_id, v_existing_subscriber_id
        from notifications
        where owner_id = p_owner_id and dedupe_key = p_dedupe_key;
        if v_notification_id is null then
            raise exception 'payment_failed notification vanished during queue';
        end if;
        if v_existing_subscriber_id is distinct from p_subscriber_id then
            raise exception 'payment_failed dedupe key belongs to a different subscriber';
        end if;
    end if;

    -- Delivery plan, same transaction, preferences read inside it:
    -- insert only the channels that are missing, so a complete plan
    -- is untouched and a partial legacy plan is completed.
    foreach v_channel in array array['in_app', 'email'] loop
        select enabled into v_enabled
        from notification_preferences
        where owner_id = p_owner_id
          and subscriber_id = p_subscriber_id
          and category = 'payment_failed'
          and channel = v_channel;
        if found and v_enabled = false then
            v_status := 'suppressed';
            v_detail := 'Suppressed: '
                || case v_channel when 'in_app' then 'in-app' else 'email' end
                || ' is turned off for payment failed in this subscriber''s preferences. Nothing was sent.';
            v_attempted_at := null;
        elsif v_channel = 'in_app' then
            v_status := 'delivered';
            v_detail := 'Delivered to the in-app inbox.';
            v_attempted_at := p_now;
        else
            v_status := 'queued';
            v_detail := 'Queued for email delivery.';
            v_attempted_at := null;
        end if;

        insert into notification_deliveries (
            owner_id, id, notification_id, channel, status, detail,
            attempted_at, attempts, provider_message_id, created_at
        ) values (
            p_owner_id,
            'notification_delivery_' || md5(p_owner_id || ':' || v_notification_id || ':' || v_channel),
            v_notification_id, v_channel, v_status, v_detail,
            v_attempted_at, 0, null, p_now
        )
        on conflict (owner_id, notification_id, channel) do nothing;
        if found then
            v_inserted := v_inserted + 1;
        end if;
    end loop;

    return jsonb_build_object(
        'notification_id', v_notification_id,
        'created', v_created,
        'repaired', (not v_created) and v_inserted > 0,
        'deliveries', coalesce((
            select jsonb_agg(to_jsonb(d) order by
                case d.channel when 'in_app' then 0 else 1 end)
            from notification_deliveries d
            where d.owner_id = p_owner_id
              and d.notification_id = v_notification_id
        ), '[]'::jsonb)
    );
end;
$$;

revoke all on function public.queue_payment_failed_notification(text, text, text, text, text, text, timestamptz) from public;
revoke all on function public.queue_payment_failed_notification(text, text, text, text, text, text, timestamptz) from anon;
revoke all on function public.queue_payment_failed_notification(text, text, text, text, text, text, timestamptz) from authenticated;
grant execute on function public.queue_payment_failed_notification(text, text, text, text, text, text, timestamptz) to service_role;

create or replace function public.list_incomplete_payment_failed_notifications(
    p_limit integer default 100,
    p_queued_before timestamptz default null
)
returns jsonb
language sql
security definer
set search_path = public
set row_security = off
as $$
    select coalesce(jsonb_agg(row_to_json(incomplete)::jsonb
        order by incomplete.created_at, incomplete.notification_id), '[]'::jsonb)
    from (
        select
            n.owner_id,
            n.id as notification_id,
            n.subscriber_id,
            n.dedupe_key,
            n.title,
            n.body,
            n.link_path,
            n.created_at,
            array(
                select channel
                from unnest(array['in_app', 'email']) with ordinality as c(channel, ord)
                where not exists (
                    select 1 from notification_deliveries d
                    where d.owner_id = n.owner_id
                      and d.notification_id = n.id
                      and d.channel = c.channel
                )
                order by c.ord
            ) as missing_channels,
            exists (
                select 1 from notification_deliveries d
                where d.owner_id = n.owner_id
                  and d.notification_id = n.id
                  and d.channel = 'email'
                  and d.status = 'queued'
                  and d.attempts = 0
                  and d.created_at <= coalesce(p_queued_before, now() - interval '15 minutes')
            ) as email_queued_unattempted
        from notifications n
        where n.category = 'payment_failed'
          and n.dedupe_key is not null
          and n.subscriber_id is not null
          and (
              not exists (
                  select 1 from notification_deliveries d
                  where d.owner_id = n.owner_id and d.notification_id = n.id
                    and d.channel = 'in_app'
              )
              or not exists (
                  select 1 from notification_deliveries d
                  where d.owner_id = n.owner_id and d.notification_id = n.id
                    and d.channel = 'email'
              )
              or exists (
                  select 1 from notification_deliveries d
                  where d.owner_id = n.owner_id and d.notification_id = n.id
                    and d.channel = 'email'
                    and d.status = 'queued'
                    and d.attempts = 0
                    and d.created_at <= coalesce(p_queued_before, now() - interval '15 minutes')
              )
          )
        order by n.created_at, n.id
        limit least(greatest(coalesce(p_limit, 100), 1), 500)
    ) as incomplete;
$$;

revoke all on function public.list_incomplete_payment_failed_notifications(integer, timestamptz) from public;
revoke all on function public.list_incomplete_payment_failed_notifications(integer, timestamptz) from anon;
revoke all on function public.list_incomplete_payment_failed_notifications(integer, timestamptz) from authenticated;
grant execute on function public.list_incomplete_payment_failed_notifications(integer, timestamptz) to service_role;
