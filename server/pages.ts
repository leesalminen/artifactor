import { diff3Merge } from "node-diff3";
import { APP_URL, LIMITS } from "./config.ts";
import { need, proofFor, tell, versionFor, type Page, type Role } from "./access.ts";
import { mayMake, type User } from "./auth.ts";
import { getBlob, keep, letGo, release, type Held } from "./blobs.ts";
import { batch, hub, J, one, q } from "./platform.ts";
import { asksSecrets, readPage, type Manifest } from "./page.ts";
import { allowing, asking, keysOf, markOf } from "./proxy.ts";
import { cleanPath, isText, limit, newId, notFound, Oops, serial, sha256, typeOf } from "./util.ts";

export interface FileEntry { hash: string; size: number; type: string }
export type Files = Record<string, FileEntry>;
export interface Version { page_id: string; n: number; author_id: string | null; via: string; note: string; files: Files; manifest: Manifest; proof: any; made: number }

export const pageUrl = (p: { id: string; slug?: string | null }) => `${APP_URL}/a/${p.slug ?? p.id}`;
export const KINDS = ["page", "dashboard", "deck", "doc", "sheet", "board", "design", "app", "game", "explainer", "poster", "site"] as const;
/** What people and agents call these kinds. Asking for "slides" should just work. */
const ALSO: Record<string, (typeof KINDS)[number]> = {
  slides: "deck", slide: "deck", slideshow: "deck", presentation: "deck", pitch: "deck", "pitch-deck": "deck", keynote: "deck",
  document: "doc", report: "doc", memo: "doc", proposal: "doc", article: "doc", essay: "doc", letter: "doc", spec: "doc", brief: "doc", postmortem: "doc", notes: "doc", guide: "doc", policy: "doc",
  spreadsheet: "sheet", table: "sheet", budget: "sheet", whiteboard: "board", diagram: "board", flowchart: "board", retro: "board", mindmap: "board",
  canvas: "design", mockup: "design", mockups: "design", wireframe: "design", wireframes: "design", prototype: "design", screens: "design", ui: "design", storyboard: "design", compare: "design",
  tool: "app", application: "app", form: "app", calculator: "app", poll: "app", tracker: "app", quiz: "app", survey: "app", rsvp: "app",
  report_dashboard: "dashboard", metrics: "dashboard", analytics: "dashboard", website: "site", homepage: "site", landing: "page", "landing-page": "page", webpage: "page", invitation: "page", invite: "page", menu: "page",
  chart: "page", graph: "page", plan: "page", roadmap: "page", timeline: "page", schedule: "page", notice: "page", summary: "page", programme: "page", infographic: "page", flyer: "poster", card: "poster", cover: "poster", banner: "poster", tutorial: "explainer", lesson: "explainer", interactive: "explainer", simulation: "explainer", visualization: "explainer", visualisation: "explainer", arcade: "game", puzzle: "game",
};
export const asKind = (s: unknown): (typeof KINDS)[number] | undefined => {
  const k = String(s ?? "").trim().toLowerCase().replace(/\s+/g, "-"), one = (w: string) => ((KINDS as readonly string[]).includes(w) ? (w as (typeof KINDS)[number]) : Object.hasOwn(ALSO, w) ? ALSO[w] : undefined);
  if (one(k)) return one(k);
  // "One-page report", "support dashboard", "launch page": the last word that means something says what it is.
  if (/^(one|single|1)-?page/.test(k)) return "page";
  return k.split(/[^a-z]+/).reverse().map(one).find(Boolean);
};

const parsed = (v: any): Version => ({ ...v, files: JSON.parse(v.files), manifest: JSON.parse(v.manifest), proof: v.proof ? JSON.parse(v.proof) : null });
export async function getVersion(id: string, n: number): Promise<Version> {
  const v = await one("select * from versions where page_id = ? and n = ?", [id, n]);
  if (!v) throw notFound(`Version ${n}`);
  return parsed(v);
}
export async function readText(files: Files, path: string): Promise<string> {
  const f = files[path];
  if (!f) throw notFound(`The file "${path}"`);
  if (!isText(f.type)) throw new Oops(400, "not_text", `"${path}" is ${f.type}, not text.`);
  return (await getBlob(f.hash))!.toString("utf8");
}
const judged = new Map<string, boolean>();
/** A page that asks for passwords or card numbers can't be handed to strangers: that's what a phishing page is. Every version that a link is about to serve passes here, whole. */
export async function safeToShare(files: Files) {
  for (const [path, f] of Object.entries(files)) {
    if (!/^(text\/html|image\/svg|application\/xml)/.test(f.type)) continue;
    let asks = judged.get(f.hash);
    if (asks === undefined) {
      asks = asksSecrets(await readText(files, path));
      if (judged.size > 5000) judged.clear();
      judged.set(f.hash, asks);
    }
    if (asks) throw new Oops(422, "asks_secrets", `"${path}" has a password or card number field, so this page can only be shared with people you name. Remove the field, or keep the page private.`);
  }
}
const fresh = async (id: string) => (await one<Page>("select * from pages where id = ?", [id]))!;

