import { readFileSync } from "node:fs";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { code } from "../kit/_qr.ts";
import { KNOWN, strays } from "../runtime/known.ts";
import { evaluate, FUNCTIONS, ref, shift, type Val } from "../kit/_formula.ts";
import { applyWrite, select } from "../runtime/local.ts";
import { outbound, readAtMost } from "../server/bounded.ts";
import { contrast, parseColor, toHex } from "../server/color.ts";
import { compile, palettes, readTokens } from "../server/brands.ts";
import { setSecret } from "../server/config.ts";
import { PageHub, type HubIo, type Sock } from "../server/hub.ts";
import { oauth } from "../server/oauth.ts";
import { gate, inside, outside, outsideLookup, publicHost } from "../server/outside.ts";
import { annotate, asksSecrets, readPage } from "../server/page.ts";
import { asKind } from "../server/pages.ts";
import { setPlatform } from "../server/platform.ts";
import { markOf, proxy, type Calling } from "../server/proxy.ts";
import type { Role } from "../server/access.ts";
import { tweakCss } from "../server/serve.ts";
import { complete } from "../server/tokens.ts";
import { cleanPath, decrypt, encrypt, limit, sign, unsign } from "../server/util.ts";
setSecret("for tests only");

describe("colour", () => {
  it("makes every direction readable in light and dark", () => {
    const all = JSON.parse(readFileSync("craft/directions.json", "utf8"));
    expect(all.length).toBeGreaterThan(20);
    for (const d of all) for (const t of ["light", "dark"] as const) {
      const p = complete(d[t], t), on = (a: string, b: string) => contrast(parseColor(a)!, parseColor(b)!);
      const got = { ink: on(p.ink, p.bg), "ink on surface": on(p.ink, p.surface), muted: on(p.muted, p.bg), "muted on surface": on(p.muted, p.surface), button: on(p["on-accent"], p.accent), link: on(p["accent-ink"], p.bg), "link on surface": on(p["accent-ink"], p.surface) };
      for (const [k, v] of Object.entries(got)) expect(v, `${d.id} ${t} ${k}`).toBeGreaterThanOrEqual(4.49);
    }
  });
  it("reads colours however they're written", () => {
    for (const c of ["#d9442b", "rgb(217 68 43)", "rgb(217, 68, 43)", "hsl(8.6 69.6% 51%)"]) expect(toHex(parseColor(c)!)).toMatch(/^#d[89a]4[345]2[abc]$/);
    expect(parseColor("url(x)")).toBeNull();
  });
  it("turns variables and design tokens into the same brand", () => {
    const css = readTokens(":root{--primary:#0c5c4c;--background:#f4f1ea;--foreground:#13231d;--radius:3px}"), json = readTokens(JSON.stringify({ color: { primary: { $value: "#0c5c4c", $type: "color" }, background: { $value: "#f4f1ea", $type: "color" }, foreground: { $value: "#13231d", $type: "color" } }, radius: { $value: "3px", $type: "dimension" } }));
    expect(palettes(css).light.accent).toBe("#0c5c4c");
    expect(palettes(json).light).toEqual(palettes(css).light);
    expect(compile(css)).toContain("--radius:3px");
  });
  it("can't be used to break out of a style sheet", () => {
    expect(tweakCss({ tweaks: [{ label: "x", type: "color", var: "--x", value: "red}</style><script>alert(1)</script>" }] } as any)).not.toMatch(/<script|\}<\/style><s/);
  });
});

