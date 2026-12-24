import { need, RANK, roleOf, tell, type Page, type Role } from "./access.ts";
import type { User } from "./auth.ts";
import { APP_URL, PRODUCT } from "./config.ts";
import { batch, defer, one, platform, q } from "./platform.ts";
import { getVersion, safeToShare } from "./pages.ts";
import { limit, Oops, seal } from "./util.ts";

const ROLES = ["viewer", "commenter", "contributor", "editor"];
export interface ShareInput {
  visibility?: "private" | "link" | "public"; role?: string; password?: string | null; until?: number | null; pin?: number | null; listed?: boolean; slug?: string | null;
  invite?: { email: string; role?: string }[]; remove?: string[]; message?: string;
}

export async function share(user: User, ref: string, s: ShareInput): Promise<Page> {
  const { page } = await need(ref, user, "owner");
  const set: [string, unknown][] = [];
  const role = (r: string | undefined, fallback = "viewer") => { if (r && !ROLES.includes(r)) throw new Oops(400, "bad_role", `A role is one of ${ROLES.join(", ")}.`); return r ?? fallback; };
  if (s.visibility !== undefined && !["private", "link", "public"].includes(s.visibility)) throw new Oops(400, "bad_visibility", "Visibility is private, link or public.");
  for (const k of ["until", "pin"] as const) if (s[k] != null && !Number.isFinite(s[k])) throw new Oops(400, "bad_number", `"${k}" is a number${k === "until" ? ", in milliseconds" : ""}, or null.`);
  // Only what puts another version in front of strangers is checked, so taking access away always works.
  if ((s.visibility ?? page.visibility) !== "private" && (page.visibility === "private" || s.pin !== undefined || s.role === "editor")) {
    // Link editors work on the live version, everyone else sees the pinned one.
    const pin = s.pin === undefined ? page.pinned : s.pin;
    for (const n of new Set([pin || page.live, ...((s.role ?? page.link_role) === "editor" ? [page.live] : [])])) await safeToShare((await getVersion(page.id, n)).files);
  }
  if (s.visibility) set.push(["visibility", s.visibility]);
  if (s.visibility === "private" || s.visibility === "link") set.push(["listed", 0]);
  if (s.role) set.push(["link_role", role(s.role)]);
  if (s.password !== undefined) set.push(["password", s.password ? seal(`${page.id}:${s.password}`) : null]);
  if (s.until !== undefined) set.push(["share_ends", s.until]);
  if (s.pin !== undefined) { if (s.pin) await getVersion(page.id, s.pin); set.push(["pinned", s.pin]); }
  if (s.listed !== undefined) { if (s.listed && (s.visibility ?? page.visibility) !== "public") throw new Oops(400, "not_public", "Only public pages can be listed in Explore."); if (s.listed && user.guest) throw new Oops(403, "guest", "Sign in to list a page in Explore."); set.push(["listed", Number(s.listed)]); }
  if (s.slug !== undefined) {
    if (s.slug !== null) {
      if (!/^[a-z0-9][a-z0-9-]{2,58}[a-z0-9]$/.test(s.slug)) throw new Oops(400, "bad_slug", "An address is 4 to 60 lowercase letters, numbers and dashes.");
      if (user.guest) throw new Oops(403, "guest", "Sign in to choose an address.");
      if (await one("select 1 from pages where (slug = ? or id = ?) and id <> ?", [s.slug, s.slug, page.id])) throw new Oops(409, "taken", "That address is taken.");
    }
    set.push(["slug", s.slug]);
  }
  const work: [string, unknown[]][] = [];
  // Addresses handed out so far stop working when anything they stood for changes. Letting one more person in changes nothing for them.
  let rekey = set.some(([k, v]) => k !== "slug" && k !== "listed" && page[k as keyof Page] !== v);
  if (set.length) work.push([`update pages set ${set.map(([k]) => `${k} = ?`).join(", ")} where id = ?`, [...set.map(([, v]) => v), page.id]]);
  const fresh: { email: string; role: string }[] = [];
  for (const g of (s.invite ?? []).slice(0, 50)) {
    const email = g.email.trim().toLowerCase();
    if (!/^([^\s@*]+|\*)@[^\s@]+\.[^\s@]+$/.test(email)) throw new Oops(400, "bad_email", `"${g.email}" isn't an email address. For a whole company, use *@company.com.`);
    if (/^\*@(gmail|outlook|hotmail|yahoo|icloud|proton|live|aol|gmx)\./.test(email)) throw new Oops(400, "too_wide", "That would share with everyone on a public mail service. Use a link instead.");
    work.push(["insert into grants (page_id, email, role, made) values (?,?,?,?) on conflict (page_id, email) do update set role = excluded.role", [page.id, email, role(g.role), Date.now()]]);
    const had = await one<{ role: string }>("select role from grants where page_id = ? and email = ?", [page.id, email]);
    if (had && had.role !== role(g.role)) rekey = true;
    if (!email.startsWith("*") && !had) fresh.push({ email, role: role(g.role) });
  }
  for (const e of s.remove ?? []) work.push(["delete from grants where page_id = ? and email = ?", [page.id, e.trim().toLowerCase()]]);
  if (s.remove?.length) rekey = true;
  if (rekey) work.push(["update pages set access_rev = access_rev + 1 where id = ?", [page.id]]);
  if (work.length) await batch(work);
  if (platform().mailWorks && !user.guest) for (const g of fresh) {
    limit(`invite:${user.id}`, 5, 30);
    const say = s.message?.replace(/https?:\/\/\S+/g, "").slice(0, 500);
    defer(platform().mail(g.email, `${user.name} shared "${page.title}" with you`, `${user.name} shared a page with you on ${PRODUCT}.\n\n${page.title}\n${APP_URL}/a/${page.id}\n${say ? `\n"${say}"\n` : ""}\nSign in with this email address to open it.\n`));
  }
  const after = (await one<Page>("select * from pages where id = ?", [page.id]))!;
  await tell(page.id, "access");
  return after;
}
export const grantsOf = (id: string) => q<{ email: string; role: Role; made: number }>("select email, role, made from grants where page_id = ? order by made", [id]);

/** Who can open this page, in one sentence. */
export async function audience(p: Page): Promise<string> {
  const near = /^https?:\/\/(localhost|127\.|\[::1\]|[^/]*\.localhost)/.test(APP_URL) ? " This address only opens on the computer the server runs on, not on a phone or anyone else's machine." : "";
  return (await opens(p)) + near;
}
async function opens(p: Page): Promise<string> {
  const g = await grantsOf(p.id);
  const named = g.length ? ` and ${g.length} ${g.length === 1 ? "person or group" : "people or groups"} by email` : "";
  const does: Record<string, string> = { viewer: "view", commenter: "comment", contributor: "add to it", editor: "edit it" };
  if (p.visibility === "private") return g.length ? `Private: you${named}.` : "Private: only you can open it.";
  return `${p.visibility === "public" ? "Public: anyone" : "Anyone with the link"} can ${does[p.link_role] ?? "view"}${p.password ? ", with a password" : ""}${p.share_ends ? `, until ${new Date(p.share_ends).toISOString().slice(0, 10)}` : ""}${p.pinned ? `, and they see version ${p.pinned}` : ""}.${g.length ? ` Also shared with ${g.length} by email.` : ""}`;
}
export { RANK, roleOf };