/** Gives the page's hub the rules of the version people are served, then tells open windows. */
export async function goLive(p: Page, data: Record<string, unknown> = {}) {
  const v = await getVersion(p.id, versionFor(p, "viewer"));
  await hub(p.id).configure(v.manifest.db ?? {});
  await tell(p.id, "version", { live: p.live, pinned: p.pinned, ...data });
}

export interface PublishInput {
  id?: string; title?: string; about?: string; kind?: string; folder?: string | null;
  /** Path to content. null removes a file. */
  files?: Record<string, string | Uint8Array | null>;
  /** Exact replacements, applied to the live version. */
  edits?: { path?: string; find: string; replace: string; all?: boolean }[];
  /** The version this work started from. With it, newer changes by others are merged instead of lost. */
  base?: number;
  replaceAll?: boolean;
  note?: string; brand?: string | null; direction?: string; via: string;
  /** Shows that they gave the page's password, when that's how they may edit. */
  unlock?: string;
  /** The publisher wrote or sent all of this themselves. When that's the owner, the new API routes in it may use their keys. Never set for what page code publishes: it runs as whoever has the page open. */
  vouch?: boolean;
}
export interface PublishResult { page: Page; /** What the publisher may do here. */ role: Role; version: Version; created: boolean; merged?: string; unchanged?: boolean; /** Its brand changed. */ redressed?: boolean }

export async function publish(user: User, input: PublishInput): Promise<PublishResult> {
  if (input.id) {
    const { page, role } = await need(input.id, user, "editor", input.unlock);
    if (page.deleted) throw new Oops(410, "deleted", "That page is in the trash. Restore it first.");
    return serial(`pub:${page.id}`, async () => {
      // With more than one server, two versions can race for the same number. The loser starts over from the new one.
      for (let tries = 0; ; tries++) try { return { ...(await republish(user, page.id, input)), role }; } catch (e) { if (tries > 3 || !/unique|constraint/i.test(String((e as Error).message))) throw e; }
    });
  }
  await mayAdd(user);
  const id = newId();
  try { return await first(user, id, input); } catch (e) { await release(id); throw e; }
}
/** Whether they may have one more page. */
async function mayAdd(user: User) {
  mayMake(user);
  if (!user.guest) return;
  const { n } = (await one<{ n: number }>("select count(*) n from pages where owner_id = ? and deleted is null", [user.id]))!;
  if (n >= LIMITS.guestPages) throw new Oops(402, "guest_limit", `A guest workspace holds ${LIMITS.guestPages} pages. Sign in with an email to keep going; everything here comes with you.`);
}
async function first(user: User, id: string, input: PublishInput): Promise<PublishResult> {
  const files = await store(id, user.id, {}, input.files ?? {}, []);
  const info = await inspect(files);
  const now = Date.now();
  const title = (input.title?.trim() || info.title || "Untitled").slice(0, 200);
  const brand = input.brand === null ? null : await resolveBrand(user, input.brand);
  await batch([
    [`insert into pages (id, owner_id, title, kind, about, brand_id, direction, folder, made, changed, ends) values (?,?,?,?,?,?,?,?,?,?,${ENDS})`, [id, user.id, title, kindOf(input.kind, info.kits), (input.about ?? info.description ?? "").slice(0, 600), brand, input.direction ?? info.look ?? null, input.folder?.slice(0, 60) ?? null, now, now, user.id]],
    ["insert into versions (page_id, n, author_id, via, note, files, manifest, made) values (?,1,?,?,?,?,?,?)", [id, user.id, input.via, (input.note ?? "First version").slice(0, 300), J(files), J(info.manifest), now]],
    ...(input.vouch ? allowing(id, user.id, keyed(info.manifest)) : []),
  ]);
  if (info.manifest.db) await hub(id).configure(info.manifest.db);
  return { page: await fresh(id), version: await getVersion(id, 1), role: "owner", created: true };
}

