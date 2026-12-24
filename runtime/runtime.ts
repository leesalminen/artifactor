import { applyWrite, LocalDb, newId, patch, select, type Doc, type Query, type Write } from "./local.ts";
import { installClaude } from "./claude.ts";
import { editing } from "./editing.ts";

/**
 * The script every page gets, and the whole of `window.artifactor`.
 * It reaches the service through the window around the page (the viewer), so the page itself never
 * holds a credential. Exported files have no window around them and keep their data locally.
 */
const tag = document.currentScript as HTMLScriptElement;
const APP = tag.dataset.app ?? "", MODE = (tag.dataset.mode ?? "file") as "view" | "edit" | "proof" | "embed" | "file";
const html = document.documentElement;
const framed = window.parent !== window && MODE !== "file" && MODE !== "proof";

export interface Person { id: string; name: string; guest: boolean; color: string }
export interface Peer { id: string; user: Person | null; state: any; me: boolean }
export interface Me extends Person { role: string; can: { write: boolean; edit: boolean; comment: boolean; own: boolean } }
export class AfError extends Error { constructor(public code: string, message: string, public extra?: any) { super(message); this.name = "ArtifactorError"; } }

// ---- Reaching the service -------------------------------------------------------------------------

type Handler = (m: any) => void;
const on: Record<string, Set<Handler>> = {};
export const hear = (ev: string, fn: Handler) => { (on[ev] ??= new Set()).add(fn); return () => void on[ev].delete(fn); };
const emit = (ev: string, m: any) => on[ev]?.forEach((fn) => { try { fn(m); } catch (e) { setTimeout(() => { throw e; }); } });

let seq = 0;
const open = new Map<number, { done(v: any): void; fail(e: Error): void; text?: (t: string) => void }>();
const post = (m: any, transfer?: Transferable[]) => parent.postMessage({ af: 1, ...m }, APP, transfer);
const ANON: Me = { id: "me", name: "You", guest: true, color: "#d9442b", role: "owner", can: { write: true, edit: true, comment: false, own: true } };
let me: Me = ANON;

const scratch = MODE === "proof" || MODE === "file" || !framed
  ? new LocalDb(() => me.id, MODE === "proof" ? (c) => remote("db.query", { collection: c, limit: 2000 }) : undefined, MODE === "file" ? `artifactor:${tag.dataset.id}` : MODE === "proof" && (window as any).__afKeep ? "artifactor:proof" : undefined)
  : null;
/** A look can pretend the page already holds records. */
if (MODE === "proof" && (window as any).__afSeed) scratch!.seed(Object.fromEntries(Object.entries((window as any).__afSeed as Record<string, any[]>).map(([c, l]) => [c, l.map((r, i) => { const { id, by, _by, ...data } = r; return { id: String(id ?? `sample${i + 1}`), data, by: by ?? _by ?? "me", rev: 1, at: Date.now() - (l.length - i) * 60_000, made: Date.now() - (l.length - i) * 60_000 }; })])));
/** A proof can be anyone: what a viewer is refused on the page, they're refused here too. */
const RANKS = ["none", "viewer", "commenter", "contributor", "editor", "owner"], AS: string | undefined = MODE === "proof" ? (window as any).__afAs : undefined;
const rank = (level: string) => RANKS.indexOf(level);
function permit(op: "read" | "write", collection: string, id?: string, by?: string | null) {
  const db = manifest().db ?? {}, rule = db[collection] ?? db["*"] ?? {}, level = rule[op] ?? (op === "read" ? "viewer" : "contributor"), own = level === "own" || level === "author";
  if (rank(me.role) < rank(own ? (op === "read" ? "viewer" : "contributor") : level)) throw new AfError(op === "read" ? "not_allowed" : "not_writer", `Only people with ${own ? "contributor" : level} access can ${op === "read" ? "read" : "change"} "${collection}".`);
  if (op === "read") return level === "author" || (level === "own" && rank(me.role) < 4);
  if (rule.perPerson && id && id !== me.id && rank(me.role) < 4) throw new AfError("one_each", `"${collection}" keeps one record per person, and that one isn't yours.`);
  if (by && by !== me.id && (level === "author" || (level === "own" && rank(me.role) < 4))) throw new AfError("not_yours", level === "author" ? "Only the person who added that can change it." : "You can only change what you added.");
  return rule.perPerson;
}
const readable = async (q: Query) => { const own = permit("read", q.collection); return scratch!.query(own ? { ...q, where: [...(q.where ?? []), ["by", "==", me.id]] } : q); };
const subs = new Map<string, { query: Query; fn: (docs: Doc[]) => void; fail: (e: Error) => void }>();

