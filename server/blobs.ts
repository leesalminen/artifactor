import { LIMITS } from "./config.ts";
import { one, platform, q } from "./platform.ts";
import { Oops, sha256 } from "./util.ts";

/** Content-addressed bytes: the same file is stored once, however many versions use it. A small cache sits in front. */
const cache = new Map<string, Uint8Array>();
let held = 0;
const MAX = 32 * 1024 * 1024;

export async function putBlob(data: Uint8Array | string): Promise<{ hash: string; size: number }> {
  const buf = Buffer.from(data as any);
  const hash = sha256(buf);
  if (!cache.has(hash) && !(await platform().blobs.has(hash))) await platform().blobs.put(hash, buf);
  remember(hash, buf);
  return { hash, size: buf.length };
}
export async function getBlob(hash: string): Promise<Buffer | null> {
  const buf = cache.get(hash) ?? (await platform().blobs.get(hash));
  if (!buf) return null;
  remember(hash, buf);
  return Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
}
function remember(hash: string, buf: Uint8Array) {
  if (buf.length > 1024 * 1024 || cache.has(hash)) return;
  cache.set(hash, buf);
  held += buf.length;
  for (const [k, v] of cache) {
    if (held <= MAX) break;
    cache.delete(k);
    held -= v.length;
  }
}

/** Who uses which bytes. When the last user goes, so do the bytes: deleting a page really deletes it. Says which were new to this owner. */
export interface Held { hash: string; size: number }
export async function hold(owner: string, what: Held[]): Promise<string[]> {
  const all = [...new Map(what.map((h) => [h.hash, h])).values()], added: string[] = [];
  // D1 takes at most 100 values in one statement.
  for (let i = 0; i < all.length; i += 30) {
    const some = all.slice(i, i + 30);
    added.push(...(await q<{ hash: string }>(`insert or ignore into refs (hash, owner, size) values ${some.map(() => "(?,?,?)").join(",")} returning hash`, some.flatMap((h) => [h.hash, owner, h.size]))).map((r) => r.hash));
  }
  return added;
}
/** Lets go of everything an owner holds. */
export const release = async (owner: string) => unused((await q<{ hash: string }>("delete from refs where owner = ? returning hash", [owner])).map((r) => r.hash));
/** Lets go of some of it, except what one of the owner's uploads, versions or pictures still needs. */
export async function letGo(owner: string, hashes: string[]) {
  const gone: string[] = [];
  for (const h of new Set(hashes)) gone.push(...(await q<{ hash: string }>(`delete from refs where owner = ? and hash = ?
    and not exists (select 1 from uploads where hash = ? and (page_id = ? or 'brand:' || brand_id = ?))
    and not exists (select 1 from versions where page_id = ? and (instr(files, ?) > 0 or instr(coalesce(proof, ''), ?) > 0))
    and not exists (select 1 from pages where id = ? and thumb = ?) returning hash`, [owner, h, h, owner, owner, owner, h, h, owner, h])).map((r) => r.hash));
  await unused(gone);
}
async function unused(mine: string[]) {
  for (let i = 0; i < mine.length; i += 40) {
    const some = mine.slice(i, i + 40), used = new Set((await q<{ hash: string }>(`select distinct hash from refs where hash in (${some.map(() => "?").join(",")})`, some)).map((r) => r.hash));
    for (const h of some) if (!used.has(h)) { cache.delete(h); await platform().blobs.remove(h); }
  }
}

/** What someone's pages and brands take up, with the same bytes counted once. `also` is a page that isn't written down yet. */
export const storedBy = async (userId: string, also = "") => (await one<{ n: number }>(`select coalesce(sum(size), 0) n from (select max(size) size from refs where owner in (select id from pages where owner_id = ? union all select 'brand:' || id from brands where owner_id = ? union all select ?) group by hash)`, [userId, userId, also]))!.n;
const storedByGuests = async () => (await one<{ n: number }>(`select (select coalesce(sum(r.size), 0) from users u join pages p on p.owner_id = u.id join refs r on r.owner = p.id where u.guest = 1) + (select coalesce(sum(r.size), 0) from users u join brands b on b.owner_id = u.id join refs r on r.owner = 'brand:' || b.id where u.guest = 1) n`))!.n;

/**
 * Keeps bytes someone sent, if there's room. It counts for whoever owns the page or brand, whoever sent it. They are
 * held before they are counted, so uploads at the same moment can't slip past together, and counted before they are
 * stored. `visitor`: from someone who can't edit. Those may fill half, so they can never stop the owner from working.
 */
export async function keep(owner: string, userId: string, what: (Held & { bytes?: Uint8Array })[], visitor = false): Promise<string[]> {
  const added = await hold(owner, what);
  try {
    if (added.length) await room(owner, userId, visitor);
    for (const w of what) if (w.bytes) await putBlob(w.bytes);
  } catch (e) { await letGo(owner, added); throw e; }
  return added;
}
async function room(owner: string, userId: string, visitor: boolean) {
  const guest = !!(await one<{ guest: number }>("select guest from users where id = ?", [userId]))?.guest;
  const max = guest ? LIMITS.guestStorageBytes : LIMITS.storageBytes, full = (say: string) => new Oops(413, "storage_full", say);
  const used = max === Infinity ? 0 : await storedBy(userId, owner);
  if (used > max) throw full(`There's no room for that: ${guest ? "a guest workspace" : "a workspace"} holds ${Math.round(max / 1048576)} MB. Delete uploads or pages you don't need, and empty the trash.${guest ? " With an email there's more room, and everything here comes with you." : ""}`);
  if (visitor && used > max / 2) throw full("This page can't take more files from visitors. Its owner can make room.");
  if (guest && LIMITS.allGuestsStorageBytes !== Infinity && (await storedByGuests()) > LIMITS.allGuestsStorageBytes) throw full("This server has no more room for people without an account. Sign in with an email to go on.");
}
