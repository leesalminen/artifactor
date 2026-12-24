import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { setCookie } from "hono/cookie";
import { atLeast, findPage, need, proofFor, shotFrom, shotRef, tell, versionFor, type Page, type Role } from "./access.ts";
import { absorb, createGuest, createToken, endSession, ip, mayMake, sendCode, sessionUser, startSession, userFromBearer, verifyCode, visitor, type User } from "./auth.ts";
import { z } from "zod";
import { BrandSpec, brandNotes, compile, contract, deleteBrand, getBrand, googleFont, listBrands, palettes, brandFromSite, readTokens, saveBrand } from "./brands.ts";
import { getBlob, keep, letGo, release } from "./blobs.ts";
import { listThreads, removeThread, reply, resolve, startThread } from "./comments.ts";
import { ANONYMOUS, APP_ORIGIN, APP_URL, CONTENT_HOST, CONTENT_SCHEME, LIMITS, PRODUCT, SIGNUPS, SOURCE_URL } from "./config.ts";
import { lookCss } from "./craft.ts";
import { exportPage, FORMATS, type Format } from "./exports.ts";
import { unwrap } from "./hub.ts";
import { cookieIn, unlockName } from "./live.ts";
import { mcp } from "./mcp.ts";
import { oauth } from "./oauth.ts";
import { abilities, pageOp, people, person, uploadOut } from "./ops.ts";
import { readPage } from "./page.ts";
import { fork, getVersion, pageUrl, publish, readText, restore } from "./pages.ts";
import { batch, defer, hub, J, one, platform, q } from "./platform.ts";
import { describe, proof, type Proof } from "./proof.ts";
import { allow, asking, disallow } from "./proxy.ts";
import { contentUrl, ranged, serveContent } from "./serve.ts";
import { audience, grantsOf, share } from "./share.ts";
import { exportsOn, TOOLS } from "./tools.ts";
import { encrypt, escapeHtml, limit, newId, notFound, Oops, seal, sha256, sign, typeOf, unsign } from "./util.ts";

const DAY = 86400_000;
export const app = new Hono();

app.onError((e, c) => {
  if (e instanceof Oops) return c.json({ error: { code: e.code, message: e.message, ...e.extra } }, e.status);
  console.error(e);
  return c.json({ error: { code: "error", message: "Something went wrong on our side." } }, 500);
});

const FRAMES = `${CONTENT_SCHEME}://*.${CONTENT_HOST}`;
app.use(async (c, next) => {
  await next();
  const h = c.res.headers;
  if (h.get("content-type")?.startsWith("text/html")) {
    const embed = c.req.path.startsWith("/embed/");
    h.set("content-security-policy", `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: ${FRAMES}; media-src 'self'; font-src 'self'; connect-src 'self' ${APP_ORIGIN.replace(/^http/, "ws")}; frame-src 'self' ${FRAMES}; manifest-src 'self'; base-uri 'none';${c.req.path === "/authorize" ? "" : " form-action 'self';"} frame-ancestors ${embed ? "*" : "'none'"}`);
    if (!embed) h.set("x-frame-options", "DENY");
  }
  h.set("x-content-type-options", "nosniff");
  h.set("referrer-policy", "strict-origin-when-cross-origin");
});

// ---- Who is asking ----------------------------------------------------------------------------------

app.use("/api/*", async (c, next) => {
  // A browser with our cookie may only change things from our own pages.
  if (!/^(GET|HEAD|OPTIONS)$/.test(c.req.method) && !c.req.header("authorization")) {
    const o = c.req.header("origin");
    if (o ? o !== APP_ORIGIN : c.req.header("cookie")) throw new Oops(403, "bad_origin", "That request didn't come from this site.");
  }
  await next();
  if (!c.res.headers.has("cache-control")) c.res.headers.set("cache-control", "no-store");
});
/** Set when the token that was sent can only read. What it opens in turn may not do more than that. */
const READS = "reads", onlyReads = (c: Context) => !!c.get(READS as never);
/** Tokens that apps get by signing in open the tools and nothing else; ones made in Settings open the whole API. */
async function maybe(c: Context, tools = false): Promise<User | null> {
  if (c.req.header("authorization")) {
    const got = await userFromBearer(c.req.header("authorization"));
    if (!got || (got.token.kind === "oauth" && !tools)) throw new Oops(401, "bad_token", "That token isn't valid here. Make one in Settings.");
    if (got.token.scope === "read" && c.req.method !== "GET" && !(tools && TOOLS.find((t) => t.name === c.req.param("name"))?.reads)) throw new Oops(403, "read_only", "This token can only read.");
    limit(`user:${got.user.id}`, 300, 600);
    if (!got.token.scope.split(/\s+/).includes("write")) c.set(READS as never, true as never);
    return got.user;
  }
  return sessionUser(c);
}
const must = async (c: Context) => (await maybe(c)) ?? (() => { throw new Oops(401, "signed_out", "Sign in first."); })();
const someone = async (c: Context) => (c.req.header("authorization") ? must(c) : visitor(c));
const unlock = (c: Context) => (id: string) => cookieIn(c.req.header("cookie"), unlockName(id));
const at = async (c: Context, level: Role, user?: User | null) => need(c.req.param("id")!, user === undefined ? await maybe(c) : user, level, unlock(c)(c.req.param("id")!));
const body = async <T = any>(c: Context): Promise<T> => { try { return (await c.req.json()) as T; } catch { throw new Oops(400, "bad_json", "Send JSON."); } };
const accountOut = (u: User) => ({ id: u.id, email: u.email, name: u.name, guest: !!u.guest, admin: !!u.admin, color: person(u).color });
/** A proof as it leaves here: its pictures by names that open them. */
const proofOut = (pf: Proof | null, p: Page) => pf && { ...pf, by: undefined, private: undefined, shots: Object.fromEntries(Object.entries(pf.shots).map(([k, h]) => [k, shotRef(p, h)])) };
const pageOut = (p: Page) => ({ id: p.id, title: p.title, kind: p.kind, about: p.about, slug: p.slug, live: p.live, pinned: p.pinned, visibility: p.visibility, link_role: p.link_role, locked: !!p.password, share_ends: p.share_ends, brand_id: p.brand_id, folder: p.folder, listed: !!p.listed, starred: !!p.starred, thumb: p.thumb && shotRef(p, p.thumb), views: p.views, made: p.made, changed: p.changed, ends: p.ends, deleted: p.deleted, forked_from: p.forked_from, url: pageUrl(p) });

