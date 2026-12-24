import { atLeast, type Role } from "./access.ts";
import type { User } from "./auth.ts";
import { letGo } from "./blobs.ts";
import { unwrap, type Person, type Who } from "./hub.ts";
import type { Manifest } from "./page.ts";
import { publish } from "./pages.ts";
import { hub, one, q } from "./platform.ts";
import { Oops } from "./util.ts";

const COLORS = ["#d9442b", "#1f7ae0", "#0a8f6a", "#b4329b", "#c77700", "#5b4be0", "#00869c", "#a3293d"];
export const colorOf = (id: string) => COLORS[[...id].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7) % COLORS.length];
export const person = (u: Pick<User, "id" | "name" | "guest">): Person => ({ id: u.id, name: u.name, guest: !!u.guest, color: colorOf(u.id) });
export const abilities = (role: Role) => ({ write: atLeast(role, "contributor"), edit: atLeast(role, "editor"), comment: atLeast(role, "commenter"), own: role === "owner" });
export async function people(ids: string[]): Promise<Record<string, Person>> {
  const list = [...new Set(ids)].slice(0, 200);
  // D1 takes at most 100 values in one statement.
  const rows = (await Promise.all(Array.from({ length: Math.ceil(list.length / 90) }, (_, i) => list.slice(i * 90, i * 90 + 90)).map((some) => q<User>(`select id, name, guest from users where id in (${some.map(() => "?").join(",")})`, some)))).flat();
  return Object.fromEntries(rows.map((u) => [u.id, person(u)]));
}

export interface Caller { pageId: string; userId: string; role: Role; manifest: Manifest; readOnly?: boolean; unlock?: string }

/** Pages written elsewhere may still try, so they get an answer they can show. */
const NO_MODEL = "This server has no AI model, so pages can't ask one.";

/** What page code can ask the service for, apart from live updates, which go through the hub's socket. */
export async function pageOp(c: Caller, op: string, x: any): Promise<unknown> {
  const who: Who = { id: c.userId, role: c.role };
  const mutating = () => { if (c.readOnly) throw new Oops(403, "not_writer", "Read-only while the page is being proofed."); };
  switch (op) {
    case "db.query": return unwrap(await hub(c.pageId).query(who, x));
    case "db.sub": return unwrap(await hub(c.pageId).query(who, x.query));
    case "db.write": mutating(); return unwrap(await hub(c.pageId).write(who, x.writes));
    case "db.unsub": case "room.state": case "room.send": case "room.leave": return null;
    case "room.join": { const u = await one<User>("select * from users where id = ?", [c.userId]); return { self: "me", peers: [{ id: "me", user: u ? person(u) : null, state: null }] }; }
    case "me": { const u = await one<User>("select * from users where id = ?", [c.userId]); return { ...person(u ?? { id: c.userId, name: "Visitor", guest: 1 } as any), role: c.role, can: abilities(c.role) }; }
    case "people": return people(x.ids);
    case "ai.ask": throw new Oops(503, "no_model", NO_MODEL);
    case "publish": {
      mutating();
      const u = (await one<User>("select * from users where id = ?", [c.userId]))!;
      return { version: (await publish(u, { id: c.pageId, files: { "index.html": String(x.html) }, base: x.base, via: "page", unlock: c.unlock, note: x.note ?? "Saved from the page" })).version.n };
    }
    case "files.list": {
      if (!atLeast(c.role, "contributor")) throw new Oops(403, "not_allowed", "Only contributors can list uploads.");
      const all = atLeast(c.role, "editor");
      return (await q(`select * from uploads where page_id = ? ${all ? "" : "and author_id = ?"} order by made desc limit 500`, all ? [c.pageId] : [c.pageId, c.userId])).map(uploadOut);
    }
    case "files.remove": {
      mutating();
      const all = atLeast(c.role, "editor");
      await letGo(c.pageId, (await q<{ hash: string }>(`delete from uploads where page_id = ? and id = ? ${all ? "" : "and author_id = ?"} returning hash`, [c.pageId, `${c.pageId}.${x.id}`, ...(all ? [] : [c.userId])])).map((r) => r.hash));
      return null;
    }
    default: throw new Oops(400, "unknown_op", `Unknown operation "${op}".`);
  }
}
/** Pages know an upload by the last part of its id, which stays the same in copies. */
export const uploadOut = (r: any) => { const id = r.id.split(".").pop(); return { id, name: r.name, type: r.type, size: r.size, url: `/_blob/${id}`, by: r.author_id, at: r.made }; };
