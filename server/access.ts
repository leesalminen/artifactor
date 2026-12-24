import { hub, one, q } from "./platform.ts";
import type { User } from "./auth.ts";
import { notFound, Oops, seal, sign, unsign } from "./util.ts";

export const RANK = { none: 0, viewer: 1, commenter: 2, contributor: 3, editor: 4, owner: 5 } as const;
export type Role = keyof typeof RANK;
export const atLeast = (role: Role, need: Role) => RANK[role] >= RANK[need];
export const lesser = (a: Role, b: Role): Role => (RANK[a] < RANK[b] ? a : b);

export interface Page {
  id: string; owner_id: string; title: string; kind: string; about: string; slug: string | null; live: number; pinned: number | null;
  visibility: "private" | "link" | "public"; link_role: Role; password: string | null; share_ends: number | null; brand_id: string | null; folder: string | null; listed: number; starred: number;
  thumb: string | null; direction: string | null; forked_from: string | null; views: number; held: string | null; made: number; changed: number; ends: number | null; deleted: number | null; access_rev: number;
}

export async function findPage(ref: string): Promise<Page> {
  const id = ref.trim().replace(/^https?:\/\/[^/]+\/(a|embed)\//, "").replace(/[?#].*$/, "").replace(/\/$/, "");
  const p = await one<Page>("select * from pages where id = ? or slug = ? limit 1", [id, id]);
  if (!p || (p.ends && p.ends < Date.now())) throw notFound();
  return p;
}

/** What someone was given by name, and what the link gives, are worked out apart: a password on the link guards all the link gives. */
export async function roleOf(p: Page, user: User | null, unlock?: string, unlocked = false): Promise<{ role: Role; needs?: "password" }> {
  if (user && p.owner_id === user.id) return { role: "owner" };
  if (p.deleted || p.held) return { role: "none" };
  let role: Role = "none";
  if (user?.email) {
    const domain = `*@${user.email.split("@")[1]}`;
    for (const g of await q<{ role: Role }>("select role from grants where page_id = ? and email in (?, ?)", [p.id, user.email, domain])) if (RANK[g.role] > RANK[role]) role = g.role;
  }
  if (p.visibility !== "private" && RANK[p.link_role] > RANK[role] && !(p.share_ends && p.share_ends < Date.now())) {
    if (p.password && !unlocked) {
      const ok = unlock ? unsign<{ unlock: string; p: string }>(unlock) : null;
      if (ok?.unlock !== p.id || ok.p !== p.password) return role === "none" ? { role, needs: "password" } : { role };
    }
    role = p.link_role;
  }
  return { role };
}

export async function need(ref: string, user: User | null, level: Role, unlock?: string) {
  const page = await findPage(ref);
  const got = await roleOf(page, user, unlock);
  if (got.needs) throw new Oops(401, "password_needed", "This page is protected by a password.", { id: page.id });
  if (got.role === "none") throw notFound();
  if (!atLeast(got.role, level)) throw new Oops(403, "not_allowed", `You can open this page, but ${level === "owner" ? "only its owner" : `only people with ${level} access`} can do that.`);
  return { page, role: got.role };
}

/** Editors work on the live version. Everyone else sees the pinned one, if the owner pinned one. */
export const versionFor = (p: Page, role: Role) => (atLeast(role, "editor") ? p.live : (p.pinned ?? p.live));

/** When what the link gives will run out, if it still gives anything. */
export const linkEnds = (p: Page, role?: Role) => (role !== "owner" && p.share_ends && p.share_ends > Date.now() ? p.share_ends : undefined);
/** Stands for the page's current password without being it. */
export const lockMark = (p: Page) => (p.password ? seal(`lock:${p.id}:${p.password}`).slice(0, 16) : undefined);

/** A picture's name in /shot/NAME.jpg. It opens that one picture, until who can open the page changes. */
export const shotRef = (p: Page, hash: string) => sign({ s: hash, p: p.id, r: p.access_rev, exp: linkEnds(p) });
export async function shotFrom(ref: string): Promise<string | null> {
  const t = unsign<{ s: string; p: string; r: number }>(ref);
  return t?.s && (await one("select 1 from pages where id = ? and access_rev = ? and (ends is null or ends > ?)", [t.p, t.r, Date.now()])) ? t.s : null;
}
/**
 * A proof that read the page's records shows what the person who ran it may see, so it goes back to them alone.
 * Ones from before that was noted were all run as the owner.
 */
export const proofFor = (v: { proof: any }, p: Page, user: User | null) => (v.proof && (v.proof.private === false || (v.proof.by ?? p.owner_id) === user?.id) ? v.proof : null);

/** Tell a page's open windows that something changed. Never fails the change itself. */
export const tell = (id: string, ev: string, data: Record<string, unknown> = {}) => hub(id).notify(ev, data).catch((e) => console.error("notify:", e));