app.get("/api/config", (c) => c.json({ product: PRODUCT, url: APP_URL, content: FRAMES, signups: SIGNUPS, anonymous: ANONYMOUS, maxFile: LIMITS.fileBytes, source: SOURCE_URL }));
app.get("/api/me", async (c) => { const u = await maybe(c); return c.json({ user: u && accountOut(u) }); });
app.patch("/api/me", async (c) => {
  const u = await must(c), b = await body(c);
  if (typeof b.name === "string" && b.name.trim()) await q("update users set name = ? where id = ?", [b.name.trim().slice(0, 60), u.id]);
  return c.json({ user: accountOut((await one<User>("select * from users where id = ?", [u.id]))!) });
});
app.post("/api/me/delete", async (c) => {
  const u = await must(c), b = await body(c);
  if (b.confirm !== (u.email ?? u.name)) throw new Oops(400, "confirm", `Type ${u.email ?? u.name} to confirm.`);
  for (const p of await q<Page>("select * from pages where owner_id = ?", [u.id])) await erase(p.id);
  for (const b of await listBrands(u)) await deleteBrand(u, b.id);
  await batch([...["sessions", "tokens", "secrets"].map((t): [string, unknown[]] => [`delete from ${t} where user_id = ?`, [u.id]]), ["delete from users where id = ?", [u.id]]]);
  await endSession(c);
  return c.json({ ok: true });
});
app.post("/api/login", async (c) => { limit(`login:${ip(c)}`, 10, 20); return c.json(await sendCode((await body(c)).email ?? "", atHome(c))); });
/** Someone at the server's own machine: a loopback address, a local name, and nothing in between. */
const atHome = (c: Context) => LOCAL.test(new URL(APP_URL).hostname) && LOCAL.test((c.req.header("host") ?? "").replace(/:\d+$/, "")) && /^(::1|(::ffff:)?(127\.|172\.(1[6-9]|2\d|3[01])\.\d+\.1$))/.test(ip(c)) && !["x-forwarded-for", "x-real-ip", "forwarded", "via"].some((h) => c.req.header(h));
const LOCAL = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|[\w.-]+\.localhost)$/;
app.post("/api/login/verify", async (c) => {
  limit(`verify:${ip(c)}`, 20, 30);
  const b = await body(c), u = await verifyCode(b.email ?? "", b.code ?? "", await sessionUser(c));
  // Agents ask for a token; browsers get a cookie.
  if (b.token) return c.json({ user: accountOut(u), token: (await createToken(u.id, String(b.token).slice(0, 60), "api", "write")).raw });
  await startSession(c, u.id);
  return c.json({ user: accountOut(u) });
});
app.post("/api/logout", async (c) => { await endSession(c); return c.json({ ok: true }); });

// ---- Pages --------------------------------------------------------------------------------------------

app.get("/api/pages", async (c) => {
  const u = await maybe(c);
  if (!u) return c.json({ pages: [], folders: [] });
  const scope = c.req.query("scope") ?? "mine", find = c.req.query("q")?.trim(), folder = c.req.query("folder");
  const cond: string[] = ["(p.ends is null or p.ends > ?)"], args: unknown[] = [Date.now()];
  if (scope === "shared") { cond.push("p.owner_id <> ? and p.deleted is null and p.held is null and (p.id in (select page_id from grants where email in (?, ?)) or (p.visibility <> 'private' and p.id in (select page_id from visits where user_id = ?)))"); args.push(u.id, u.email ?? "", `*@${u.email?.split("@")[1] ?? ""}`, u.id); }
  else { cond.push(`p.owner_id = ? and p.deleted is ${scope === "trash" ? "not " : ""}null`); args.push(u.id); if (scope === "starred") cond.push("p.starred = 1"); }
  if (folder) { cond.push("p.folder = ?"); args.push(folder); }
  if (find) { cond.push("(p.title like ? escape '\\' or p.about like ? escape '\\')"); const like = `%${find.replace(/[\\%_]/g, "\\$&")}%`; args.push(like, like); }
  const rows = await q<Page & { owner: string; open: number }>(`select p.*, u.name owner, (select count(*) from threads t where t.page_id = p.id and t.resolved is null) open from pages p join users u on u.id = p.owner_id where ${cond.join(" and ")} order by p.changed desc limit ?`, [...args, Math.min(200, Number(c.req.query("limit")) || 100)]);
  const folders = (await q<{ folder: string; n: number }>("select folder, count(*) n from pages where owner_id = ? and deleted is null and folder is not null group by folder order by folder", [u.id]));
  return c.json({ pages: rows.map((r) => ({ ...pageOut(r), owner: r.owner, mine: r.owner_id === u.id, comments: r.open })), folders });
});

/** Publish. With no account and no cookie this still works: the page lasts a day and comes with a link to keep it. */
app.post("/api/pages", async (c) => {
  let u = await maybe(c), anon = false;
  if (!u) {
    mayPublishUnnamed(c);
    anon = !c.req.header("origin");
    u = anon ? await createGuest() : await visitor(c);
  }
  limit(`publish:${u.id}`, 30, 60);
  const b = await body(c);
  const r = await publish(u, { title: b.title, about: b.about, kind: b.kind, folder: b.folder, files: filesIn(b), brand: b.brand, note: b.note, direction: b.direction, via: b.via === "app" ? "app" : "api", vouch: true });
  const kept = r.created ? await untilClaimed(u, r.page.id, anon) : {};
  return c.json({ ...(await published(u, r, b.proof !== false)), ...kept }, 201);
});
function mayPublishUnnamed(c: Context) {
  if (!ANONYMOUS) throw new Oops(401, "signed_out", "This server needs an account. Make a token in Settings.");
  limit(`anon:${ip(c)}`, 3, 10);
}
/**
 * What whoever published without an account gets: a day, a token to keep working with, and a link that keeps everything.
 * Nobody is signed in as them, so a new page of theirs has to open for anyone with its address.
 */
