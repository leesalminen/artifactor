import type { Db } from "./platform.ts";

/** Times are milliseconds since 1970. JSON is text. Once a server has real data on it, don't edit a step: add another. */
const STEPS: string[][] = [
  [
    `create table users (id text primary key, email text unique, name text not null, guest integer not null default 1, admin integer not null default 0, made integer not null)`,
    `create table sessions (hash text primary key, user_id text not null, ends integer not null)`,
    `create table login_codes (email text primary key, hash text not null, tries integer not null default 0, ends integer not null)`,
    `create table tokens (id text primary key, hash text unique not null, user_id text not null, name text not null, kind text not null, scope text not null, client_id text, resource text, made integer not null, used integer, ends integer)`,
    `create index tokens_user on tokens (user_id)`,
    `create table oauth_clients (id text primary key, name text not null, redirects text not null, made integer not null)`,
    `create table oauth_codes (hash text primary key, client_id text not null, client_name text not null, user_id text not null, redirect text not null, challenge text not null, resource text, scope text not null, ends integer not null)`,
    `create table secrets (user_id text not null, name text not null, value text not null, host text not null, made integer not null, primary key (user_id, name))`,

    `create table brands (id text primary key, owner_id text not null, name text not null, rev integer not null default 1, spec text not null, is_default integer not null default 0, made integer not null, changed integer not null)`,
    `create index brands_owner on brands (owner_id)`,
    `create table brand_revs (brand_id text not null, rev integer not null, spec text not null, made integer not null, primary key (brand_id, rev))`,

    `create table pages (id text primary key, owner_id text not null, title text not null, kind text not null default 'page', about text not null default '', slug text unique,
      live integer not null default 1, pinned integer, visibility text not null default 'private', link_role text not null default 'viewer', password text, share_ends integer,
      brand_id text, folder text, listed integer not null default 0, starred integer not null default 0, thumb text, direction text, forked_from text, views integer not null default 0,
      held text, made integer not null, changed integer not null, ends integer, deleted integer)`,
    `create index pages_owner on pages (owner_id, changed desc)`,
    `create index pages_listed on pages (listed, changed desc)`,
    `create table versions (page_id text not null, n integer not null, author_id text, via text not null, note text not null default '', files text not null, manifest text not null default '{}', proof text, made integer not null, primary key (page_id, n))`,
    `create table grants (page_id text not null, email text not null, role text not null, made integer not null, primary key (page_id, email))`,
    `create index grants_email on grants (email)`,
    `create table visits (page_id text not null, day text not null, user_id text not null, n integer not null default 1, last integer not null, primary key (page_id, day, user_id))`,

    `create table threads (id text primary key, page_id text not null, version integer not null, anchor text, author_id text not null, resolved integer, made integer not null)`,
    `create index threads_page on threads (page_id, made)`,
    `create table comments (id text primary key, thread_id text not null, author_id text not null, via text, body text not null, made integer not null)`,
    `create index comments_thread on comments (thread_id, made)`,

    `create table uploads (id text primary key, page_id text, brand_id text, hash text not null, type text not null, name text not null, size integer not null, author_id text, made integer not null)`,
    `create index uploads_page on uploads (page_id)`,
    `create table refs (hash text not null, owner text not null, primary key (hash, owner))`,
    `create index refs_owner on refs (owner)`,
    `create table reports (id text primary key, page_id text not null, reason text not null, by_user text, made integer not null, closed integer)`,
  ],
  [
    // Every address that opens a page's content carries this number, and changing who can open the page changes it.
    `alter table pages add column access_rev integer not null default 1`,
    // Pictures of pages with records used to be taken as the owner. The next proof takes one that anyone may see.
    `update pages set thumb = null where id in (select page_id from versions where json_extract(manifest, '$.db') is not null)`,
  ],
  [
    // How big what's kept is, so that a workspace's storage can be added up. Pictures from old proofs aren't known and count as nothing.
    `alter table refs add column size integer not null default 0`,
    `update refs set size = coalesce((select max(json_extract(f.value, '$.size')) from versions v, json_each(v.files) f where v.page_id = refs.owner and json_extract(f.value, '$.hash') = refs.hash), (select max(u.size) from uploads u where u.hash = refs.hash), 0)`,
    `create index users_guests on users (id) where guest = 1`,
    // API routes that may use the owner's keys, by what exactly they do. A new owner starts with none.
    `create table route_oks (page_id text not null, owner_id text not null, hash text not null, made integer not null, primary key (page_id, owner_id, hash))`,
  ],
];

export async function migrate(db: Db) {
  await db.q("create table if not exists schema_steps (n integer primary key)");
  const done = new Set((await db.q<{ n: number }>("select n from schema_steps")).map((r) => r.n));
  for (let n = 0; n < STEPS.length; n++) if (!done.has(n)) await db.batch([...STEPS[n].map((s): [string] => [s]), ["insert into schema_steps (n) values (?)", [n]]]);
}
