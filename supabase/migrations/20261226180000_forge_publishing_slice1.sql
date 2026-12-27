-- FORGE Publishing slice 1 (Muse lane, Jason Dec 26, 2026) -- posts/pages,
-- tags, authors + markdown editor admin (/forge/publishing).
--
-- Design reference: Ghost (MIT, whole repo; no enterprise folder) entity
-- shape only -- no code copied, FORGE-native tables. Later slices: public
-- rendering/SEO (anon published-only read path, public gate OFF), free
-- members, newsletter email (gate OFF), paid tiers (money lane).
--
-- Slice 1 has NO public surface: anon/public get nothing on every table,
-- forced RLS, has_workspace_access(owner_id) for authenticated (owner +
-- co-owner). Composite (owner_id, id) PKs and composite FKs mean a post
-- can never point at another workspace's tag/author, even on direct write.
--
-- Slug unique per owner across posts+pages (one namespace, like Ghost).
-- Tag name unique case-insensitively per owner; tag/author slugs unique.
-- Status pairing: draft => published_at null; scheduled/published =>
-- published_at set. Visibility stored now, enforced slices 3/5.
--
-- Delete rules: deleting a post removes only its tag/author assignments.
-- Deleting a tag/author removes only assignments; posts are kept. The API
-- states the counts in plain words.
--
-- FILE ONLY -- applying to production needs Jason's separate word.

create table if not exists publishing_authors (
    owner_id text not null,
    id text not null,
    display_name text not null check (length(trim(display_name)) > 0),
    slug text not null check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    bio text,
    email text check (email is null or email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
    user_id text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    unique (owner_id, slug)
);

create table if not exists publishing_tags (
    owner_id text not null,
    id text not null,
    name text not null check (length(trim(name)) > 0),
    slug text not null check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    color text check (color is null or color ~ '^#[0-9a-fA-F]{6}$'),
    description text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    unique (owner_id, slug)
);

create unique index if not exists idx_publishing_tags_owner_name_ci
    on publishing_tags(owner_id, lower(trim(name)));

create table if not exists publishing_posts (
    owner_id text not null,
    id text not null,
    kind text not null default 'post' check (kind in ('post', 'page')),
    title text not null check (length(trim(title)) > 0),
    slug text not null check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    body_markdown text not null default '',
    excerpt text,
    feature_image_url text
        check (feature_image_url is null or feature_image_url ~ '^https?://'),
    status text not null default 'draft'
        check (status in ('draft', 'published', 'scheduled')),
    visibility text not null default 'public'
        check (visibility in ('public', 'members', 'paid')),
    published_at timestamptz,
    meta_title text,
    meta_description text,
    canonical_url text
        check (canonical_url is null or canonical_url ~ '^https?://'),
    og_image_url text
        check (og_image_url is null or og_image_url ~ '^https?://'),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (owner_id, id),
    unique (owner_id, slug),
    check ((status = 'draft' and published_at is null)
        or (status in ('published', 'scheduled') and published_at is not null))
);

create table if not exists publishing_post_tags (
    owner_id text not null,
    id text not null,
    post_id text not null,
    tag_id text not null,
    created_at timestamptz not null default now(),
    primary key (owner_id, id),
    unique (owner_id, post_id, tag_id),
    foreign key (owner_id, post_id)
        references publishing_posts(owner_id, id) on delete cascade,
    foreign key (owner_id, tag_id)
        references publishing_tags(owner_id, id) on delete cascade
);

create table if not exists publishing_post_authors (
    owner_id text not null,
    id text not null,
    post_id text not null,
    author_id text not null,
    sort_order integer not null default 0,
    created_at timestamptz not null default now(),
    primary key (owner_id, id),
    unique (owner_id, post_id, author_id),
    foreign key (owner_id, post_id)
        references publishing_posts(owner_id, id) on delete cascade,
    foreign key (owner_id, author_id)
        references publishing_authors(owner_id, id) on delete cascade
);

create index if not exists idx_publishing_posts_owner_status
    on publishing_posts(owner_id, status, published_at desc);
create index if not exists idx_publishing_post_tags_owner_tag
    on publishing_post_tags(owner_id, tag_id);
create index if not exists idx_publishing_post_authors_owner_author
    on publishing_post_authors(owner_id, author_id);

alter table publishing_authors enable row level security;
alter table publishing_authors force row level security;
alter table publishing_tags enable row level security;
alter table publishing_tags force row level security;
alter table publishing_posts enable row level security;
alter table publishing_posts force row level security;
alter table publishing_post_tags enable row level security;
alter table publishing_post_tags force row level security;
alter table publishing_post_authors enable row level security;
alter table publishing_post_authors force row level security;

-- Default privileges grant broadly on new tables; take it back so
-- anon/public get nothing (slice 2 adds a narrow published-only path).
revoke all on table publishing_authors from public;
revoke all on table publishing_authors from anon;
grant select, insert, update, delete on table publishing_authors to authenticated;
revoke all on table publishing_tags from public;
revoke all on table publishing_tags from anon;
grant select, insert, update, delete on table publishing_tags to authenticated;
revoke all on table publishing_posts from public;
revoke all on table publishing_posts from anon;
grant select, insert, update, delete on table publishing_posts to authenticated;
revoke all on table publishing_post_tags from public;
revoke all on table publishing_post_tags from anon;
grant select, insert, update, delete on table publishing_post_tags to authenticated;
revoke all on table publishing_post_authors from public;
revoke all on table publishing_post_authors from anon;
grant select, insert, update, delete on table publishing_post_authors to authenticated;

drop policy if exists "publishing_authors_owner_all" on publishing_authors;
create policy "publishing_authors_owner_all" on publishing_authors
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

drop policy if exists "publishing_tags_owner_all" on publishing_tags;
create policy "publishing_tags_owner_all" on publishing_tags
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

drop policy if exists "publishing_posts_owner_all" on publishing_posts;
create policy "publishing_posts_owner_all" on publishing_posts
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

drop policy if exists "publishing_post_tags_owner_all" on publishing_post_tags;
create policy "publishing_post_tags_owner_all" on publishing_post_tags
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));

drop policy if exists "publishing_post_authors_owner_all" on publishing_post_authors;
create policy "publishing_post_authors_owner_all" on publishing_post_authors
    for all to authenticated
    using (has_workspace_access(owner_id))
    with check (has_workspace_access(owner_id));