async function untilClaimed(u: User, id: string, first: boolean) {
  const ends = first ? Date.now() + DAY : (await one<{ ends: number | null }>("select ends from pages where id = ?", [id]))?.ends;
  if (!ends) return {};
  if (first) await q("update pages set ends = ? where id = ?", [ends, id]);
  await share(u, id, { visibility: "link" });
  return { ...(first ? { token: (await createToken(u.id, "Until claimed", "api", "write", { days: 1 })).raw } : {}), claim_url: claimUrl(u.id), ends, note: "This page lasts 24 hours, and anyone with its address can open it. Give the claim_url to your person: opening it keeps the page in their account. Use the token to update it until then." };
}
export const claimUrl = (userId: string) => `${APP_URL}/claim/${sign({ claim: userId, exp: Date.now() + DAY })}`;
function filesIn(b: any): Record<string, string | Uint8Array | null> {
  const files: Record<string, string | Uint8Array | null> = {};
  if (typeof b.html === "string") files["index.html"] = b.html;
  for (const [k, v] of Object.entries(b.files ?? {}) as [string, any][]) files[k] = v === null ? null : typeof v === "string" ? v : Buffer.from(String(v.base64 ?? ""), "base64");
  return files;
}
async function published(u: User, r: Awaited<ReturnType<typeof publish>>, wait: boolean) {
  const had = r.unchanged ? proofFor(r.version, r.page, u) : null, run: Promise<Proof | null> = had ? Promise.resolve(had) : proof(r.page, r.version.n, { id: u.id, role: r.role });
  if (!wait) defer(run);
  const pf = wait ? await run.catch((e) => { console.error("proof:", e); return null; }) : null;
  // Read again: sharing can have changed since, and picture names go by that.
  const shown = pf && proofOut(pf, await findPage(r.page.id));
  return { id: r.page.id, url: pageUrl(r.page), version: r.version.n, merged: r.merged, unchanged: r.unchanged, ...(wait ? { proof: shown && { ...shown, shots: shotUrls(shown.shots) }, report: describe(pf) } : {}) };
}
const shotUrls = (s: Record<string, string>) => Object.fromEntries(Object.entries(s).map(([k, h]) => [k, `${APP_URL}/shot/${h}.jpg`]));

app.get("/api/pages/:id", async (c) => {
  const u = await someone(c), { page, role } = await at(c, "viewer", u);
  const n = c.req.query("v") && atLeast(role, "editor") ? Number(c.req.query("v")) : versionFor(page, role);
  const v = await getVersion(page.id, n);
  const mode = c.req.query("mode") === "embed" ? "embed" : c.req.query("mode") === "edit" && atLeast(role, "editor") && n === page.live ? "edit" : "view";
  if (c.req.query("visit") && page.owner_id !== u.id) {
    const day = new Date().toISOString().slice(0, 10);
    defer(batch([["insert into visits (page_id, day, user_id, last) values (?,?,?,?) on conflict do update set n = n + 1, last = excluded.last", [page.id, day, u.id, Date.now()]], ["update pages set views = views + 1 where id = ?", [page.id]]]));
  }
  const owner = (await people([page.owner_id]))[page.owner_id], brand = page.brand_id ? await one("select id, name, rev from brands where id = ?", [page.brand_id]) : null;
  const own = role === "owner";
  return c.json({
    page: { ...pageOut(page), ...(own ? {} : { folder: null, starred: false, views: undefined }) }, role, can: abilities(role), me: { ...person(u), role, can: abilities(role) }, owner,
    version: { n: v.n, note: v.note, made: v.made, via: v.via, proof: atLeast(role, "editor") ? proofOut(proofFor(v, page, u), page) : null, tweaks: v.manifest.tweaks ?? [], theme: v.manifest.theme ?? "auto", db: !!v.manifest.db, ai: !!v.manifest.ai, files: Object.keys(v.files).length },
    url: contentUrl(page, n, mode, role, own && c.req.query("brand") !== undefined ? c.req.query("brand") || null : page.brand_id, onlyReads(c)), mode, brand, audience: own ? await audience(page) : null,
    // Routes that wait for the owner's yes before they may use a key.
    asks: own ? await asking(page, v.manifest) : [],
  });
});
app.patch("/api/pages/:id", async (c) => {
  const u = await must(c), b = await body(c), { page, role } = await at(c, "editor", u);
  const set: [string, unknown][] = [];
  if (typeof b.title === "string" && b.title.trim()) set.push(["title", b.title.trim().slice(0, 200)]);
  if (typeof b.about === "string") set.push(["about", b.about.slice(0, 600)]);
  if (role === "owner") {
    if (b.folder !== undefined) set.push(["folder", b.folder ? String(b.folder).trim().slice(0, 60) : null]);
    if (b.starred !== undefined) set.push(["starred", Number(!!b.starred)]);
    if (b.brand !== undefined) set.push(["brand_id", b.brand ? (await getBrand(u, b.brand)).id : null]);
  }
  if (set.length) await q(`update pages set ${set.map(([k]) => `${k} = ?`).join(", ")} where id = ?`, [...set.map(([, v]) => v), page.id]);
  if (b.brand !== undefined || b.title) await tell(page.id, "version", { live: page.live, pinned: page.pinned, restyle: b.brand !== undefined });
  return c.json({ page: pageOut((await one<Page>("select * from pages where id = ?", [page.id]))!) });
});
app.put("/api/pages/:id", async (c) => {
  const u = await must(c), b = await body(c);
  limit(`publish:${u.id}`, 30, 60);
  const r = await publish(u, { id: (await at(c, "editor", u)).page.id, unlock: unlock(c)(c.req.param("id")), title: b.title, about: b.about, files: b.html || b.files ? filesIn(b) : undefined, edits: b.edits, base: b.base, replaceAll: !!b.replace_all, note: b.note, brand: b.brand, via: b.via === "app" ? "app" : "api", vouch: true });
  return c.json(await published(u, r, b.proof !== false));
});
app.delete("/api/pages/:id", async (c) => {
  const { page } = await at(c, "owner", await must(c));
  if (c.req.query("forever")) await erase(page.id);
  else { await q("update pages set deleted = ?, access_rev = access_rev + 1 where id = ?", [Date.now(), page.id]); await tell(page.id, "access"); }
  return c.json({ ok: true });
});
app.post("/api/pages/:id/undelete", async (c) => { const { page } = await at(c, "owner", await must(c)); await q("update pages set deleted = null where id = ?", [page.id]); return c.json({ ok: true }); });
export async function erase(id: string) {
  await hub(id).wipe();
  await batch([["delete from comments where thread_id in (select id from threads where page_id = ?)", [id]], ...["threads", "versions", "grants", "visits", "uploads", "reports", "route_oks"].map((t): [string, unknown[]] => [`delete from ${t} where page_id = ?`, [id]]), ["delete from pages where id = ?", [id]]]);
  await release(id);
}
app.post("/api/pages/:id/unlock", async (c) => {
  const p = await findPage(c.req.param("id"));
  limit(`unlock:${p.id}:${ip(c)}`, 6, 10);
  const p2 = seal(`${p.id}:${(await body(c)).password ?? ""}`);
  if (!p.password || p2 !== p.password) throw new Oops(403, "wrong_password", "That password doesn't match.");
  const secure = APP_URL.startsWith("https");
  setCookie(c, unlockName(p.id), sign({ unlock: p.id, p: p.password, exp: Date.now() + 7 * DAY }), { httpOnly: true, secure, sameSite: "Lax", path: "/", maxAge: 7 * 86400 });
  return c.json({ id: p.id });
});
app.post("/api/pages/:id/fork", async (c) => { const u = await someone(c); await at(c, "viewer", u); return c.json({ id: await fork(u, c.req.param("id"), unlock(c)(c.req.param("id"))) }, 201); });