async function remote(op: string, x: any) {
  const base = location.pathname.match(/^\/~[^/]+/)?.[0];
  const r = await (await fetch(`${base}/_op`, { method: "POST", body: JSON.stringify({ op, x }) })).json();
  if (!r.ok) throw new AfError(r.code, r.message, r.extra);
  return r.r;
}
let touched = false;
for (const e of ["pointerdown", "keydown"]) addEventListener(e, () => (touched = true), { capture: true, once: true });
async function local(op: string, x: any): Promise<any> {
  switch (op) {
    case "db.query": return readable(x);
    case "db.sub": return readable(x.query);
    case "db.write": {
      if (!touched) (window as any).__afWrites = ((window as any).__afWrites ?? 0) + 1;
      for (const w of x.writes as Write[]) {
        const [cur] = w.id ? await scratch!.query({ collection: w.collection, where: [["id", "==", w.id]], limit: 1 }) : [];
        if (permit("write", w.collection, w.id, cur?.by) && !w.id) w.id = me.id;
      }
      const out = await scratch!.write(x.writes);
      for (const c of new Set(x.writes.map((w: Write) => w.collection))) for (const [sub, s] of subs) if (s.query.collection === c) emit("db", { sub, docs: await readable(s.query) });
      return out;
    }
    case "db.unsub": case "room.state": case "room.leave": return null;
    case "room.join": return { self: "self", peers: [{ id: "self", user: me, state: null }] };
    case "room.send": setTimeout(() => emit("room.event", { room: x.room, topic: x.topic, data: x.data, from: { id: "self", user: me }, self: true })); return null;
    case "me": return AS ? { id: "visitor", name: "Robin", guest: AS === "viewer", color: "#7a5cd6", role: AS, can: { write: rank(AS) >= 3, edit: rank(AS) >= 4, comment: rank(AS) >= 2, own: false } } : MODE === "proof" ? remote(op, x) : ANON;
    case "people": return MODE === "proof" ? { ...(await remote(op, x)), ...(AS ? { [me.id]: me } : {}) } : { [me.id]: me };
    case "files.list": return MODE === "proof" ? remote(op, x) : [];
    case "download": return save(x);
    case "ai.ask": throw new AfError("no_model", "There is no AI model here, so pages can't ask one.");
    default: throw new AfError("offline", "That only works on the published page.");
  }
}
export function call(op: string, x: any = {}, opts: { onText?: (t: string) => void; signal?: AbortSignal; transfer?: Transferable[] } = {}): Promise<any> {
  if (scratch) return local(op, x);
  return new Promise((done, fail) => {
    const i = ++seq;
    open.set(i, { done, fail, text: opts.onText });
    opts.signal?.addEventListener("abort", () => { if (open.delete(i)) { post({ op: "cancel", x: { i } }); fail(new DOMException("Stopped", "AbortError")); } });
    // Before the viewer answers "hello" there's nobody to hear, so calls wait.
    greeted.then(() => post({ i, op, x }, opts.transfer));
  });
}
let greet!: () => void;
const greeted = new Promise<void>((r) => (greet = r));
let known!: () => void;
const ready = new Promise<void>((r) => (known = r));