const keyed = (m: Manifest) => Object.values(m.api ?? {}).filter((r) => keysOf(r).length).map(markOf);
/** Of the routes that use a key, the ones no earlier version had. An owner who sends back a page an editor has changed isn't saying yes to what the editor added. */
async function newRoutes(id: string, m: Manifest): Promise<string[]> {
  const mine = keyed(m);
  if (!mine.length) return [];
  const had = new Set((await q<{ manifest: string }>("select distinct manifest from versions where page_id = ? and json_extract(manifest, '$.api') is not null", [id])).flatMap((v) => keyed(JSON.parse(v.manifest))));
  return mine.filter((h) => !had.has(h));
}

async function republish(user: User, id: string, input: PublishInput): Promise<Omit<PublishResult, "role">> {
  const added: string[] = [];
  let r: Omit<PublishResult, "role"> | undefined;
  try { return (r = await rewrite(user, id, input, added)); }
  // What was stored for a version that didn't come to be, or was only a step on the way to it, isn't kept.
  finally { const used = new Set(r && Object.values(r.version.files).map((f) => f.hash)); await letGo(id, added.filter((h) => !used.has(h))); }
}
async function rewrite(user: User, id: string, input: PublishInput, added: string[]): Promise<Omit<PublishResult, "role">> {
  const p = await fresh(id);
  const live = await getVersion(id, p.live);
  let files: Files = input.replaceAll ? {} : { ...live.files };
  let merged: string | undefined;

  if (input.files) {
    const incoming = { ...input.files };
    if (input.base && input.base < p.live) {
      const base = await getVersion(id, input.base);
      const names: string[] = [];
      for (const [path, mine] of Object.entries(incoming)) {
        const b = base.files[path], l = live.files[path];
        if (typeof mine !== "string" || !b || !l || b.hash === l.hash || !isText(l.type)) continue;
        incoming[path] = merge3(mine, await readText(base.files, path), await readText(live.files, path), path, p.live);
        names.push(path);
      }
      if (names.length) merged = `Someone published while you were working. Your changes to ${names.join(", ")} were merged with theirs.`;
    }
    files = await store(id, p.owner_id, files, incoming, added);
  }
  if (input.edits?.length) {
    const texts = new Map<string, string>();
    for (const [i, e] of input.edits.entries()) {
      const path = cleanPath(e.path ?? "index.html");
      const cur = texts.get(path) ?? (await readText(files, path));
      const count = e.find ? cur.split(e.find).length - 1 : 0;
      const where = `Edit ${i + 1} (${path})`;
      if (!count) throw new Oops(409, "edit_missed", `${where}: that text isn't in the live version. Nothing was changed. ${nearest(cur, e.find)}`);
      if (count > 1 && !e.all) throw new Oops(409, "edit_ambiguous", `${where}: that text appears ${count} times. Include more of the surrounding text, or set all: true. Nothing was changed.`);
      texts.set(path, e.all ? cur.split(e.find).join(e.replace) : cur.replace(e.find, () => e.replace));
    }
    files = await store(id, p.owner_id, files, Object.fromEntries(texts), added);
  }
  const info = await inspect(files);
  const brand = input.brand === undefined ? p.brand_id : input.brand === null ? null : await resolveBrand(user, input.brand);
  if (p.visibility !== "private") await safeToShare(files);
  const same = J(sorted(files)) === J(sorted(live.files));
  const title = (input.title?.trim() || (info.title && info.title !== (await titleOf(live)) ? info.title : p.title)).slice(0, 200);
  const now = Date.now();
  const update: [string, unknown[]] = ["update pages set title = ?, about = coalesce(?, about), kind = coalesce(?, kind), brand_id = ?, folder = coalesce(?, folder), changed = ? where id = ?",
    [title, input.about?.slice(0, 600) ?? null, input.kind ? kindOf(input.kind, info.kits) : null, brand, input.folder ?? null, now, id]];
  if (same) {
    await batch([update]);
    if (brand !== p.brand_id || title !== p.title) await tell(id, "version", { live: p.live, pinned: p.pinned });
    return { page: await fresh(id), version: live, created: false, unchanged: brand === p.brand_id, redressed: brand !== p.brand_id };
  }
  // An edit or a merge builds on what's live. While an editor's route waits there, the result could be half theirs.
  const mixed = (merged || input.edits?.length) && (await asking(p, live.manifest)).length;
  const n = await nextVersion(id), oks = input.vouch && user.id === p.owner_id && !mixed ? await newRoutes(id, info.manifest) : [];
  await batch([
    ["insert into versions (page_id, n, author_id, via, note, files, manifest, made) values (?,?,?,?,?,?,?,?)", [id, n, user.id, input.via, (input.note ?? "").slice(0, 300), J(files), J(info.manifest), now]],
    update,
    ["update pages set live = ? where id = ?", [n, id]],
    ...allowing(id, p.owner_id, oks),
  ]);
  const page = await fresh(id);
  await goLive(page, { by: user.id, note: input.note ?? "" });
  return { page, version: await getVersion(id, n), created: false, merged, redressed: brand !== p.brand_id };
}
const nextVersion = async (id: string) => ((await one<{ n: number }>("select max(n) n from versions where page_id = ?", [id]))!.n ?? 0) + 1;