app.get("/api/pages/:id/versions", async (c) => {
  const u = await maybe(c), { page } = await at(c, "editor", u);
  const rows = await q("select n, author_id, via, note, made, proof from versions where page_id = ? order by n desc limit 300", [page.id]);
  const who = await people(rows.map((r) => r.author_id));
  return c.json({ versions: rows.map((r) => { const all = r.proof ? JSON.parse(r.proof) : null, pf = proofFor({ proof: all }, page, u), pic = pf?.shots.desktop ?? (all?.by && all.shots.visitor); return { n: r.n, via: r.via, note: r.note, made: r.made, author: who[r.author_id] ?? null, thumb: pic ? shotRef(page, pic) : undefined, issues: pf ? pf.issues.filter((i: any) => i.level === "error").length : null }; }) });
});
app.get("/api/pages/:id/versions/:n", async (c) => {
  const u = await maybe(c), { page, role } = await at(c, "editor", u), v = await getVersion(page.id, Number(c.req.param("n")));
  return c.json({ n: v.n, files: Object.entries(v.files).map(([path, f]) => ({ path, size: f.size, type: f.type })), url: contentUrl(page, v.n, "view", role, page.brand_id, onlyReads(c)), proof: proofOut(proofFor(v, page, u), page) });
});
app.get("/api/pages/:id/source", async (c) => {
  const { page } = await at(c, "editor"), v = await getVersion(page.id, Number(c.req.query("v")) || page.live);
  return c.text(await readText(v.files, c.req.query("path") ?? "index.html"), 200, { "x-version": String(v.n), "content-type": "text/plain; charset=utf-8" });
});
app.post("/api/pages/:id/restore", async (c) => { const u = await must(c); await at(c, "editor", u); return c.json({ version: await restore(u, c.req.param("id"), Number((await body(c)).n), unlock(c)(c.req.param("id"))) }); });
app.post("/api/pages/:id/proof", async (c) => { const u = await must(c), { page, role } = await at(c, "editor", u); limit(`proof:${page.id}`, 6, 10); return c.json({ proof: proofOut(await proof(page, page.live, { id: u.id, role }), await findPage(page.id)) }); });

/** Words changed on the page itself, written back to exactly where they are in the source. */
app.post("/api/pages/:id/text", async (c) => {
  const u = await must(c), b = await body(c), { page } = await at(c, "editor", u);
  const src = await readText((await getVersion(page.id, Number(b.base))).files, "index.html");
  const [s, e] = [Number(b.start), Number(b.end)];
  if (!(s >= 0 && e >= s && e <= src.length) || typeof b.html !== "string") throw new Oops(400, "bad_range", "That edit doesn't match the page.");
  const r = await publish(u, { id: page.id, files: { "index.html": src.slice(0, s) + b.html + src.slice(e) }, base: Number(b.base), via: "app", unlock: unlock(c)(c.req.param("id")), note: "Edited text" });
  defer(proof(r.page, r.version.n, { id: u.id, role: r.role }));
  return c.json({ version: r.version.n });
});
app.post("/api/pages/:id/tweaks", async (c) => {
  const u = await must(c), b = await body(c), { page } = await at(c, "editor", u);
  const src = await readText((await getVersion(page.id, page.live)).files, "index.html"), info = readPage(src);
  if (!info.manifestSpan) throw new Oops(400, "no_tweaks", "This page has no tweaks.");
  const m = JSON.parse(src.slice(...info.manifestSpan));
  for (const [i, value] of Object.entries(b.values ?? {})) if (m.tweaks?.[Number(i)]) Object.assign(m.tweaks[Number(i)], { value, set: true });
  const r = await publish(u, { id: page.id, files: { "index.html": src.slice(0, info.manifestSpan[0]) + `\n${JSON.stringify(m, null, 2).replace(/</g, "\\u003c")}\n` + src.slice(info.manifestSpan[1]) }, via: "app", unlock: unlock(c)(c.req.param("id")), note: "Adjusted tweaks" });
  return c.json({ version: r.version.n });
});

/** The owner says which routes may use their keys. They name what they were shown, so a route changed in the meantime isn't let in. */
app.post("/api/pages/:id/routes", async (c) => {
  const { page } = await at(c, "owner", await must(c)), b = await body(c), marks = (x: unknown) => (Array.isArray(x) ? x.filter((m): m is string => /^[a-f0-9]{64}$/.test(m)).slice(0, 100) : []);
  const m = (await getVersion(page.id, page.live)).manifest, waiting = new Set((await asking(page, m)).map((a) => a.mark)), yes = marks(b.allow);
  if (yes.some((h) => !waiting.has(h))) throw new Oops(409, "changed", "The page changed since you looked. Read what it asks for now, then decide.");
  await allow(page, yes);
  if (marks(b.revoke).length) await disallow(page, marks(b.revoke));
  return c.json({ asks: await asking(page, m) });
});

// ---- Sharing, comments, data, files -------------------------------------------------------------------

app.get("/api/pages/:id/share", async (c) => { const { page } = await at(c, "owner"); return c.json({ grants: await grantsOf(page.id), audience: await audience(page), page: pageOut(page) }); });
app.post("/api/pages/:id/share", async (c) => { const u = await must(c); await at(c, "owner", u); const p = await share(u, c.req.param("id"), await body(c)); return c.json({ grants: await grantsOf(p.id), audience: await audience(p), page: pageOut(p) }); });
app.get("/api/pages/:id/threads", async (c) => { const { page } = await at(c, "viewer"); return c.json({ threads: await listThreads(page.id) }); });
app.post("/api/pages/:id/threads", async (c) => { const u = await someone(c); return c.json({ id: await startThread(u, c.req.param("id"), await body(c), unlock(c)(c.req.param("id"))) }, 201); });
app.post("/api/threads/:id", async (c) => { const u = await must(c), b = await body(c); if (b.body !== undefined) await reply(u, c.req.param("id"), b.body, undefined, unlock(c)); if (b.resolved !== undefined) await resolve(u, c.req.param("id"), !!b.resolved, unlock(c)); return c.json({ ok: true }); });
app.delete("/api/threads/:id", async (c) => { await removeThread(await must(c), c.req.param("id"), unlock(c)); return c.json({ ok: true }); });