if (framed) {
  addEventListener("message", (e) => {
    if (e.source !== parent || e.origin !== APP || !e.data?.af) return;
    const m = e.data;
    if (m.i) {
      const w = open.get(m.i);
      if (!w) return;
      if ("text" in m) return w.text?.(m.text);
      open.delete(m.i);
      return m.ok ? w.done(m.r) : w.fail(new AfError(m.code, m.message, m.extra));
    }
    if (m.ev === "hello") {
      me = m.me; setTheme(m.theme);
      greet(); known();
      restore(m.keep);
      return;
    }
    if (m.ev === "online") return resume();
    if (m.ev === "theme") return setTheme(m.theme);
    if (m.ev === "me") { me = m.me; }
    if (m.ev === "tweak") return tweak(m);
    if (m.ev === "brand") return restyle(m.css, m.theme);
    if (m.ev === "snapshot") return post({ ev: "snapshot", n: m.n, keep: capture() });
    emit(m.ev, m);
  });
  const hi = () => post({ ev: "hello", v: Number(tag.dataset.v), title: document.title, mode: MODE });
  hi();
  // The viewer may start listening after we do.
  const again = setInterval(hi, 250);
  greeted.then(() => clearInterval(again));
  addEventListener("DOMContentLoaded", () => post({ ev: "ready", title: document.title }));
  addEventListener("load", () => post({ ev: "loaded" }));
  addEventListener("hashchange", () => post({ ev: "hash", hash: location.hash }));
  addEventListener("keydown", (e) => { if ((e.metaKey || e.ctrlKey) && e.key === "k") { e.preventDefault(); post({ ev: "key", key: "k" }); } });
  addEventListener("error", (e) => { if (e.message) post({ ev: "problem", say: `${e.message}${e.lineno ? ` (line ${e.lineno})` : ""}` }); });
  addEventListener("unhandledrejection", (e) => post({ ev: "problem", say: String(e.reason?.message ?? e.reason).slice(0, 300) }));
  addEventListener("securitypolicyviolation", (e) => post({ ev: "problem", say: `Blocked: ${e.blockedURI.slice(0, 200)}. Add its host to "connect" in the page's artifactor block.` }));
  addEventListener("click", (e) => { // Links leave through the viewer: a sandboxed frame shouldn't navigate itself away.
    const a = (e.target as Element)?.closest?.("a[href]") as HTMLAnchorElement | null;
    if (!a || e.defaultPrevented || e.button || a.hasAttribute("download")) return;
    const u = new URL(a.href, location.href);
    if (u.origin === location.origin || !/^(https?|mailto|tel):$/.test(u.protocol)) return;
    e.preventDefault();
    post({ ev: "link", href: u.href });
  });
  if (MODE === "edit" || MODE === "view") editing({ post, hear, mode: MODE });
} else queueMicrotask(async () => { me = await local("me", {}).catch(() => ANON); known(); greet(); });

// An upload opens only for its page, which it knows by the address of whoever asks. A link can hide that, so it's given the page's own.
addEventListener("click", (e) => { const a = (e.target as Element)?.closest?.("a[href]") as HTMLAnchorElement | null, base = location.pathname.match(/^\/~[^/]+/)?.[0]; if (a && base && a.origin === location.origin && a.pathname.startsWith("/_blob/")) a.href = base + a.pathname; }, true);

/** After a dropped connection, ask for everything again; the answers are whole, so nothing is missed. */
function resume() {
  for (const [sub, s] of subs) call("db.sub", { sub, query: s.query }).then((docs) => emit("db", { sub, docs }), s.fail);
  for (const r of rooms.values()) r.rejoin();
}

// ---- Theme and tweaks -----------------------------------------------------------------------------