export async function restore(user: User, ref: string, n: number, unlock?: string) {
  const { page } = await need(ref, user, "editor", unlock);
  const v = await getVersion(page.id, n);
  if (page.visibility !== "private") await safeToShare(v.files);
  const next = await nextVersion(page.id), now = Date.now();
  await batch([
    ["insert into versions (page_id, n, author_id, via, note, files, manifest, proof, made) values (?,?,?,'app',?,?,?,?,?)", [page.id, next, user.id, `Back to version ${n}`, J(v.files), J(v.manifest), v.proof ? J(v.proof) : null, now]],
    ["update pages set live = ?, changed = ? where id = ?", [next, now, page.id]],
  ]);
  await goLive(await fresh(page.id), { by: user.id });
  return next;
}

/** A copy is the caller's own: same files and uploads, none of the data, comments or sharing. */
/** Until someone claims an unnamed publisher's work, everything they add ends with it. */
const ENDS = "(select max(ends) from pages where owner_id = ?)";

export async function fork(user: User, ref: string, unlock?: string) {
  const { page, role } = await need(ref, user, "viewer", unlock);
  limit(`fork:${user.id}`, 20, 40);
  await mayAdd(user);
  const v = await getVersion(page.id, versionFor(page, role));
  const id = newId(), now = Date.now(), pf = proofFor(v, page, user);
  const ups = await q("select * from uploads where page_id = ?", [page.id]);
  const pics = [...Object.values((pf?.shots ?? {}) as Record<string, string>), ...(page.thumb ? [page.thumb] : [])];
  const sizes = new Map((await q<Held>("select hash, size from refs where owner = ?", [page.id])).map((r) => [r.hash, r.size]));
  await keep(id, user.id, [...Object.values(v.files), ...ups.map((x) => ({ hash: x.hash, size: x.size })), ...pics.map((hash) => ({ hash, size: sizes.get(hash) ?? 0 }))]);
  await batch([
    [`insert into pages (id, owner_id, title, kind, about, brand_id, thumb, forked_from, made, changed, ends) values (?,?,?,?,?,?,?,?,?,?,${ENDS})`, [id, user.id, `${page.title} (copy)`.slice(0, 200), page.kind, page.about, page.owner_id === user.id ? page.brand_id : null, page.thumb, page.id, now, now, user.id]],
    ["insert into versions (page_id, n, author_id, via, note, files, manifest, proof, made) values (?,1,?,'app',?,?,?,?,?)", [id, user.id, `Copied from ${page.title}`.slice(0, 300), J(v.files), J(v.manifest), pf ? J({ ...pf, by: user.id }) : null, now]],
    // Uploads are found by the end of their id, so links in the copied files keep working.
    ...ups.map((u): [string, unknown[]] => ["insert into uploads (id, page_id, hash, type, name, size, author_id, made) values (?,?,?,?,?,?,?,?)", [`${id}.${u.id.split(".").pop()}`, id, u.hash, u.type, u.name, u.size, user.id, now]]),
    // A copy of one's own page may do what the page may. One of someone else's page has to ask.
    ["insert into route_oks (page_id, owner_id, hash, made) select ?, owner_id, hash, ? from route_oks where page_id = ? and owner_id = ?", [id, now, page.id, user.id]],
  ]);
  if (v.manifest.db) await hub(id).configure(v.manifest.db);
  return id;
}