/** What a page's own code asks for. */
app.post("/api/pages/:id/op", async (c) => {
  const u = await someone(c), { page, role } = await at(c, "viewer", u), { op, x } = await body(c);
  limit(`op:${u.id}`, 240, 480);
  const manifest = (await getVersion(page.id, versionFor(page, role))).manifest;
  const base = { pageId: page.id, userId: u.id, role, manifest, unlock: unlock(c)(c.req.param("id")) };
  if (op === "comments.list") return c.json({ ok: 1, r: await listThreads(page.id) });
  try { return c.json({ ok: 1, r: (await pageOp(base, op, x ?? {})) ?? null }); } catch (e) { if (e instanceof Oops) return c.json({ ok: 0, code: e.code, message: e.message, extra: e.extra }); throw e; }
});
app.post("/api/pages/:id/uploads", async (c) => {
  const u = await someone(c), { page, role } = await at(c, "contributor", u);
  limit(`upload:${u.id}`, 30, 60);
  return c.json(await storeUpload(c, { page, user: u, visitor: !atLeast(role, "editor") }), 201);
});
app.get("/api/pages/:id/uploads", async (c) => { const { page } = await at(c, "editor"); return c.json({ uploads: (await q("select * from uploads where page_id = ? order by made desc", [page.id])).map(uploadOut) }); });
app.delete("/api/pages/:id/uploads/:up", async (c) => { const { page } = await at(c, "editor", await must(c)); await letGo(page.id, (await q<{ hash: string }>("delete from uploads where id = ? and page_id = ? returning hash", [`${page.id}.${c.req.param("up")}`, page.id])).map((r) => r.hash)); return c.json({ ok: true }); });

const SAFE = /^(image\/(png|jpeg|gif|webp|avif|svg\+xml|x-icon)|audio\/|video\/|font\/|text\/(plain|csv|markdown|vtt)|application\/(json|pdf|zip|octet-stream|vnd\.openxmlformats[\w.\-]+))/;
async function storeUpload(c: Context, to: { page?: Page; brand?: string; user: User; visitor?: boolean }) {
  // A guest costs nothing to make, so theirs are counted by address too.
  if (to.user.guest) limit(`upload-ip:${ip(c)}`, 30, 60);
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (!bytes.length) throw new Oops(400, "empty", "That file is empty.");
  if (bytes.length > LIMITS.fileBytes) throw new Oops(413, "too_big", `A file can be up to ${LIMITS.fileBytes / 1048576} MB.`);
  const name = decodeURIComponent(c.req.query("name") ?? "file").replace(/[/\\]/g, "_").slice(0, 200);
  let type = typeOf(name);
  if (type === "application/octet-stream" && c.req.header("content-type")) type = c.req.header("content-type")!.split(";")[0];
  if (!SAFE.test(type)) type = "application/octet-stream";
  const hash = sha256(bytes), size = bytes.length;
  await keep(to.page?.id ?? `brand:${to.brand}`, to.page?.owner_id ?? to.user.id, [{ hash, size, bytes }], to.visitor);
  // Copies of a page keep the last part of the id, so links inside the copied page still work.
  const id = to.page ? `${to.page.id}.${newId(10)}` : newId(16);
  await q("insert into uploads (id, page_id, brand_id, hash, type, name, size, author_id, made) values (?,?,?,?,?,?,?,?,?)", [id, to.page?.id ?? null, to.brand ?? null, hash, type, name, size, to.user.id, Date.now()]);
  return uploadOut({ id, name, type, size, author_id: to.user.id, made: Date.now() });
}
/** One-time upload addresses, so an agent can send a large file with curl instead of through its own context. */
export const uploadUrl = (t: { page?: string; brand?: string; user: string }) => `${APP_URL}/up/${sign({ ...t, up: 1, exp: Date.now() + 3600_000 })}`;
app.on(["PUT", "POST"], "/up/:token", async (c) => {
  const t = unsign<{ up: 1; page?: string; brand?: string; user: string }>(c.req.param("token"));
  if (!t?.up) throw new Oops(403, "expired", "This upload address has expired. Ask for a new one.");
  // The address says who asked for it. What they may do is looked up now, since it can have changed.
  const u = await one<User>("select * from users where id = ?", [t.user]);
  if (!u) throw notFound();
  limit(`upload:${t.user}`, 60, 120);
  if (t.page) return c.json(await storeUpload(c, { page: (await need(t.page, u, "editor")).page, user: u }), 201);
  return c.json(await brandUpload(c, u, t.brand!), 201);
});

const ownerWho = (u: User, role: Role) => ({ id: u.id, role });
app.get("/api/pages/:id/data", async (c) => {
  const u = await must(c), { page, role } = await at(c, "editor", u), name = c.req.query("collection");
  if (!name) return c.json({ collections: await hub(page.id).collections() });
  const docs = unwrap(await hub(page.id).query(ownerWho(u, role), { collection: name, limit: 2000 }));
  return c.json({ docs, people: await people(docs.flatMap((d) => (d.by ? [d.by] : []))) });
});
app.post("/api/pages/:id/data", async (c) => { const u = await must(c), { page, role } = await at(c, "editor", u); return c.json({ docs: unwrap(await hub(page.id).write(ownerWho(u, role), (await body(c)).writes)) }); });