const fixed = tag.dataset.theme;
const system = matchMedia("(prefers-color-scheme: dark)");
/** The look the brand opens in, until the person reading picks one. */
let own = tag.dataset.own, picked: string = (tag.dataset.mode === "proof" && (window as any).__afTheme) || "auto";
let theme = fixed ?? (picked === "auto" ? (own ?? "auto") : picked);
export const isDark = () => (theme === "dark" ? true : theme === "light" ? false : system.matches);
function setTheme(t?: string) {
  picked = t ?? "auto";
  theme = fixed ?? (picked === "auto" ? (own ?? "auto") : picked);
  if (theme === "auto") delete html.dataset.theme; else html.dataset.theme = theme;
  emit("themechange", { dark: isDark() });
}
if (theme !== "auto") setTheme(picked);
system.addEventListener("change", () => emit("themechange", { dark: isDark() }));
/** The brand changed while the page is open: the new sheet loads first, then the old one goes, so nothing flashes. */
function restyle(css: string, like?: string) {
  const old = document.querySelector<HTMLLinkElement>("link[data-af-brand]");
  if (!old || old.getAttribute("href") === css) return;
  const next = old.cloneNode() as HTMLLinkElement;
  next.href = css;
  next.onload = () => { old.remove(); own = like && like !== "auto" ? like : undefined; setTheme(picked); };
  next.onerror = () => next.remove();
  old.after(next);
}
for (const [attr, value] of Object.entries(JSON.parse(tag.dataset.attrs ?? "{}"))) tweak({ attr, value });
function tweak(m: { var?: string; attr?: string; value: any; unit?: string }) {
  if (m.var) m.value === null ? html.style.removeProperty(m.var) : html.style.setProperty(m.var, `${m.value}${m.unit ?? ""}`);
  if (m.attr) m.value === false || m.value === null ? html.removeAttribute(m.attr) : html.setAttribute(m.attr, m.value === true ? "" : String(m.value));
  emit("tweak", m);
}

// ---- Keeping your place when a new version arrives ------------------------------------------------

const keepers: { get: () => any; set: (v: any) => void }[] = [];
let kept: any[] | null = null;
const fieldKey = (el: Element, i: number) => el.id || `${(el as HTMLInputElement).name || ""}|${el.getAttribute("aria-label") ?? ""}|${el.tagName}|${i}`;
const fields = () => [...document.querySelectorAll<HTMLInputElement>("input,textarea,select,details,[contenteditable=true]")].filter((e) => !/^(password|file|hidden)$/.test(e.type));
function capture() {
  return {
    y: scrollY, x: scrollX, hash: location.hash,
    fields: fields().slice(0, 500).map((e, i) => [fieldKey(e, i), e.tagName === "DETAILS" ? (e as any).open : /^(checkbox|radio)$/.test(e.type) ? e.checked : e.isContentEditable ? e.innerHTML : e.value]),
    kept: keepers.map((k) => { try { return JSON.parse(JSON.stringify(k.get() ?? null)); } catch { return null; } }),
  };
}
/** Puts the old version's state back, then tells the viewer this version is fit to be seen. */
function restore(s: any) {
  if (!s) return post({ ev: "settled" });
  kept = s.kept;
  keepers.forEach((k, i) => kept?.[i] != null && k.set(kept[i]));
  const go = () => {
    const old = new Map(s.fields);
    fields().forEach((e, i) => {
      const v = old.get(fieldKey(e, i));
      if (v === undefined) return;
      if (e.tagName === "DETAILS") (e as any).open = v;
      else if (/^(checkbox|radio)$/.test(e.type)) { if (e.checked !== v) { e.checked = v as boolean; e.dispatchEvent(new Event("change", { bubbles: true })); } }
      else if (e.isContentEditable) return;
      else if (e.value !== v && e.value === (e.defaultValue ?? "")) { e.value = v as string; e.dispatchEvent(new Event("input", { bubbles: true })); }
    });
    // Rows from the database make the page taller, so wait for the first answers before scrolling.
    Promise.race([Promise.allSettled(first), new Promise((r) => setTimeout(r, 900))]).then(() => {
      let still = true;
      for (const e of ["wheel", "pointerdown", "keydown", "touchstart"]) addEventListener(e, () => (still = false), { once: true, passive: true });
      const place = () => { if (still && (scrollY !== s.y || scrollX !== s.x)) scrollTo({ left: s.x, top: s.y, behavior: "instant" }); };
      place();
      post({ ev: "settled" });
      if (document.readyState !== "complete") addEventListener("load", place);
    });
  };
  document.readyState === "loading" ? addEventListener("DOMContentLoaded", () => setTimeout(go)) : go();
}
/** The first answer to each live query. */
const first: Promise<unknown>[] = [];