/** Checks everything first, then keeps it for the page. `added` collects what the page didn't hold before. */
async function store(id: string, ownerId: string, files: Files, incoming: Record<string, string | Uint8Array | null>, added: string[]): Promise<Files> {
  const out = { ...files }, sent: (Held & { bytes: Uint8Array })[] = [];
  let total = 0;
  for (const [raw, content] of Object.entries(incoming)) {
    const p = cleanPath(raw);
    if (content === null) { delete out[p]; continue; }
    const bytes = Buffer.from(content as any);
    total += bytes.length;
    if (bytes.length > LIMITS.fileBytes) throw new Oops(413, "too_big", `"${p}" is ${(bytes.length / 1048576).toFixed(1)} MB. A file can be up to ${LIMITS.fileBytes / 1048576} MB.`);
    if (total > LIMITS.publishBytes) throw new Oops(413, "too_big", `That's more than ${LIMITS.publishBytes / 1048576} MB in one go. Send it in several publishes to the same id.`);
    const hash = sha256(bytes), size = bytes.length;
    sent.push({ hash, size, bytes });
    out[p] = { hash, size, type: typeOf(p) };
  }
  if (Object.keys(out).length > LIMITS.filesPerVersion) throw new Oops(413, "too_many", `A page can hold ${LIMITS.filesPerVersion} files.`);
  added.push(...(await keep(id, ownerId, sent)));
  return out;
}
async function inspect(files: Files) {
  if (!files["index.html"]) throw new Oops(400, "no_index", 'A page needs an "index.html" file.');
  const html = await readText(files, "index.html");
  if (!html.trim()) throw new Oops(400, "empty", "index.html is empty.");
  return readPage(html);
}
const titleOf = async (v: Version) => readPage(await readText(v.files, "index.html")).title;
const sorted = (f: Files) => Object.entries(f).map(([k, v]) => [k, v.hash]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
const kindOf = (kind: string | undefined, kits: string[]) =>
  asKind(kind) ?? (["deck", "board", "sheet", "doc"].find((k) => kits.includes(k)) ?? (kits.includes("canvas") ? "design" : "page"));

async function resolveBrand(user: User, ref: string | undefined): Promise<string | null> {
  if (ref === undefined) return (await one<{ id: string }>("select id from brands where owner_id = ? and is_default = 1", [user.id]))?.id ?? null;
  if (/^(none|off)$/i.test(ref)) return null;
  const b = await one<{ id: string }>("select id from brands where owner_id = ? and (id = ? or lower(name) = lower(?)) limit 1", [user.id, ref, ref]);
  if (!b) throw notFound(`The brand "${ref}"`);
  return b.id;
}

function merge3(mine: string, base: string, theirs: string, path: string, live: number) {
  const parts = diff3Merge(mine.split("\n"), base.split("\n"), theirs.split("\n"), { excludeFalseConflicts: true });
  const conflicts = parts.filter((p) => p.conflict);
  if (!conflicts.length) return parts.flatMap((p) => p.ok!).join("\n");
  const show = conflicts.slice(0, 4).map((p) => `Theirs (live):\n${p.conflict!.b.slice(0, 12).join("\n")}\nYours:\n${p.conflict!.a.slice(0, 12).join("\n")}`).join("\n---\n");
  throw new Oops(409, "conflict", `Someone changed the same lines of ${path} while you were working. The live version is ${live}. Resolve these and publish again with base: ${live}. Nothing was changed.\n\n${show}`, { live });
}

/** When an edit misses, point at the closest line so the next try lands. */
function nearest(text: string, find: string) {
  const want = find.split("\n").map((l) => l.trim()).find((l) => l.length > 5);
  if (!want) return "";
  const grams = (s: string) => new Set(Array.from({ length: Math.max(0, s.length - 2) }, (_, i) => s.slice(i, i + 3)));
  const g = grams(want);
  let best = { score: 0, line: 0, text: "" };
  text.split("\n").forEach((l, i) => {
    if (l.length > 2000) return;
    const h = grams(l.trim());
    let hit = 0;
    for (const x of g) if (h.has(x)) hit++;
    const score = hit / Math.max(g.size, h.size, 1);
    if (score > best.score) best = { score, line: i + 1, text: l.trim() };
  });
  return best.score > 0.45 ? `The closest line is ${best.line}: ${best.text.slice(0, 300)}` : "Read the file again; it has changed.";
}