describe("reading a page", () => {
  it("finds the settings, the title, and fields that ask for secrets", () => {
    const i = readPage(`<!doctype html><title>Hi &amp; bye</title><script type="application/json" id="artifactor">{"ai":true}</script><input type=password>`);
    expect(i).toMatchObject({ title: "Hi & bye", manifest: { ai: true }, hasDoctype: true });
    expect(asksSecrets("<p>x</p><input type=PASSWORD>")).toBe(true); expect(asksSecrets(`<input autocomplete="cc-number">`)).toBe(true); expect(asksSecrets("<input type=text>")).toBe(false);
  });
  it("says what's wrong with the settings", () => {
    expect(() => readPage(`<script type="application/json" id="artifactor">{"datbase":{}}</script>`)).toThrow(/datbase/);
    expect(() => readPage(`<script type="application/json" id="artifactor">{oops}</script>`)).toThrow(/JSON/i);
  });
  it("marks editable words with exactly where they are in the source", () => {
    const src = `<body><h1>One &amp; two</h1><div><p>Three <b>four</b></p></div><script>if (a < b) "<p>no</p>"</script></body>`;
    const spots = [...annotate(src).matchAll(/data-af-src="(\d+)-(\d+)"/g)].map((m) => src.slice(+m[1], +m[2]));
    expect(spots).toContain("One &amp; two");
    expect(spots).toContain("Three <b>four</b>");
    expect(spots.join()).not.toContain("no");
  });
});

describe("secrets and limits", () => {
  it("signs, and notices changes and expiry", () => {
    const t = sign({ a: 1, exp: Date.now() + 1000 });
    expect(unsign(t)).toMatchObject({ a: 1 });
    expect(unsign(`${t.slice(0, -2)}xx`)).toBeNull();
    expect(unsign(sign({ exp: Date.now() - 1 }))).toBeNull();
    expect(unsign("")).toBeNull();
  });
  it("encrypts differently each time and opens again", () => {
    expect(encrypt("key")).not.toBe(encrypt("key"));
    expect(decrypt(encrypt("key"))).toBe("key");
  });
  it("lets a burst through, then asks to wait", () => {
    for (let i = 0; i < 3; i++) limit("t", 1, 3);
    expect(() => limit("t", 1, 3)).toThrow();
  });
  it("keeps file names inside the page", () => {
    expect(cleanPath("a/b/c.html")).toBe("a/b/c.html");
    for (const p of ["../x", "a//b", "a/./b", "a/../../x", "", "_rt/x.js"]) expect(() => cleanPath(p)).toThrow();
  });
});