// ---- Database -------------------------------------------------------------------------------------

export type Rec = Record<string, any> & { id: string };
/** Records arrive flat: your fields, plus id, and _by, _at, _made, _rev. */
const flat = (d: Doc): Rec => ({ ...d.data, id: d.id, _by: d.by, _at: d.at, _made: d.made, _rev: d.rev });
const bare = (o: any) => Object.fromEntries(Object.entries(o ?? {}).filter(([k]) => k !== "id" && !/^_(by|at|made|rev)$/.test(k)));
interface Ask { where?: any; orderBy?: string | string[]; limit?: number }
/** where: {done: false, votes: {">": 3}} or [["done","==",false]]. orderBy: "-votes" for descending. */
function toQuery(collection: string, a: Ask = {}): Query {
  const where = Array.isArray(a.where) ? a.where : Object.entries(a.where ?? {}).flatMap(([f, v]: any) => (v && typeof v === "object" && !Array.isArray(v) ? Object.entries(v).map(([op, x]) => [f, op, x]) : [[f, Array.isArray(v) ? "in" : "==", v]]));
  const order = (Array.isArray(a.orderBy) ? a.orderBy : a.orderBy ? [a.orderBy] : []).map((s) => (s.startsWith("-") ? [s.slice(1), "desc"] : [s, "asc"]) as [string, "asc" | "desc"]);
  return { collection, where: where as any, orderBy: order, limit: a.limit };
}

const inflight: Write[] = [];
const views = new Set<{ collection: string; draw: () => void }>();
const redraw = (c: string) => views.forEach((v) => v.collection === c && v.draw());

