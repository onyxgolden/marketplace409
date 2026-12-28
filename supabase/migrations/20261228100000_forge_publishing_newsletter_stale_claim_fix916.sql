-- FORGE Publishing #916 fix-forward (Muse lane, Jason Dec 28, 2026) --
-- newsletter send-time recipient/content mismatch + durable claim
-- (ChatGPT post-merge re-review of slice 4, NEEDS CHANGES P1).
--
-- What this adds, all file-only until Jason's separate apply word;
-- FORGE_PUBLISHING_EMAIL_ENABLED stays OFF and nothing sends:
--   * publishing_newsletter_sends.post_excerpt +
--     post_snapshot_hash -- title/slug/excerpt are snapshotted at
--     queue time and bound by a SHA-256 hash. Dispatch renders ONLY
--     the snapshot, refuses a missing/tampered snapshot, and
--     re-checks the live post's eligibility per recipient, so a post
--     flipped to paid/draft (or deleted) after queueing cannot leak
--     a restricted excerpt to free recipients. Sends queued before
--     this migration have a NULL hash and are refused at dispatch
--     (re-queue) rather than rendered from live content.
--   * publishing_newsletter_deliveries.claim_token / claimed_at /
--     claim_expires_at -- one dispatcher atomically claims a delivery
--     with a single conditional UPDATE (status queued/failed +
--     attempts unchanged + no unexpired claim); outcome writes are
--     conditional on the claim token, so parallel dispatch cannot
--     double-call the provider or write stale attempts. An expired
--     claim (crashed dispatcher / unknown outcome) may be reclaimed;
--     the provider idempotency id is the delivery id, so a reclaim
--     re-presents the same key.
--   * publishing_newsletter_unsubscribe is replaced so a token only
--     suppresses when the member's CURRENT email still equals the
--     delivery email: an old token must not silently suppress a
--     member who has since changed address (different recipient
--     identity). Same no-oracle answer either way, service_role only.
--
-- Timestamp 20261228100000 chosen to avoid the 20261228070000
-- collision between the #936/#937 lanes (flagged in the PR body for
-- merge-order rename). Apply AFTER
-- 20261226210000_forge_publishing_newsletter.sql.
--
-- FILE ONLY -- applying to production needs Jason's separate word.

alter table publishing_newsletter_sends
    add column if not exists post_excerpt text;
alter table publishing_newsletter_sends
    add column if not exists post_snapshot_hash text
        check (post_snapshot_hash is null
            or post_snapshot_hash ~ '^[0-9a-f]{64}$');

alter table publishing_newsletter_deliveries
    add column if not exists claim_token text;
alter table publishing_newsletter_deliveries
    add column if not exists claimed_at timestamptz;
alter table publishing_newsletter_deliveries
    add column if not exists claim_expires_at timestamptz;

-- Claim fields are all-or-none: a token without an expiry would
-- wedge the delivery forever, an expiry without a token is noise.
alter table publishing_newsletter_deliveries
    drop constraint if exists publishing_newsletter_deliveries_claim_shape;
alter table publishing_newsletter_deliveries
    add constraint publishing_newsletter_deliveries_claim_shape
    check ((claim_token is null) = (claimed_at is null)
        and (claim_token is null) = (claim_expires_at is null));

create index if not exists idx_publishing_newsletter_deliveries_claim_expiry
    on publishing_newsletter_deliveries(claim_expires_at)
    where claim_token is not null;

-- ---------------------------------------------------------------------------
-- Unsubscribe: identity-bound token lookup, stamp once, same answer
-- either way. The member is only stamped while their current email
-- still equals the address the token was issued to.
-- ---------------------------------------------------------------------------

create or replace function public.publishing_newsletter_unsubscribe(
    p_token_hash text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
    v_owner_id text;
    v_member_id text;
    v_delivery_email text;
begin
    if p_token_hash is null or length(trim(p_token_hash)) = 0 then
        return true;
    end if;
    select owner_id, member_id, email
        into v_owner_id, v_member_id, v_delivery_email
    from publishing_newsletter_deliveries
    where unsubscribe_token_hash = p_token_hash
    limit 1;
    if v_member_id is not null then
        update publishing_members
        set unsubscribed_at = coalesce(unsubscribed_at, now()),
            updated_at = now()
        where owner_id = v_owner_id
          and id = v_member_id
          and lower(btrim(email)) = v_delivery_email;
    end if;
    -- Same result for matched, already-unsubscribed, identity-changed,
    -- and unknown tokens: no oracle for probing which tokens exist.
    return true;
end;
$$;

revoke all on function public.publishing_newsletter_unsubscribe(text) from public;
revoke all on function public.publishing_newsletter_unsubscribe(text) from anon;
revoke all on function public.publishing_newsletter_unsubscribe(text) from authenticated;
grant execute on function public.publishing_newsletter_unsubscribe(text) to service_role;