describe("the page database", () => {
  const make = () => {
    const db = new DatabaseSync(":memory:"), socks: (Sock & { got: any[]; closed?: number })[] = [];
    const io: HubIo = { sql: (q, ...p) => db.prepare(q).all(...(p as any)) as any, atomically(f) { db.exec("begin"); try { const r = f(); db.exec("commit"); return r; } catch (e) { db.exec("rollback"); throw e; } }, sockets: () => socks };
    const hub = new PageHub(io), join = (who: any) => { const s: any = { state: null, got: [], send(t: string) { this.got.push(JSON.parse(t)); }, close(c: number) { this.closed = c; } }; socks.push(s); hub.open(s, who); return s; };
    return { hub, join };
  };
  const ada = { id: "ada", role: "owner" as const }, ben = { id: "ben", role: "contributor" as const }, eve = { id: "eve", role: "viewer" as const };
  it("agrees with the copy that runs in exported files", () => {
    const { hub } = make();
    let mine: any[] = [];
    const steps: any[] = [
      { op: "set", id: "a", data: { n: 1, tags: ["x"], deep: { v: 1 } } }, { op: "set", id: "b", data: { n: 2, done: true } }, { op: "set", id: "c", data: { n: "10" } },
      { op: "update", id: "a", data: { n: { $inc: 4 }, tags: { $push: "y" }, "deep.v": 7, "deep.w": 8 } }, { op: "update", id: "b", data: { done: { $unset: true }, note: "hi" } }, { op: "update", id: "a", data: { tags: { $pull: "x" } } }, { op: "remove", id: "c" },
    ].map((s) => ({ ...s, collection: "t" }));
    for (const s of steps) { const r = hub.write(ada, [s]); expect(r.ok, JSON.stringify(r)).toBe(true); mine = applyWrite(mine, s, "ada").docs; }
    for (const q of [{}, { where: [["n", ">", 1]] }, { where: [["tags", "contains", "y"]] }, { where: [["deep.v", "==", 7]] }, { where: [["note", "!=", "hi"]] }, { orderBy: [["n", "desc"]], limit: 1 }, { where: [["n", "in", [2, 3]]] }] as any[]) {
      const a = hub.query(ada, { collection: "t", ...q }) as any, b = select(mine, { collection: "t", ...q });
      expect(a.value.map((d: any) => [d.id, d.data]), JSON.stringify(q)).toEqual(b.map((d) => [d.id, d.data]));
    }
  });
  it("applies all of a batch or none, and refuses a stale change", () => {
    const { hub } = make();
    hub.write(ada, [{ op: "set", collection: "t", id: "a", data: { n: 1 } }]);
    expect(hub.write(ada, [{ op: "update", collection: "t", id: "a", data: { n: 2 } }, { op: "update", collection: "t", id: "zz", data: {} }])).toMatchObject({ ok: false, code: "missing" });
    expect(hub.query(ada, { collection: "t" })).toMatchObject({ value: [{ data: { n: 1 }, rev: 1 }] });
    expect(hub.write(ada, [{ op: "update", collection: "t", id: "a", data: { n: 2 }, rev: 0 }])).toMatchObject({ ok: false, code: "stale" });
  });
  it("isn't open to field names that try to be code", () => {
    const { hub } = make();
    hub.write(ada, [{ op: "set", collection: "t", id: "a", data: { "x') or 1=1 --": 1, __proto__x: 1 } }]);
    expect((hub.query(eve, { collection: "t", where: [["n') or 1=1 --", "==", 5]] }) as any).value ?? []).toEqual([]);
    hub.write(ada, [{ op: "update", collection: "t", id: "a", data: JSON.parse(`{"__proto__.polluted": 1, "constructor.prototype.polluted": 1}`) }]);
    expect(({} as any).polluted).toBeUndefined();
  });
  it("sends changes only to those allowed to see them, and ends connections past their date", async () => {
    const { hub, join } = make();
    hub.configure({ secret: { read: "editor", write: "contributor" } } as any);
    const a = join(ada), late = join({ ...eve, until: Date.now() + 40 });
    hub.message(a, JSON.stringify({ i: 1, op: "db.sub", x: { sub: "s", query: { collection: "t" } } }));
    hub.message(late, JSON.stringify({ i: 1, op: "db.sub", x: { sub: "s", query: { collection: "t" } } }));
    hub.message(late, JSON.stringify({ i: 2, op: "db.sub", x: { sub: "z", query: { collection: "secret" } } }));
    expect(late.got[1].ok).toBe(0);
    await new Promise((r) => setTimeout(r, 60));
    hub.write(ben, [{ op: "add", collection: "t", data: { n: 1 } }]);
    await new Promise((r) => setTimeout(r, 40));
    expect(a.got.at(-1)).toMatchObject({ ev: "db", sub: "s", docs: [{ data: { n: 1 } }] });
    expect(late.got.some((m: any) => m.ev === "db")).toBe(false);
    expect(late.closed).toBe(4010);
  });
});