/** A live query. The page sees its own writes at once, and the server's answer as soon as it lands. */
export function watchDocs(query: Query, fn: (docs: Doc[], pending: boolean) => void, fail: (e: Error) => void = (e) => console.error(e)) {
  const sub = newId(8);
  let base: Doc[] | null = null, last = "";
  const view = {
    collection: query.collection,
    draw() {
      if (!base) return;
      const mine = inflight.filter((w) => w.collection === query.collection);
      let docs = base;
      for (const w of mine) try { docs = applyWrite(docs, w, me.id).docs; } catch {}
      if (mine.length) docs = select(docs, query);
      const now = JSON.stringify(docs) + mine.length;
      if (now !== last) { last = now; fn(docs, mine.length > 0); }
    },
  };
  views.add(view);
  const off = hear("db", (m) => { if (m.sub === sub) { base = m.docs; view.draw(); } });
  subs.set(sub, { query, fn: () => {}, fail });
  const got = call("db.sub", { sub, query }).then((docs) => { base ??= docs; view.draw(); }, fail);
  if (first.length < 60) first.push(got);
  return () => { off(); views.delete(view); if (subs.delete(sub)) call("db.unsub", { sub }).catch(() => {}); };
}
export async function writeDocs(writes: Write[]): Promise<(Doc | null)[]> {
  writes = writes.map((w) => (w.op === "add" && !w.id ? { ...w } : w));
  // Records keyed to the person get their id from the server, so those aren't guessed at.
  const guess = writes.filter((w) => w.id);
  inflight.push(...guess);
  const touchedCols = new Set(writes.map((w) => w.collection));
  touchedCols.forEach(redraw);
  try { return await call("db.write", { writes }); }
  finally {
    // Leave the guess up for a moment, so there's no flicker between the answer and the live update.
    setTimeout(() => { for (const w of guess) inflight.splice(inflight.indexOf(w), 1); touchedCols.forEach(redraw); }, scratch ? 0 : 60);
  }
}
function collection(name: string) {
  const w = async (writes: Write[]) => (await writeDocs(writes)).map((d) => d && flat(d));
  return {
    name,
    /** Calls back now and on every change. Returns a function that stops it. */
    live(fn: (rows: Rec[], info: { pending: boolean }) => void, ask?: Ask, fail?: (e: Error) => void) { return watchDocs(toQuery(name, ask), (d, pending) => fn(d.map(flat), { pending }), fail); },
    async list(ask?: Ask): Promise<Rec[]> { return (await call("db.query", toQuery(name, ask))).map(flat); },
    async get(id: string): Promise<Rec | null> { const [d] = await call("db.query", { collection: name, where: [["id", "==", id]], limit: 1 }); return d ? flat(d) : null; },
    async add(data: any) { return (await w([{ op: "add", collection: name, id: data?.id ?? (perPerson.has(name) ? undefined : newId()), data: bare(data) }]))[0]!; },
    async set(id: string, data: any) { return (await w([{ op: "set", collection: name, id, data: bare(data) }]))[0]!; },
    async update(id: string, data: any, o: { rev?: number } = {}) { return (await w([{ op: "update", collection: name, id, data: bare(data), rev: o.rev }]))[0]!; },
    async remove(id: string) { await w([{ op: "remove", collection: name, id }]); },
  };
}
const manifest = () => { try { return JSON.parse(document.getElementById("artifactor")?.textContent ?? "{}"); } catch { return {}; } };
const perPerson = { has: (n: string) => !!manifest().db?.[n]?.perPerson };
/** Several writes that all happen or none do. */
async function batch(fn: (db: (name: string) => Pick<ReturnType<typeof collection>, "add" | "set" | "update" | "remove">) => void) {
  const writes: Write[] = [];
  const push = (w: Write) => { writes.push(w); return Promise.resolve(null as any); };
  fn((c) => ({ add: (d) => push({ op: "add", collection: c, id: d?.id ?? newId(), data: bare(d) }), set: (id, d) => push({ op: "set", collection: c, id, data: bare(d) }), update: (id, d) => push({ op: "update", collection: c, id, data: bare(d) }), remove: (id) => push({ op: "remove", collection: c, id }) }));
  return writes.length ? (await writeDocs(writes)).map((d) => d && flat(d)) : [];
}

// ---- Rooms ----------------------------------------------------------------------------------------

export class Room {
  peers: Peer[] = [];
  self = "";
  private state: any = null;
  private topics = new Map<string, Set<(data: any, from: Peer) => void>>();
  private watchers = new Set<(p: Peer[]) => void>();
  private offs: (() => void)[] = [];
  private queued: ReturnType<typeof setTimeout> | null = null;
  joined: Promise<void>;
  constructor(public name: string) {
    this.offs.push(hear("room.peers", (m) => m.room === name && this.take(m.peers)), hear("room.event", (m) => {
      if (m.room !== name) return;
      const from: Peer = { ...m.from, state: this.peers.find((p) => p.id === m.from.id)?.state, me: m.self };
      for (const t of [m.topic, "*"]) this.topics.get(t)?.forEach((fn) => fn(m.data, from));
    }));
    this.joined = this.rejoin();
  }
  rejoin() { return call("room.join", { room: this.name }).then((r) => { this.self = r.self; this.take(r.peers); if (this.state !== null) return call("room.state", { room: this.name, state: this.state }); }).catch((e) => console.error(e)); }
  private take(list: any[]) { this.peers = list.map((p) => ({ ...p, me: p.id === this.self })); this.watchers.forEach((f) => f(this.peers)); }
  /** What others see about you: a cursor, a selection, whether you're typing. Calls close together become one. */
  set(state: any) {
    this.state = state && typeof state === "object" ? { ...(this.state ?? {}), ...state } : state;
    if (scratch) { this.peers = this.peers.map((p) => (p.me ? { ...p, state: this.state } : p)); this.watchers.forEach((f) => f(this.peers)); return; }
    this.queued ??= setTimeout(() => { this.queued = null; call("room.state", { room: this.name, state: this.state }).catch(() => {}); }, 45);
  }
  send(topic: string, data?: any) { return call("room.send", { room: this.name, topic, data }); }
  on(topic: string, fn: (data: any, from: Peer) => void) { (this.topics.get(topic) ?? (this.topics.set(topic, new Set()), this.topics.get(topic)!)).add(fn); return () => void this.topics.get(topic)?.delete(fn); }
  onPeers(fn: (p: Peer[]) => void) { this.watchers.add(fn); if (this.peers.length) fn(this.peers); return () => void this.watchers.delete(fn); }
  leave() { this.offs.forEach((f) => f()); rooms.delete(this.name); return call("room.leave", { room: this.name }).catch(() => {}); }
}
const rooms = new Map<string, Room>();
export const room = (name = "lobby") => rooms.get(name) ?? (rooms.set(name, new Room(name)), rooms.get(name)!);

