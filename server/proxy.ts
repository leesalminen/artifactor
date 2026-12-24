import { outbound, readAtMost } from "./bounded.ts";
import { atLeast, type Page, type Role } from "./access.ts";
import type { Manifest } from "./page.ts";
import { batch, J, one, platform, q } from "./platform.ts";
import { decrypt, limit, notFound, Oops, sha256 } from "./util.ts";

/**
 * Lets a static page use an API that needs a key. The page names a route in its manifest; the key stays
 * here, encrypted, and is tied to one host when it is saved, so editing a page can't send it elsewhere.
 */
const cache = new Map<string, { until: number; status: number; type: string; body: Uint8Array<ArrayBuffer> }>();
let kept = 0;
const MB = 1048576, KEEP = 32 * MB, ANSWER = 5 * MB;

const NAMED = /\$\{([A-Z][A-Z0-9_]*)\}/g;
type Route = NonNullable<Manifest["api"]>[string];
const methodsOf = (r: Route) => r.methods ?? ["GET" as const];
const levelOf = (r: Route, method: string): Role => (typeof r.role === "string" ? r.role : r.role?.[method as "GET"]) ?? (method === "GET" ? "viewer" : "contributor");
/** The owner's keys a route asks for, in the places `proxy` fills them in. */
export const keysOf = (r: Route) => [...new Set([...Object.values(r.headers ?? {}), ...new URL(r.url).searchParams.values()].flatMap((v) => [...v.matchAll(NAMED)].map((m) => m[1])))];
/** Stands for all a route does and who may use it. Change any of it and it's another route. */
export const markOf = (r: Route) => sha256(J([r.url, Object.entries(r.headers ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)), [...new Set(methodsOf(r))].sort().map((m) => [m, levelOf(r, m)]), r.cache ?? 0, r.perMinute ?? 60]));

/**
 * Editors write the page, and with it its routes; the keys are the owner's. So a route that uses one works only once the
 * owner has allowed that exact route, by publishing it themselves (pages.ts) or by saying yes to it in the page's viewer.
 */
export interface Asking { name: string; url: string; keys: string[]; uses: { method: string; role: Role }[]; mark: string }
export async function asking(p: Pick<Page, "id" | "owner_id">, m: Manifest): Promise<Asking[]> {
  const all = Object.entries(m.api ?? {}).map(([name, r]) => ({ name, url: r.url, keys: keysOf(r), uses: methodsOf(r).map((method) => ({ method, role: levelOf(r, method) })), mark: markOf(r) })).filter((r) => r.keys.length);
  if (!all.length) return [];
  const ok = new Set((await q<{ hash: string }>("select hash from route_oks where page_id = ? and owner_id = ?", [p.id, p.owner_id])).map((r) => r.hash));
  return all.filter((r) => !ok.has(r.mark));
}
export const allowing = (pageId: string, ownerId: string, marks: string[]) => marks.map((h): [string, unknown[]] => ["insert or ignore into route_oks (page_id, owner_id, hash, made) values (?,?,?,?)", [pageId, ownerId, h, Date.now()]]);
export const allow = async (p: Page, marks: string[]) => { if (marks.length) await batch(allowing(p.id, p.owner_id, marks)); };

export const disallow = (p: Page, marks: string[]) => batch(marks.map((h) => ["delete from route_oks where page_id = ? and hash = ?", [p.id, h]]));

/** Who is calling. `check`: our own browser is only trying the page out. `reads`: on behalf of a token that can only read. */
export interface Calling { role: Role; check?: boolean; reads?: boolean }