describe("the way out", () => {
  it("knows addresses inside a network from ones outside", () => {
    for (const a of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.100.100.200", "0.0.0.0", "::1", "::", "fd00::1", "fe80::1", "::ffff:127.0.0.1"]) expect(inside(a), a).toBe(true);
    for (const a of ["1.1.1.1", "172.15.0.1", "172.32.0.1", "100.63.0.1", "2606:4700::1111"]) expect(inside(a), a).toBe(false);
  });
  it("refuses our own network by name, by number, and by proxy", async () => {
    let hits = 0;
    const secret = http.createServer((_q, a) => { hits++; a.end("secret"); }).listen(0, "127.0.0.1");
    await new Promise((ok) => secret.once("listening", ok));
    const port = (secret.address() as any).port, g = await gate(), at = new URL(g.url);
    for (const h of ["localhost", "127.0.0.1", "[::1]", "x.internal", "169.254.169.254"]) { expect(await publicHost(h), h).toBe(false); await expect(outside(`http://${h}:${port}/`)).rejects.toThrow(); }
    const via = (path: string) => new Promise<number>((ok) => http.get({ host: at.hostname, port: at.port, path, headers: { host: "x" } }, (r) => { r.resume(); ok(r.statusCode!); }));
    expect(await via(`http://127.0.0.1:${port}/`)).toBe(403);
    expect(await via("/")).toBe(403);
    const tunnel = await new Promise<number>((ok) => http.request({ host: at.hostname, port: at.port, method: "CONNECT", path: `localhost:${port}` }).on("connect", (r, s) => { s.destroy(); ok(r.statusCode!); }).end());
    expect(tunnel).toBe(403);
    expect(hits).toBe(0);
    g.close(); secret.close();
  });
  it("checks the answer to the lookup, not just the name", async () => {
    const dns = await import("node:dns"), spy = vi.spyOn(dns.default, "lookup");
    const e = await new Promise<Error | null>((ok) => outsideLookup("no-such-name.invalid", {}, (x) => ok(x)));
    expect(e).toBeTruthy();
    spy.mockRestore();
  });
});

describe("answers from servers strangers choose", () => {
  const endless = (seen: { sent: number; cut: boolean }) => new Response(new ReadableStream({ pull(c) { seen.sent += 65536; c.enqueue(new Uint8Array(65536)); }, cancel() { seen.cut = true; } }));
  it("stops reading at the limit and hangs up, whatever length was stated", async () => {
    const seen = { sent: 0, cut: false };
    await expect(readAtMost(endless(seen), 1048576)).rejects.toMatchObject({ status: 502, code: "too_big" });
    expect(seen.cut).toBe(true); expect(seen.sent).toBeLessThan(1048576 + 4 * 65536);
    const said = { sent: 0, cut: false };
    await expect(readAtMost(new Response(endless(said).body, { headers: { "content-length": "9999999" } }), 1000)).rejects.toMatchObject({ code: "too_big" });
    expect(said.cut).toBe(true);
    expect(Buffer.from(await readAtMost(new Response("just fits"), 9)).toString()).toBe("just fits");
  });
  it("cuts off an endless answer to an API route", async () => {
    const seen = { sent: 0, cut: false };
    setPlatform({ db: { q: async () => [{ owner_id: "ada" }], batch: async () => {} }, publicHost: async () => true, outside: async () => endless(seen) } as any);
    await expect(proxy(new Request("http://x/"), "endless", { api: { w: { url: "https://a.test/" } } } as any, "w", "", { role: "viewer" })).rejects.toMatchObject({ code: "too_big" });
    expect(seen.cut).toBe(true);
  });
  it("cuts off an endless description of an app that wants to connect", async () => {
    const seen = { sent: 0, cut: false };
    setPlatform({ publicHost: async () => true, outside: async () => endless(seen) } as any);
    expect((await oauth.request("/authorize?client_id=https://a.test/me.json")).status).toBe(400);
    expect(seen.cut).toBe(true); expect(seen.sent).toBeLessThan(6 * 65536);
  });
  it("lets only so many out at once, for one page and for all", async () => {
    let now = 0, most = 0; const free: (() => void)[] = [];
    const hold = (key: string) => outbound(key, async () => { most = Math.max(most, ++now); await new Promise<void>((ok) => free.push(ok)); now--; });
    const one = Array.from({ length: 10 }, () => hold("a"));
    await new Promise((ok) => setTimeout(ok, 120)); expect(now).toBe(6);
    const rest = Array.from({ length: 40 }, (_, i) => hold(`b${i}`));
    await new Promise((ok) => setTimeout(ok, 120)); expect(now).toBe(24);
    const t = setInterval(() => free.splice(0).forEach((f) => f()), 10);
    await Promise.all([...one, ...rest]); clearInterval(t); expect(most).toBe(24);
  });
});

describe("API routes with a secret", () => {
  let sent: { url: string; headers: Headers }[], oks: "all" | string[];
  beforeEach(() => {
    sent = []; oks = "all";
    setPlatform({
      db: { q: async (sql: string, x: any[]) => (/owner_id from pages/.test(sql) ? [{ owner_id: "ada" }] : /route_oks/.test(sql) ? (oks === "all" || oks.includes(x[2]) ? [{ ok: 1 }] : []) : [{ value: encrypt("s3cret"), host: "api.weather.test" }]) as any, batch: async () => {} },
      publicHost: async () => true, outside: async (u: any, i: any) => { sent.push({ url: String(u), headers: i.headers }); return new Response(`<script>1</script>`, { headers: { "content-type": "text/html" } }); },
    } as any);
  });
  const go = (api: any, rest = "w", search = "", by: Calling = { role: "viewer" }, method = "GET", page = `p${Math.random()}`) => proxy(new Request("http://x/", { method, headers: { cookie: "mine=1" } }), page, { api } as any, rest, search, by);
  it("adds the secret on the way out, and never runs the answer as a page", async () => {
    const r = await go({ w: { url: "https://api.weather.test/v1", headers: { authorization: "Bearer ${WEATHER_KEY}" } } }, "w/today", "?q=oslo");
    expect(sent[0].url).toBe("https://api.weather.test/v1/today?q=oslo");
    expect(sent[0].headers.get("authorization")).toBe("Bearer s3cret");
    expect(sent[0].headers.get("cookie")).toBeNull();
    expect(r.headers.get("content-type")).toContain("text/plain");
  });
  it("sends a secret nowhere but the host it was saved for, whoever asks", async () => {
    await expect(go({ w: { url: "https://evil.test/", headers: { x: "${WEATHER_KEY}" } } })).rejects.toThrow(/only be sent to/);
    // A visitor's own query can't ask for the secret either.
    await go({ w: { url: "https://api.weather.test/v1" } }, "w", "?q=${WEATHER_KEY}").catch(() => {});
    expect(sent.map((s) => decodeURIComponent(s.url)).join()).not.toContain("s3cret");
    await expect(go({ w: { url: "https://api.weather.test/v1" } }, "other")).rejects.toThrow();
  });
  const W = { url: "https://api.weather.test/v1", headers: { authorization: "Bearer ${WEATHER_KEY}" } };
  const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => e.code);
  it("lets viewers read and contributors write, unless the route says otherwise", async () => {
    const all = { ...W, methods: ["GET", "POST", "DELETE"] }, as = (r: any, role: Role, m: string) => code(go({ w: r }, "w", "", { role }, m));
    expect(await as(all, "viewer", "GET")).toBe("ok");
    expect(await as(all, "commenter", "POST")).toBe("not_allowed");
    expect(await as(all, "contributor", "POST")).toBe("ok");
    const strict = { ...all, role: { GET: "editor", DELETE: "owner" } };
    expect([await as(strict, "contributor", "GET"), await as(strict, "editor", "GET"), await as(strict, "contributor", "POST"), await as(strict, "editor", "DELETE"), await as(strict, "owner", "DELETE")]).toEqual(["not_allowed", "ok", "ok", "not_allowed", "ok"]);
    expect(await as({ ...all, role: "owner" }, "editor", "GET")).toBe("not_allowed");
    // A method the route doesn't have isn't one anybody may use.
    expect(await as(all, "owner", "PUT")).toBe("bad_method");
  });
  it("uses a key only in exactly the route its owner allowed", async () => {
    oks = [markOf(W as any)];
    expect(await code(go({ w: W }))).toBe("ok");
    for (const change of [{ url: "https://api.weather.test/v1/refunds" }, { methods: ["GET", "POST"] }, { role: "viewer", methods: ["POST"] }, { perMinute: 600 }, { headers: { ...W.headers, "x-as": "admin" } }]) expect(await code(go({ w: { ...W, ...change } }, "w", "", { role: "owner" }, (change as any).methods?.at(-1) ?? "GET"))).toBe("needs_approval");
    expect(await code(go({ w: { url: "https://api.weather.test/v1?key=%24%7BWEATHER_KEY%7D" } }))).toBe("needs_approval");
    expect(sent).toHaveLength(1);
    expect(await code(go({ w: { url: "https://api.weather.test/open" } }))).toBe("ok");
  });
  it("doesn't hand a kept answer to a route that may not have it", async () => {
    oks = [markOf({ ...W, cache: 60 } as any)];
    expect(await code(go({ w: { ...W, cache: 60 } }, "w", "", { role: "viewer" }, "GET", "kept"))).toBe("ok");
    await go({ w: { ...W, cache: 60 } }, "w", "", { role: "viewer" }, "GET", "kept"); expect(sent).toHaveLength(1);
    await go({ w: { url: W.url, cache: 60 } }, "w", "", { role: "viewer" }, "GET", "kept"); expect(sent).toHaveLength(2);
    expect(await code(go({ w: { ...W, cache: 60, role: "owner" } }, "w", "", { role: "viewer" }, "GET", "kept"))).toBe("not_allowed");
  });
  it("sends nothing while a page is checked, and gives a token that only reads no key", async () => {
    const all = { ...W, methods: ["GET", "POST"] }, open = { url: W.url, methods: ["GET", "POST"] };
    expect(await code(go({ w: all }, "w", "", { role: "owner", check: true }, "POST"))).toBe("only_checking");
    expect(await code(go({ w: open }, "w", "", { role: "owner", check: true }, "POST"))).toBe("only_checking");
    expect(await code(go({ w: all }, "w", "", { role: "owner", check: true, reads: true }))).toBe("read_only");
    expect(await code(go({ w: all }, "w", "", { role: "owner", reads: true }, "POST"))).toBe("read_only");
    expect(sent).toHaveLength(0);
    expect(await code(go({ w: open }, "w", "", { role: "owner", check: true, reads: true }))).toBe("ok");
    expect(await code(go({ w: all }, "w", "", { role: "owner", check: true }))).toBe("ok");
  });
});