// ---- Everything else --------------------------------------------------------------------------------

export const files = {
  /** Stores a file with the page and returns {id, url, name, type, size}. The url works in src and href for as long as the page lives. */
  async upload(file: Blob, name = (file as File).name ?? "file") { if (scratch) return { id: newId(), name, type: file.type, size: file.size, url: URL.createObjectURL(file) }; return call("files.upload", { name, type: file.type, data: file }); },
  list: () => call("files.list"),
  remove: (id: string) => call("files.remove", { id }),
};
function save(x: { name: string; data: any; type?: string }) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(x.data instanceof Blob ? x.data : new Blob([x.data], { type: x.type ?? "text/plain" }));
  a.download = x.name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
export const download = (name: string, data: Blob | string | ArrayBuffer, type?: string) => call("download", { name, data: data instanceof Blob ? data : new Blob([data], { type: type ?? "text/plain" }), type });
/** A declared API route, called with fetch's own arguments. The key stays on the server. */
export const api = (path: string, init?: RequestInit) => {
  if (MODE === "file") return Promise.reject(new AfError("offline", "This is a saved copy, so it can't reach that API."));
  return fetch(`${location.pathname.match(/^\/~[^/]+/)![0]}/_api/${path.replace(/^\//, "")}`, init);
};

const artifactor = {
  version: 1,
  /** Resolves once the page knows who is looking at it. */
  ready,
  get me() { return me; },
  get mode() { return MODE; },
  /** This page's address for other people. location.href is a private one that stops working. */
  get url() { return tag.dataset.url ?? (MODE !== "file" && tag.dataset.app && tag.dataset.id ? `${tag.dataset.app}/a/${tag.dataset.id}` : location.href); },
  db: collection, batch, room, files, download, api,
  people: (ids: string | string[]) => call("people", { ids: [ids].flat() }),
  /** Publishes a new version of this page from inside it. Editors only. */
  publish: (source: string, note?: string) => call("publish", { html: source, note, base: Number(tag.dataset.v) }),
  /** Carries a value across new versions of the page: keep(() => state, (old) => state = old). */
  keep(get: () => any, set: (v: any) => void) { const i = keepers.push({ get, set }) - 1; if (kept?.[i] != null) set(kept[i]); },
  get dark() { return isDark(); },
  onTheme: (fn: (dark: boolean) => void) => hear("themechange", (m) => fn(m.dark)),
  onTweak: (fn: (t: any) => void) => hear("tweak", fn),
  /** Live updates by hand, for kits. */
  _: { call, hear, watchDocs, writeDocs, newId, patch, seed: (all: any) => scratch?.seed(all), scratch: !!scratch },
};
export type Artifactor = typeof artifactor;
Object.defineProperty(window, "artifactor", { value: artifactor, configurable: true });
if (tag.hasAttribute("data-claude") && !(window as any).claude) installClaude(artifactor);
if (MODE === "file") { const s = document.getElementById("artifactor-data"); if (s) try { scratch!.seed(JSON.parse(s.textContent!)); } catch {} }