export async function proxy(req: Request, pageId: string, m: Manifest, rest: string, search: string, by: Calling): Promise<Response> {
  const [name, ...tail] = rest.split("/");
  const route = m.api?.[name];
  if (!route) throw notFound(`The API route "${name}"`);
  if (!(route.methods ?? ["GET"]).includes(req.method as "GET")) throw new Oops(400, "bad_method", `"${name}" doesn't accept ${req.method}.`);
  const level = levelOf(route, req.method), keys = keysOf(route);
  if (!atLeast(by.role, level)) throw new Oops(403, "not_allowed", `Only ${level === "owner" ? "the page's owner" : `people with ${level} access`} can use "${name}" like that.`);
  // A GET is meant to change nothing, but some services let it, so a token that only reads doesn't get the key either.
  if (by.reads && (req.method !== "GET" || keys.length)) throw new Oops(403, "read_only", `This was opened with a token that can only read, so "${name}" isn't called.`);
  if (by.check && req.method !== "GET") throw new Oops(403, "only_checking", `The page is only being checked, so nothing is sent to "${name}".`);
  limit(`api:${pageId}:${name}`, route.perMinute ?? 60, Math.max(20, route.perMinute ?? 60));
  const owner = (await one<{ owner_id: string }>("select owner_id from pages where id = ?", [pageId]))!.owner_id;
  if (keys.length && !(await one("select 1 ok from route_oks where page_id = ? and owner_id = ? and hash = ?", [pageId, owner, markOf(route)]))) throw new Oops(403, "needs_approval", `"${name}" uses a key of the page's owner, who hasn't allowed that yet. They can when they open the page.`);

  const target = new URL(route.url);
  if (tail.length) target.pathname = target.pathname.replace(/\/$/, "") + "/" + tail.filter((s) => s && s !== "..").map(encodeURIComponent).join("/");
  // Secrets are filled in only where the page's own route names them, never in what a visitor sends.
  const named = [...target.searchParams];
  for (const [k, v] of new URLSearchParams(search)) if (!target.searchParams.has(k)) target.searchParams.set(k, v);
  const key = `${pageId} ${markOf(route)} ${target}`;
  const hit = req.method === "GET" && route.cache ? cache.get(key) : undefined;
  if (hit && hit.until > Date.now()) return answer(hit.status, hit.type, hit.body);
  if (!(await platform().publicHost(target.hostname))) throw new Oops(403, "private_host", "That API isn't on the public internet.");

  const fill = async (value: string) => {
    let out = value;
    for (const [whole, secret] of value.matchAll(NAMED)) {
      const row = await one<{ value: string; host: string }>("select value, host from secrets where user_id = ? and name = ?", [owner, secret]);
      if (!row) throw new Oops(502, "no_secret", `The page's owner hasn't saved a secret called ${secret}.`);
      if (target.hostname !== row.host && !target.hostname.endsWith(`.${row.host}`)) throw new Oops(403, "wrong_host", `${secret} may only be sent to ${row.host}.`);
      out = out.replace(whole, decrypt(row.value));
    }
    return out;
  };
  const headers = new Headers({ accept: req.headers.get("accept") ?? "*/*" });
  if (req.headers.get("content-type")) headers.set("content-type", req.headers.get("content-type")!);
  for (const [k, v] of Object.entries(route.headers ?? {})) headers.set(k, await fill(v));
  for (const [k, v] of named) if (v.includes("${")) target.searchParams.set(k, await fill(v));

  const body = req.method === "GET" ? undefined : await req.arrayBuffer();
  if (body && body.byteLength > 5 * 1048576) throw new Oops(413, "too_big", "A proxied request can carry up to 5 MB.");
  const { res, data } = await outbound(pageId, async () => {
    const gone = (e: unknown) => { throw e instanceof Oops ? e : new Oops(502, "unreachable", `${target.hostname} didn't answer.`); };
    const res = await platform().outside(target, { method: req.method, headers, body, redirect: "manual", signal: AbortSignal.timeout(30000) }).catch(gone);
    if (res.status >= 300 && res.status < 400) { await res.body?.cancel().catch(() => {}); throw new Oops(502, "redirected", `${target.hostname} answered with a redirect, which isn't followed. Use the final address in the route.`); }
    return { res, data: await readAtMost(res, ANSWER).catch(gone) };
  });
  const type = res.headers.get("content-type") ?? "application/octet-stream";
  if (req.method === "GET" && route.cache && res.ok && data.byteLength < 2 * MB) {
    const drop = (k: string) => { kept -= cache.get(k)?.body.byteLength ?? 0; cache.delete(k); };
    drop(key);
    kept += data.byteLength;
    for (const k of cache.keys()) { if (kept <= KEEP && cache.size < 300) break; drop(k); }
    cache.set(key, { until: Date.now() + route.cache * 1000, status: res.status, type, body: data });
  }
  return answer(res.status, type, data);
}
// Never as a document: a proxied answer must not run as part of the page.
const answer = (status: number, type: string, body: Uint8Array<ArrayBuffer>) => new Response(status === 204 || status === 205 ? null : body, { status, headers: { "content-type": /html|xml|javascript/.test(type) ? "text/plain; charset=utf-8" : type, "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox" } });