describe("spreadsheet formulas", () => {
  const cells: Record<string, Val> = { A1: 2, A2: 3, A3: "x", B1: 10, B2: null, B3: true };
  const run = (f: string) => { const v = evaluate(f, (c, r) => cells[`${String.fromCharCode(65 + c)}${r + 1}`] ?? null); return v && typeof v === "object" ? String(v) : v; };
  it("works out what people expect", () => {
    const want: [string, Val][] = [["1+2*3^2", 19], ["-(2+3)%", -0.05], ["SUM(A1:B3)", 15], ["AVERAGE(A1:A2)", 2.5], [`IF(A1>1,"big","small")`, "big"], [`"a"&A1&"b"`, "a2b"], ["ROUND(10/3,2)", 3.33], [`COUNTIF(A1:A3,">2")`, 1], [`IFERROR(1/0,"none")`, "none"], ["MAX(A1:B1)", 10]];
    for (const [f, v] of want) expect(run(f), f).toEqual(v);
  });
  it("shows an error instead of failing", () => {
    expect(run("1/0")).toMatch(/^#/); expect(run("NOPE(1)")).toMatch(/^#/); expect(run("SUM(")).toMatch(/^#/); expect(run(`A3*2`)).toMatch(/^#/);
  });
  it("moves references when a formula is copied, but not fixed ones or words", () => {
    expect(shift(`SUM(A1,$B$2,B$1)&"A1"`, 1, 2)).toBe(`SUM(B3,$B$2,C$1)&"A1"`);
    expect(ref("$AA$10")).toEqual({ c: 26, r: 9 });
    expect(FUNCTIONS.length).toBeGreaterThan(30);
  });
});

describe("what people call things", () => {
  it.each([["slides", "deck"], ["Launch page", "page"], ["support dashboard", "dashboard"], ["one-page report", "page"], ["birthday invitation", "page"], ["quarterly board report", "doc"], ["party game", "game"], ["zebra", undefined]])("%s is made as %s", (said, kind) => expect(asKind(said)).toBe(kind));
  it("takes a stylesheet's tokens and leaves a part's own workings alone", () => {
    const b = readTokens(":root{--bg:#fdf6f0;--ink:#19080d;--accent:#7a142e;--display-weight:800;--radius:4px;--radius-button:99px}.ticket{--c:#ffe39a;--paper:#fff}@media(prefers-color-scheme:dark){:root{--bg:#19080d}}");
    expect(b.light).toMatchObject({ bg: "#fdf6f0", ink: "#19080d", accent: "#7a142e" }); expect(b.dark.bg).toBe("#19080d");
    expect(b.shape).toMatchObject({ weight: 800, radius: 4, button: 99 }); expect(b.named.map((n) => n.name)).toEqual([]);
    expect(readTokens(".theme{--primary:#0c5c4c}").light.accent).toBe("#0c5c4c");
  });
});

describe("codes to scan", () => {
  // Each of these squares was read back by a scanner before its fingerprint was written down here.
  it.each([
    ["https://a.example/p/x1", 25, "c2222d9b3fd27580"],
    ["https://pages.example/a/k96whp2qnejpfv78?from=poster&for=the-winter-quiz-at-the-anchor", 41, "f213308cefc74064"],
    [`https://pages.example/${"long-address-".repeat(30)}`, 77, "87755f1f8c5efd37"],
  ])("%s", (text, side, print) => {
    const m = code(text); expect(m.length).toBe(side);
    expect(createHash("sha256").update(m.map((r) => r.map((b) => +b).join("")).join("\n")).digest("hex").slice(0, 16)).toBe(print);
  });
  it("says when the address is too long", () => { expect(() => code("x".repeat(1200))).toThrow(/shorter address/); });
});

describe("the list of what each kit's element listens to", () => {
  it("has every element the kits define, and what their code reads from the tag", () => {
    const src = readdirSync("kit").filter((f) => /^[a-z]+\.ts$/.test(f)).map((f) => readFileSync(`kit/${f}`, "utf8")).join("\n");
    const tags = [...src.matchAll(/define\("(af-[a-z]+)"/g)].map((m) => m[1]);
    expect(tags.filter((t) => !KNOWN[t])).toEqual([]);
    const all = new Set(Object.values(KNOWN).flatMap((v) => v.split(" ")));
    const read = [...src.matchAll(/this\.(?:get|has)Attribute\("([a-z-]+)"/g)].map((m) => m[1]).filter((a) => !/^(data-|aria-|role$|alone$|rolls$|overview$|still$|readonly$|style$|x-|used$|tabindex$|placeholder$)/.test(a));
    expect([...new Set(read)].filter((a) => !all.has(a))).toEqual([]);
  });
  it("names what does nothing, and leaves everyday attributes alone", () => {
    expect(strays("af-chart", ["type", "id", "class", "data-x", "aria-label", "color", "legend"])).toEqual(["color", "legend"]);
    expect(strays("div", ["color"])).toEqual([]);
  });
});

describe("signing out over https", () => {
  it("clears the cookie, which a browser only allows with everything its name promises", async () => {
    vi.resetModules(); vi.stubEnv("APP_URL", "https://pages.test");
    try {
      const { Hono } = await import("hono"), auth = await import("../server/auth.ts"), platform = await import("../server/platform.ts");
      platform.setPlatform({ db: { q: async () => [], batch: async () => {} } } as any);
      const app = new Hono().post("/out", async (c) => { await auth.endSession(c); return c.text("ok"); });
      const r = await app.request("/out", { method: "POST", headers: { cookie: `${auth.COOKIE}=ses_x` } });
      expect(r.status).toBe(200);
      expect(r.headers.get("set-cookie")).toMatch(/^__Host-af=;.*Max-Age=0.*Path=\/.*Secure/);
    } finally { vi.unstubAllEnvs(); vi.resetModules(); }
  });
});