app.get("/api/pages/:id/stats", async (c) => {
  const { page } = await at(c, "owner");
  const since = new Date(Date.now() - 29 * DAY).toISOString().slice(0, 10);
  const days = await q("select day, sum(n) opens, count(*) people from visits where page_id = ? and day >= ? group by day order by day", [page.id, since]);
  const last = await q("select user_id, max(last) at, sum(n) n from visits where page_id = ? group by user_id order by at desc limit 30", [page.id]);
  const who = await people(last.map((r) => r.user_id));
  return c.json({ days, visitors: last.map((r) => ({ ...(who[r.user_id] ?? { name: "Someone" }), at: r.at, n: r.n })), total: page.views, here: (await hub(page.id).here()).length });
});
app.get("/api/pages/:id/export/:format", async (c) => {
  const u = await someone(c), { page, role } = await at(c, "viewer", u), format = c.req.param("format") as Format;
  if (!(format in FORMATS)) throw new Oops(400, "bad_format", `Export as one of: ${Object.keys(FORMATS).join(", ")}.`);
  if ((format === "json" || format === "zip") && !atLeast(role, "editor")) throw new Oops(403, "not_allowed", "Only editors can export the source or the data.");
  limit(`export:${u.id}`, 6, 12);
  const e = await exportPage(page, versionFor(page, role), { id: u.id, role, reads: onlyReads(c) }, format);
  return new Response(new Uint8Array(e.body), { headers: { "content-type": e.type, "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(e.name)}`, "cache-control": "no-store", "content-security-policy": "sandbox" } });
});

// ---- Brands ---------------------------------------------------------------------------------------------

const brandOut = (b: Awaited<ReturnType<typeof getBrand>>) => ({ id: b.id, name: b.name, rev: b.rev, spec: b.spec, is_default: !!b.is_default, changed: b.changed, palettes: palettes(b.spec), notes: brandNotes(b.spec), css: `${CONTENT_SCHEME}://assets.${CONTENT_HOST}/_brand/${b.id}.${b.rev}.css` });
app.get("/api/brands", async (c) => { const u = await maybe(c); return c.json({ brands: u ? (await listBrands(u)).map(brandOut) : [] }); });
app.get("/api/brands/:id", async (c) => { const b = await getBrand(await must(c), c.req.param("id")); return c.json({ brand: brandOut(b), contract: contract(b), pages: (await q<Page>("select * from pages where brand_id = ? and deleted is null order by changed desc limit 24", [b.id])).map(pageOut) }); });
app.post("/api/brands", async (c) => {
  let u = await maybe(c);
  if (!u) { mayPublishUnnamed(c); u = await visitor(c); }
  const b = await body(c);
  if (b.url) { limit(`site:${u.id}`, 4, 8); return c.json({ brand: brandOut((await brandFromSite(u, b.url, { name: b.name })).brand) }, 201); }
  if (b.tokens) return c.json({ brand: brandOut(await saveBrand(u, { name: b.name, spec: readTokens(b.tokens) })) }, 201);
  return c.json({ brand: brandOut(await saveBrand(u, { name: b.name, spec: b.spec ?? {} })) }, 201);
});
/** The CSS a brand would have, before it's saved. */
app.post("/api/brands/preview", async (c) => { await someone(c); const r = BrandSpec.safeParse((await body(c)).spec); if (!r.success) throw new Oops(422, "bad_brand", r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")); for (const f of Object.values(r.data.fonts)) if (f && !f.files?.length) f.google = await googleFont(f.family); return c.json({ css: compile(r.data), palettes: palettes(r.data), notes: brandNotes(r.data) }); });
app.put("/api/brands/:id", async (c) => {
  const u = await must(c), b = await saveBrand(u, { id: c.req.param("id"), ...(await body(c)) });
  // Every open page in this brand picks the change up at once.
  defer((async () => { for (const p of await q<Page>("select * from pages where brand_id = ? and deleted is null limit 200", [b.id])) await tell(p.id, "brand", { css: `/_brand/${b.id}.${b.rev}.css`, theme: b.spec.theme }); })());
  return c.json({ brand: brandOut(b), contract: contract(b) });
});
app.delete("/api/brands/:id", async (c) => { await deleteBrand(await must(c), c.req.param("id")); return c.json({ ok: true }); });
app.post("/api/brands/:id/uploads", async (c) => { const u = await must(c); limit(`upload:${u.id}`, 30, 60); return c.json(await brandUpload(c, u, c.req.param("id")), 201); });
const brandUpload = async (c: Context, u: User, ref: string) => { mayMake(u); return storeUpload(c, { brand: (await getBrand(u, ref)).id, user: u }); };

// ---- Tokens and secrets -----------------------------------------------------------------------------------

app.get("/api/tokens", async (c) => { const u = await must(c); return c.json({ tokens: await q("select id, name, kind, scope, made, used, ends from tokens where user_id = ? and kind <> 'refresh' order by made desc", [u.id]) }); });
app.post("/api/tokens", async (c) => { const u = await someone(c), b = await body(c); if (c.req.header("authorization")) throw new Oops(403, "no", "Make tokens in Settings."); const t = await createToken(u.id, String(b.name ?? "Agent").slice(0, 60), "api", b.scope === "read" ? "read" : "write"); return c.json({ id: t.id, token: t.raw }, 201); });
app.delete("/api/tokens/:id", async (c) => { const u = await must(c); const t = await one("select * from tokens where id = ? and user_id = ?", [c.req.param("id"), u.id]); if (t) await q(t.client_id ? "delete from tokens where user_id = ? and client_id = ?" : "delete from tokens where user_id = ? and id = ?", [u.id, t.client_id ?? t.id]); return c.json({ ok: true }); });
app.get("/api/secrets", async (c) => { const u = await must(c); return c.json({ secrets: await q("select name, host, made from secrets where user_id = ? order by name", [u.id]) }); });
app.put("/api/secrets/:name", async (c) => {
  const u = await must(c), b = await body(c), name = c.req.param("name"), host = String(b.host ?? "").replace(/^https?:\/\//, "").replace(/[/:].*$/, "").toLowerCase();
  if (!/^[A-Z][A-Z0-9_]{1,60}$/.test(name)) throw new Oops(400, "bad_name", "Name it in capitals, like WEATHER_KEY.");
  if (!/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(host)) throw new Oops(400, "bad_host", "Say which host it may be sent to, like api.example.com.");
  if (!b.value) throw new Oops(400, "empty", "The secret is empty.");
  await q("insert into secrets (user_id, name, value, host, made) values (?,?,?,?,?) on conflict (user_id, name) do update set value = excluded.value, host = excluded.host", [u.id, name, encrypt(String(b.value)), host, Date.now()]);
  return c.json({ ok: true });
});
app.delete("/api/secrets/:name", async (c) => { await q("delete from secrets where user_id = ? and name = ?", [(await must(c)).id, c.req.param("name")]); return c.json({ ok: true }); });

// ---- Public side: claiming, exploring, reporting --------------------------------------------------------------

app.get("/api/claim/:token", async (c) => {
  const t = unsign<{ claim: string }>(c.req.param("token"));
  const pages = t ? await q<Page>("select * from pages where owner_id = ? and ends > ?", [t.claim, Date.now()]) : [];
  if (!pages.length) throw new Oops(410, "expired", "Nothing left to claim here. Either it was already claimed, or its 24 hours are up.");
  return c.json({ pages: pages.map(pageOut) });
});
app.post("/api/claim/:token", async (c) => {
  const t = unsign<{ claim: string }>(c.req.param("token")), u = await someone(c);
  const from = t && (await one<User>("select * from users where id = ? and guest = 1", [t.claim]));
  if (!from) throw new Oops(410, "expired", "Nothing left to claim here.");
  // The agent's temporary token stops working: it must not open the account the pages move into.
  await q("delete from tokens where user_id = ?", [from.id]);
  const id = (await one("select id from pages where owner_id = ? order by changed desc", [from.id]))?.id;
  if (from.id !== u.id) await absorb(from.id, u.id);
  return c.json({ id });
});
/** Only from a proof that read nobody's records: this list is for everyone. */
const phoneShot = (r: any): string | null => { try { const pf: Proof = JSON.parse(r.proof); return pf.private === false && pf.shots.phone ? shotRef(r, pf.shots.phone) : null; } catch { return null; } };
app.get("/api/explore", async (c) => {
  const kind = c.req.query("kind");
  const rows = await q<Page & { owner: string }>(`select p.*, u.name owner, (select proof from versions v where v.page_id = p.id and v.n = coalesce(p.pinned, p.live)) proof from pages p join users u on u.id = p.owner_id where p.listed = 1 and p.visibility = 'public' and p.deleted is null and p.held is null and p.password is null ${kind ? "and p.kind = ?" : ""} order by p.starred desc, p.changed desc limit 60`, kind ? [kind] : []);
  return c.json({ pages: rows.map((r) => ({ id: r.id, slug: r.slug, title: r.title, about: r.about, kind: r.kind, thumb: r.thumb && shotRef(r, r.thumb), phone: phoneShot(r), owner: r.owner, changed: r.changed, url: pageUrl(r) })) });
});
app.post("/api/pages/:id/report", async (c) => {
  const p = await findPage(c.req.param("id")), u = await someone(c);
  limit(`report:${ip(c)}`, 3, 5);
  await q("insert into reports (id, page_id, reason, by_user, made) values (?,?,?,?,?)", [newId(), p.id, String((await body(c)).reason ?? "").slice(0, 1000), u.id, Date.now()]);
  return c.json({ ok: true });
});
const admin = async (c: Context) => { const u = await must(c); if (!u.admin) throw notFound("That"); return u; };
app.get("/api/admin/reports", async (c) => { await admin(c); return c.json({ reports: await q("select r.*, p.title, p.held, p.owner_id, u.email owner_email from reports r join pages p on p.id = r.page_id join users u on u.id = p.owner_id where r.closed is null order by r.made desc limit 200") }); });
app.post("/api/admin/pages/:id", async (c) => { await admin(c); const b = await body(c), p = await findPage(c.req.param("id")); await batch([["update pages set held = ?, access_rev = access_rev + 1 where id = ?", [b.hold ? String(b.reason ?? "Reported") : null, p.id]], ["update reports set closed = ? where page_id = ?", [Date.now(), p.id]]]); await tell(p.id, "access"); return c.json({ ok: true }); });

// ---- Agents, static ---------------------------------------------------------------------------------

app.route("/", oauth);
app.route("/", mcp);

// ---- The tools over plain HTTP -----------------------------------------------------------------------

/** The same tools agents get over MCP, for scripts and the command line: JSON in, JSON out. */
app.get("/api/tools", (c) => c.json({ tools: TOOLS.map((t) => ({ name: t.name, about: t.about, reads: t.reads, input: z.toJSONSchema(z.object(t.input), { io: "input" }) })) }));
app.post("/api/tools/:name", async (c) => {
  const t = TOOLS.find((x) => x.name === c.req.param("name"));
  if (!t) throw notFound("That tool");
  let u = await maybe(c, true);
  const x = await body<any>(c), raw: [string, Uint8Array][] = [];
  // Files that aren't text come as {base64}. Over MCP they would only fill the agent's context, so there it's not offered.
  for (const [k, v] of Object.entries((x?.files ?? {}) as Record<string, any>)) if (typeof v?.base64 === "string") { raw.push([k, Buffer.from(v.base64, "base64")]); x.files[k] = ""; }
  const p = z.object(t.input).strict().safeParse(x);
  if (!p.success) throw new Oops(422, "bad_input", p.error.issues.map((i) => `${i.path.join(".") || t.name}: ${i.message}`).join(" "));
  if (raw.length) Object.assign((p.data as any).files, Object.fromEntries(raw));
  let extra: { claim_url?: string } = {}, first = false;
  if (!u && t.name === "start") { limit(`start:${ip(c)}`, 30, 60); u = { id: "" } as User; }
  else if (!u) {
    if (t.name !== "publish" || (p.data as any).id) throw new Oops(401, "signed_out", `Sign in to use ${t.name}: send "authorization: Bearer" with a token from Settings.`);
    mayPublishUnnamed(c);
    u = await createGuest();
    first = true;
  }
  const a = await t.run(u, p.data, { reads: onlyReads(c) });
  if (t.name === "publish" && u.guest && !(p.data as any).id) extra = await untilClaimed(u, a.data!.id as string, first);
  if (extra.claim_url) a.text = `You aren't signed in, so this page lasts 24 hours unless your person opens the claim link.\n\n${a.text.replace(/^Private: only you can open it\..*$/m, "Anyone with the link can view.")}`;
  return c.json({ text: a.text, images: (a.images ?? []).map((i) => ({ type: i.type, name: i.name, base64: Buffer.from(i.data).toString("base64") })), ...a.data, ...extra });
});

app.get("/shot/:file", async (c) => {
  const hash = await shotFrom(c.req.param("file").replace(/\.jpg$/, "")), b = hash && (await getBlob(hash));
  if (!b || b[0] !== 0xff || b[1] !== 0xd8) throw notFound("That picture");
  return new Response(new Uint8Array(b), { headers: { "content-type": "image/jpeg", "cache-control": "private, max-age=3600" } });
});
app.use("/api/config", cors());
/** The command line and the page for agents, with this server's own address in them. */
for (const [path, type] of [["cli.mjs", "text/javascript"], ["skill.md", "text/markdown"], ["llms.txt", "text/plain"]]) app.get(`/${path}`, async (c) => {
  const a = await platform().asset(path === "llms.txt" ? "skill.md" : path);
  if (!a) throw notFound("That file");
  const t = Buffer.from(a.body).toString("utf8").replaceAll("https://artifactor.example", APP_URL);
  return c.text(path === "llms.txt" ? t.replace(/^---\n.*?\n---\n+/s, "") : t, 200, { "content-type": `${type}; charset=utf-8`, "cache-control": "public, max-age=300", "access-control-allow-origin": "*" });
});
app.get("/healthz", async (c) => { await q("select 1"); return c.text("ok"); });
app.get("/robots.txt", (c) => c.text("User-agent: *\nDisallow: /api/\nDisallow: /claim/\n"));

app.get("*", async (c) => {
  const path = c.req.path.slice(1);
  if (/^(api|mcp)(\/|$)/.test(path)) throw notFound("That address");
  // A look can be opened to see what it sets. Pages link it on their own addresses.
  const worn = path.match(/^_look\/([a-z-]+)\.css$/); if (worn) { const css = await lookCss(worn[1]); if (css !== null) return c.body(css, 200, { "content-type": "text/css; charset=utf-8", "cache-control": "public, max-age=3600", "access-control-allow-origin": "*" }); }
  if (/\.[a-z0-9]{2,5}$/i.test(path)) {
    const f = /\.\./.test(path) ? null : await platform().asset(path);
    if (!f) return c.text("Not found", 404);
    return ranged(c.req.raw, f.body, { "content-type": typeOf(path), "cache-control": path.startsWith("app/") ? "public, max-age=31536000, immutable" : /^(tour|film|showcase)\//.test(path) ? "public, max-age=86400" : "public, max-age=300", etag: f.tag });
  }
  const shell = await platform().asset("index.html");
  if (!shell) return c.text("The web app hasn't been built. Run: npm run build", 503);
  let html = Buffer.from(shell.body).toString("utf8");
  if (!path) html = html.replace("</head>", `<meta property="og:title" content="Keep your pages. Choose any model."><meta property="og:description" content="${html.match(/name="description" content="([^"]*)"/)?.[1] ?? ""}"><meta property="og:url" content="${APP_URL}"><meta property="og:image" content="${APP_URL}/tour/card.jpg"><meta name="twitter:card" content="summary_large_image"></head>`);
  const ref = path.match(/^(?:a|embed)\/([\w-]+)/)?.[1];
  if (ref) {
    const p = await findPage(ref).catch(() => null);
    const open = p && p.visibility !== "private" && !p.password && !p.held && !p.deleted && !(p.share_ends && p.share_ends < Date.now());
    const t = open ? p.title : PRODUCT, d = open ? p.about : "";
    html = html.replace(/<title>[^<]*<\/title>/, `<title>${escapeHtml(t)}</title>`).replace("</head>", `${open && p.visibility === "public" ? "" : '<meta name="robots" content="noindex">'}${open ? `<meta property="og:title" content="${escapeHtml(t)}"><meta property="og:description" content="${escapeHtml(d)}"><meta property="og:url" content="${pageUrl(p)}">${p.thumb ? `<meta property="og:image" content="${APP_URL}/shot/${shotRef(p, p.thumb)}.jpg"><meta name="twitter:card" content="summary_large_image">` : ""}` : ""}</head>`);
  }
  return c.html(html, 200, { "cache-control": "no-cache" });
});

/** One entry for both hosts: pages answer on their own hostnames, everything else is the app. */
/** The largest body an address has any use for. Bodies are read whole, so this is also what one request can cost in memory. */
function most(path: string) {
  if (/^\/up\/|\/uploads$/.test(path)) return LIMITS.fileBytes;
  if (/^\/(mcp|api\/pages(\/[\w-]+)?|api\/tools\/(publish|edit))$/.test(path)) return LIMITS.publishBytes * 1.4;
  return /\/_?op$/.test(path) ? 24 * 1048576 : 4 * 1048576;
}
async function sized(req: Request): Promise<Request | null> {
  if (req.method === "GET" || req.method === "HEAD") return req;
  const max = most(new URL(req.url).pathname), said = req.headers.get("content-length");
  if ((said !== null && Number(said) <= max) || !req.body) return req;
  // Too long, or sent without saying how long it is. Reading on without keeping it lets the sender finish and see the
  // answer: hang up in the middle, and all they get is a dropped connection.
  let parts: Uint8Array[] = [], n = 0, over = said !== null;
  const r = req.body.getReader();
  for (;;) {
    const { done, value } = await r.read();
    if (done) break;
    n += value.length;
    if (n > max) { over = true; parts = []; }
    if (over && n > 100 * 1048576) { await r.cancel().catch(() => {}); break; }
    if (!over) parts.push(value);
  }
  return over ? null : new Request(req.url, { method: req.method, headers: req.headers, body: n ? Buffer.concat(parts) : undefined });
}

export async function handle(asked: Request, env?: unknown): Promise<Response> {
  const req = await sized(asked);
  if (!req) return Response.json({ error: { code: "too_big", message: "That's more than this address accepts in one go." } }, { status: 413, headers: { connection: "close" } });
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? new URL(req.url).host;
  if (host.endsWith(`.${CONTENT_HOST}`)) {
    try { return await serveContent(req, host); }
    catch (e) { if (e instanceof Oops) return new Response(e.message, { status: e.status }); console.error(e); return new Response("Something went wrong.", { status: 500 }); }
  }
  return app.fetch(req, env as any);
}

/** Runs now and then: empties the trash after 30 days, and removes what was only meant to last a day. */
export async function sweep() {
  const now = Date.now();
  for (const p of await q<{ id: string }>("select id from pages where (deleted is not null and deleted < ?) or (ends is not null and ends < ?) limit 200", [now - 30 * DAY, now])) await erase(p.id);
  for (const r of await q<{ owner: string }>("select distinct owner from refs where owner like 'export:%' and owner < ?", [exportsOn(now - 2 * DAY)])) await release(r.owner);
  // Brands of guests who can't come back: no way in, and no page that wears them.
  for (const u of await q<User>("select * from users where guest = 1 and made < ? and id in (select owner_id from brands) and id not in (select owner_id from pages) and id not in (select user_id from sessions where ends > ?) and id not in (select user_id from tokens where ends is null or ends > ?) limit 100", [now - 7 * DAY, now, now])) for (const b of await listBrands(u)) await deleteBrand(u, b.id);
  await batch([["delete from sessions where ends < ?", [now]], ["delete from login_codes where ends < ?", [now]], ["delete from oauth_codes where ends < ?", [now]], ["delete from tokens where ends is not null and ends < ?", [now]], ["delete from visits where day < ?", [new Date(now - 90 * DAY).toISOString().slice(0, 10)]],
    ["delete from users where guest = 1 and made < ? and id not in (select owner_id from pages) and id not in (select user_id from sessions) and id not in (select user_id from tokens) and id not in (select owner_id from brands)", [now - 7 * DAY]]]);
}
