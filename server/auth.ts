import { randomInt } from "node:crypto";
import type { Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { ADMIN_EMAILS, ANONYMOUS, APP_URL, PRODUCT, SIGNUPS } from "./config.ts";
import { batch, one, platform, q } from "./platform.ts";
import { limit, newId, Oops, secretToken, sha256 } from "./util.ts";

export interface User { id: string; email: string | null; name: string; guest: number; admin: number; made: number }

const secure = APP_URL.startsWith("https");
// The __Host- prefix stops any other subdomain from planting a cookie here.
export const COOKIE = secure ? "__Host-af" : "af_session";
const DAY = 86400_000;

const ADJ = ["Quiet", "Amber", "Swift", "Gentle", "Bright", "Silver", "Brave", "Mellow", "Lucky", "Coral", "Nimble", "Sunny", "Velvet", "Cobalt", "Merry", "Golden"];
const ANIMAL = ["Heron", "Otter", "Lynx", "Wren", "Tapir", "Marten", "Ibis", "Gecko", "Badger", "Plover", "Seal", "Finch", "Hare", "Newt", "Kestrel", "Dormouse"];

export async function createGuest(): Promise<User> {
  const id = newId();
  const name = `${ADJ[randomInt(ADJ.length)]} ${ANIMAL[randomInt(ANIMAL.length)]}`;
  return (await one<User>("insert into users (id, name, made) values (?, ?, ?) returning *", [id, name, Date.now()]))!;
}

export async function startSession(c: Context, userId: string) {
  const token = secretToken("ses");
  await q("insert into sessions (hash, user_id, ends) values (?, ?, ?)", [sha256(token), userId, Date.now() + 180 * DAY]);
  setCookie(c, COOKIE, token, { httpOnly: true, sameSite: "Lax", secure, path: "/", maxAge: 180 * 86400 });
}
export async function endSession(c: Context) {
  const token = getCookie(c, COOKIE);
  if (token) await q("delete from sessions where hash = ?", [sha256(token)]);
  // A __Host- cookie can only be cleared the way it was set.
  deleteCookie(c, COOKIE, { path: "/", secure });
}

export async function userFromCookie(cookie: string | undefined): Promise<User | null> {
  if (!cookie) return null;
  return (await one<User>("select u.* from sessions s join users u on u.id = s.user_id where s.hash = ? and s.ends > ?", [sha256(cookie), Date.now()])) ?? null;
}
export const sessionUser = (c: Context) => userFromCookie(getCookie(c, COOKIE));
export const sessionCookieFrom = (header: string | undefined) => header?.split(/;\s*/).find((s) => s.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);

/** A visitor always has an identity: signed in, or a named guest made on first contact. */
export async function visitor(c: Context): Promise<User> {
  const known = await sessionUser(c);
  if (known) return known;
  limit(`guest:${ip(c)}`, 20, 40);
  const guest = await createGuest();
  await startSession(c, guest.id);
  return guest;
}

/** Asked wherever something new is made, not where people come in: a visitor gets an identity in many ways. Adding to someone else's shared page is up to its owner. */
export function mayMake(u: User) {
  if (u.guest && !ANONYMOUS) throw new Oops(401, "signed_out", "This server needs an account. Sign in with your email first.");
}

export interface Token { id: string; user_id: string; scope: string; kind: string; name: string; resource: string | null; used: number | null }
export async function userFromBearer(header: string | undefined): Promise<{ user: User; token: Token } | null> {
  const m = header?.match(/^Bearer\s+(\S+)$/i);
  if (!m) return null;
  const token = await one<Token>("select * from tokens where hash = ? and kind <> 'refresh' and (ends is null or ends > ?)", [sha256(m[1]), Date.now()]);
  if (!token) return null;
  if (!token.used || Date.now() - token.used > 3600_000) await q("update tokens set used = ? where id = ?", [Date.now(), token.id]);
  const user = await one<User>("select * from users where id = ?", [token.user_id]);
  return user ? { user, token } : null;
}
export async function createToken(userId: string, name: string, kind: "api" | "oauth" | "refresh", scope: string, opts: { clientId?: string; resource?: string; days?: number } = {}) {
  const raw = secretToken(kind === "refresh" ? "afr" : "af");
  const id = newId();
  await q("insert into tokens (id, hash, user_id, name, kind, scope, client_id, resource, made, ends) values (?,?,?,?,?,?,?,?,?,?)", [
    id, sha256(raw), userId, name, kind, scope, opts.clientId ?? null, opts.resource ?? null, Date.now(), opts.days ? Date.now() + opts.days * DAY : null,
  ]);
  return { id, raw };
}

/** Set by the host in front of the app (server/node.ts, server/worker.ts), which overwrites anything a caller sends. */
export const ip = (c: Context) => c.req.header("x-af-ip") ?? "local";

// ---- Sign in with a six-digit code ------------------------------------------------------------

const clean = (email: string) => {
  const e = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new Oops(400, "bad_email", "That doesn't look like an email address.");
  return e;
};

/** `here` is true when the person is at the machine this runs on. Only then may the code be shown on screen. */
export async function sendCode(address: string, here = false): Promise<{ sent: boolean; code?: string }> {
  const email = clean(address);
  limit(`code:${email}`, 2, 5);
  if (SIGNUPS === "invite" && !ADMIN_EMAILS.includes(email) && !(await one("select 1 from users where email = ? union select 1 from grants where email = ?", [email, email])))
    throw new Oops(403, "invite_only", "This server is invite-only. Ask its owner to share something with you first.");
  const code = String(randomInt(1000000)).padStart(6, "0");
  await q("insert into login_codes (email, hash, tries, ends) values (?, ?, 0, ?) on conflict (email) do update set hash = excluded.hash, tries = 0, ends = excluded.ends", [email, sha256(email + code), Date.now() + 15 * 60_000]);
  if (!platform().mailWorks) {
    // Anyone could ask for anyone's code, so without mail it goes to the server's owner instead.
    if (here || process.env.SHOW_CODES === "on") return { sent: false, code };
    console.log(`Sign-in code for ${email}: ${code}`);
    return { sent: false };
  }
  await platform().mail(email, `${code} is your ${PRODUCT} code`, `Your sign-in code is ${code}\n\nIt works for 15 minutes. If you didn't ask for it, ignore this email.\n`);
  return { sent: true };
}

/** Checks a code and returns the account. Signing in from a guest session keeps the guest's work. */
export async function verifyCode(address: string, code: string, current: User | null): Promise<User> {
  const email = clean(address);
  const row = await one("update login_codes set tries = tries + 1 where email = ? and ends > ? returning *", [email, Date.now()]);
  if (!row || row.tries > 6) throw new Oops(400, "code_expired", "That code has expired. Ask for a new one.");
  if (row.hash !== sha256(email + code.trim())) throw new Oops(400, "wrong_code", "That code doesn't match. Check the latest email.");
  await q("delete from login_codes where email = ?", [email]);
  const admin = Number(ADMIN_EMAILS.includes(email));
  const known = await one<User>("select * from users where email = ?", [email]);
  if (known) {
    if (current?.guest && current.id !== known.id) await absorb(current.id, known.id, true);
    return known;
  }
  if (current?.guest) {
    await q("update pages set ends = null where owner_id = ?", [current.id]);
    return (await one<User>("update users set email = ?, guest = 0, name = ?, admin = ? where id = ? returning *", [email, nameFrom(email), admin, current.id]))!;
  }
  return (await one<User>("insert into users (id, email, guest, name, admin, made) values (?, ?, 0, ?, ?, ?) returning *", [newId(), email, nameFrom(email), admin, Date.now()]))!;
}
const nameFrom = (email: string) => email.split("@")[0].split(/[._+-]/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ") || "Someone";

/** Moves everything a guest made into an account, and removes the guest. `same`: they are one person, so what they allowed stays allowed. A claimed page was written by someone else and has to ask again. */
export async function absorb(from: string, to: string, same = false) {
  await batch([
    ["update pages set owner_id = ?, ends = null where owner_id = ?", [to, from]],
    ["update versions set proof = json_set(proof, '$.by', ?) where json_extract(proof, '$.by') = ? and page_id in (select id from pages where owner_id = ?)", [to, from, to]],
    ["update brands set owner_id = ?, is_default = 0 where owner_id = ?", [to, from]],
    ["update or ignore secrets set user_id = ? where user_id = ?", [to, from]],
    ["update tokens set user_id = ? where user_id = ?", [to, from]],
    same ? ["update or ignore route_oks set owner_id = ? where owner_id = ?", [to, from]] : ["delete from route_oks where owner_id = ?", [from]],
    ...["threads", "comments", "uploads", "versions"].map((t): [string, unknown[]] => [`update ${t} set author_id = ? where author_id = ?`, [to, from]]),
    ["delete from sessions where user_id = ?", [from]],
    ["delete from users where id = ?", [from]],
  ]);
}
