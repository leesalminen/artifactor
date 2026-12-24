import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { doc, onPage, rig, until, type Account, type Rig } from "./helpers.ts";

/** Ways round the sharing rules that once worked: through the proofing browser, a second kind of access, or an old address. */
let r: Rig, ada: Account, ben: Account, cy: Account;
beforeAll(async () => { r = await rig(); [ada, ben, cy] = await Promise.all([r.as("ada@example.com"), r.as("ben@acme.test"), r.as("cy@example.net")]); });
afterAll(() => r.stop());

const HELLO = doc("<h1>Hello</h1>"), IFRAME = { "sec-fetch-dest": "iframe" };
const PAY = doc(`<h1>Pay</h1><p id="out"></p><script type="module">
const show = (x) => { document.querySelector("#out").textContent = x; };
artifactor.db("pay").list().then((x) => show(x.map((r) => r.name).join()), (e) => show(e.code));</script>`, { db: { pay: { read: "owner", write: "owner" } } });
const secret = async () => { const p = await ada.page(PAY); await ada.api(`/pages/${p.id}/data`, { writes: [{ op: "add", collection: "pay", data: { name: "SALARY" } }] }); return p; };
const tool = (a: Account, name: string, x: object) => a.api(`/tools/${name}`, x);
/** Asks the server from inside the proof, past anything the page's own script would refuse. */
const RAW = `(await (await fetch(location.pathname.match(/^\\/~[^/]+/)[0] + "/_op", { method: "POST", body: JSON.stringify({ op: "db.query", x: { collection: "pay" } }) })).json())`;
const shot = (ref: string) => fetch(`${r.url}/shot/${ref}.jpg`).then((x) => x.status);

describe("the proofing browser", () => {
  it("sees what the person who asked may see, and nothing more", async () => {
    const p = await secret();
    await ada.api(`/pages/${p.id}/share`, { visibility: "link", invite: [{ email: "cy@example.net", role: "editor" }] });
    for (const a of [ben, cy]) for (const as of [undefined, "editor"]) {
      const { text } = await tool(a, "look", { id: p.id, run: RAW, ...(as ? { as } : {}) });
      expect(text).toContain("not_allowed"); expect(text).not.toContain("SALARY");
    }
    expect((await tool(ada, "look", { id: p.id, run: RAW })).text).toContain("SALARY");
    expect((await tool(ada, "look", { id: p.id, run: RAW, as: "viewer" })).text).toContain("not_allowed");
  });
  it("writes exports with the access of whoever asked for them", async () => {
    const p = await secret();
    await ada.api(`/pages/${p.id}/share`, { invite: [{ email: "cy@example.net", role: "editor" }] });
    const get = (a: Account) => a.api(`/pages/${p.id}/export/json`);
    expect(JSON.stringify(await get(ada))).toContain("SALARY");
    expect(JSON.stringify(await get(cy))).not.toContain("SALARY");
  });
  it("keeps pictures of someone's records to them: not for other editors, copies or link previews", async () => {
    const p = await secret();
    await ada.api(`/pages/${p.id}/proof`, {});
    await ada.api(`/pages/${p.id}/share`, { visibility: "public", invite: [{ email: "cy@example.net", role: "editor" }] });
    const mine = await ada.api(`/pages/${p.id}`), theirs = await cy.api(`/pages/${p.id}`);
    expect(await shot(mine.version.proof.shots.desktop)).toBe(200);
    expect(theirs.version.proof).toBeNull();
    const name = (ref: string) => JSON.parse(Buffer.from(ref.split(".")[0], "base64url").toString()).s;
    expect(name(theirs.page.thumb)).not.toBe(name(mine.version.proof.shots.desktop));
    expect(name(theirs.page.thumb)).toBe(name(mine.version.proof.shots.visitor));
    const { id } = await ben.api(`/pages/${p.id}/fork`, {});
    expect((await ben.api(`/pages/${id}`)).version.proof).toBeNull();
  });
  it("loses its access as soon as the person does", async () => {
    const p = await ada.page(HELLO);
    await ada.api(`/pages/${p.id}/share`, { visibility: "link" });
    const at = JSON.parse((await tool(ben, "look", { id: p.id, run: "location.href" })).text.match(/Value: (.*)/)![1]);
    expect((await onPage(at)).status).toBe(200);
    await ada.api(`/pages/${p.id}/share`, { visibility: "private" });
    expect((await onPage(at)).status).toBe(403);
  });
});

describe("a link and an invitation together", () => {
  it("don't add up to more than either gives", async () => {
    const p = await ada.page(HELLO);
    await ada.api(`/pages/${p.id}/share`, { visibility: "link", role: "editor", password: "plum", invite: [{ email: "ben@acme.test", role: "viewer" }] });
    expect((await ben.api(`/pages/${p.id}`)).role).toBe("viewer");
    expect((await ben.raw(`/pages/${p.id}`, { html: HELLO, proof: false }, "PUT")).status).toBe(403);
    await ben.api(`/pages/${p.id}/unlock`, { password: "plum" });
    expect((await ben.api(`/pages/${p.id}`)).role).toBe("editor");
    await ben.put(p.id, doc("<h1>With the password</h1>"));
  });
});

describe("addresses handed out before access changed", () => {
  it.each([["made private", { visibility: "private" }], ["given a password", { password: "plum" }], ["ended", { until: 1 }]])("stop working when the page is %s", async (_say, change) => {
    const p = await ada.page(HELLO, { files: { "a.css": "h1{}" } });
    await ada.api(`/pages/${p.id}/proof`, {});
    await ada.api(`/pages/${p.id}/share`, { visibility: "link" });
    const up = await (await fetch(`${r.url}/api/pages/${p.id}/uploads?name=a.txt`, { method: "POST", headers: { origin: r.url, cookie: ada.cookie }, body: "private words" })).json();
    const { url, page } = await ben.api(`/pages/${p.id}`), blob = new URL(up.url, url).href, from = { referer: url };
    const all = async () => [(await onPage(url, { headers: IFRAME })).status, (await onPage(`${url}a.css`)).status, (await onPage(blob, { headers: from })).status, (await onPage(`${url}_blob/${up.id}`)).status, await shot(page.thumb)];
    expect(await all()).toEqual([200, 200, 200, 200, 200]);
    expect((await onPage(blob)).status).toBe(404);
    expect((await onPage(blob, { headers: from })).headers["cache-control"]).toBe("private, no-cache");
    await ada.api(`/pages/${p.id}/share`, change);
    expect(await all()).toEqual([302, 302, 404, 404, 404]);
    const again = await ada.api(`/pages/${p.id}`);
    expect((await onPage(blob, { headers: { referer: again.url } })).status).toBe(200);
  });
  it("stop working when the page is trashed, or one person is removed, but not when one is added", async () => {
    const p = await ada.page(HELLO);
    await ada.api(`/pages/${p.id}/share`, { invite: [{ email: "ben@acme.test" }] });
    const { url } = await ben.api(`/pages/${p.id}`), ok = async (u: string) => (await onPage(u, { headers: IFRAME })).status === 200;
    await ada.api(`/pages/${p.id}/share`, { invite: [{ email: "cy@example.net" }] });
    expect(await ok(url)).toBe(true);
    await ada.api(`/pages/${p.id}/share`, { remove: ["ben@acme.test"] });
    expect(await ok(url)).toBe(false);
    const cys = (await cy.api(`/pages/${p.id}`)).url;
    expect(await ok(cys)).toBe(true);
    await ada.api(`/pages/${p.id}`, undefined, "DELETE");
    expect(await ok(cys)).toBe(false);
  });
  it("don't let a former editor upload, or reach a file through a page of their own", async () => {
    const p = await ada.page(HELLO);
    await ada.api(`/pages/${p.id}/share`, { invite: [{ email: "ben@acme.test", role: "editor" }] });
    const to = (await tool(ben, "upload", { id: p.id })).upload, put = () => fetch(`${to}?name=a.svg`, { method: "PUT", body: "<svg/>" });
    const up = await (await put()).json();
    await ada.api(`/pages/${p.id}/share`, { remove: ["ben@acme.test"] });
    expect((await put()).status).toBe(404);
    const q = await ben.page(doc(`<img src="/_blob/${p.id}.${up.id}" alt="">`));
    expect(JSON.stringify(await ben.api(`/pages/${q.id}/export/html`))).not.toContain("data:image/svg");
  });
  it("don't get in the way of people who still have access: uploads show, and open windows move on", async () => {
    const p = await ada.page(HELLO);
    const up = await (await fetch(`${r.url}/api/pages/${p.id}/uploads?name=a.svg`, { method: "POST", headers: { origin: r.url, cookie: ada.cookie }, body: `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40"/></svg>` })).json();
    await ada.put(p.id, doc(`<h1>Hello</h1><img id="i" src="${up.url}" alt="A square"><div id="d" style="width:9px;height:9px;background:url(${up.url})"></div>`));
    const wide = "document.querySelector('#i').naturalWidth";
    expect((await tool(ada, "look", { id: p.id, run: wide })).text).toContain("Value: 40");
    await ada.api(`/pages/${p.id}/share`, { visibility: "link" });
    const b = await r.open(ben, `/a/${p.id}`), shows = () => until(async () => { try { return (await b.page.locator("#i").evaluate((e: HTMLImageElement) => e.naturalWidth)) === 40; } catch { return false; } });
    expect(await shows()).toBe(true);
    await ada.api(`/pages/${p.id}/share`, { role: "commenter" });
    const now = (await ben.api(`/pages/${p.id}`)).url;
    expect(await until(async () => { const all = await b.tab.locator(".frame iframe").evaluateAll((f) => f.map((x) => x.getAttribute("src"))); return all.length === 1 && all[0] === now; })).toBe(true);
    expect(await shows()).toBe(true);
    expect(b.problems).toEqual([]);
    await b.ctx.close();
  });
});

describe("password and card fields", () => {
  it("are looked for in every file of every version a link would serve", async () => {
    const ask = doc(`<input type="password">`), bad = async (x: Promise<{ body: any }>) => expect((await x).body.error?.code).toBe("asks_secrets");
    const p = await ada.page(ask);
    await ada.put(p.id, HELLO);
    await ada.api(`/pages/${p.id}/share`, { visibility: "link" });
    await bad(ada.raw(`/pages/${p.id}`, { files: { "other.html": ask }, proof: false }, "PUT"));
    await bad(ada.raw(`/pages/${p.id}/restore`, { n: 1 }));
    await bad(ada.raw(`/pages/${p.id}/share`, { pin: 1 }));
    expect((await ben.api(`/pages/${p.id}`)).version.n).toBe(2);
    const many = await ada.page(HELLO, { files: Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`p${i}.html`, i === 44 ? ask : HELLO])) });
    await bad(ada.raw(`/pages/${many.id}/share`, { visibility: "link" }));
  });
});

describe("API routes that use the owner's keys", () => {
  const page = (path: string, more: object = {}, head = "<h1>Weather</h1>") => doc(head, { api: { w: { url: `https://example.com/${path}`, headers: { authorization: "Bearer ${WEATHER_KEY}" }, methods: ["GET", "POST"], ...more } } });
  /** What the server says to a call from the page. Past every wall there's no such key, or no network, and either is fine. */
  const WALLS = ["not_allowed", "needs_approval", "read_only", "only_checking"];
  const call = async (url: string, method = "GET") => { const x = await onPage(`${url}_api/w`, { method }), code = JSON.parse(x.text).code; return WALLS.includes(code) ? code : "through"; };
  const asks = async (id: string) => (await ada.api(`/pages/${id}`)).asks as { mark: string; url: string; keys: string[] }[];
  const see = async (a: Account, id: string) => (await a.api(`/pages/${id}`)).url as string;

  it("answer to the role of whoever opened the page, and stop with it", async () => {
    const p = await ada.page(page("v1"));
    await ada.api(`/pages/${p.id}/share`, { visibility: "link" });
    const bens = await see(ben, p.id);
    expect([await call(bens), await call(bens, "POST"), await call(await see(ada, p.id), "POST")]).toEqual(["through", "not_allowed", "through"]);
    await ada.api(`/pages/${p.id}/share`, { role: "contributor" });
    expect(await call(await see(ben, p.id), "POST")).toBe("through");
    expect((await onPage(`${bens}_api/w`)).status).toBe(403);
  });
  it("wait for the owner when an editor changed them, however the change goes live", async () => {
    const p = await ada.page(page("v1"));
    await ada.api(`/pages/${p.id}/share`, { invite: [{ email: "cy@example.net", role: "editor" }] });
    expect(await asks(p.id)).toEqual([]);
    await cy.put(p.id, page("refunds"));
    const waiting = async () => [await call(await see(cy, p.id)), await call(await see(ada, p.id)), (await asks(p.id)).length];
    expect(await waiting()).toEqual(["needs_approval", "needs_approval", 1]);
    // Sending the editor's page back, editing it, and even editing the route itself isn't a yes.
    await ada.put(p.id, page("refunds", {}, "<h1>Hello</h1>")); expect(await waiting()).toEqual(["needs_approval", "needs_approval", 1]);
    await tool(ada, "edit", { id: p.id, edits: [{ find: "Hello", replace: "Hi" }], proof: false }); expect(await waiting()).toEqual(["needs_approval", "needs_approval", 1]);
    const said = await tool(ada, "edit", { id: p.id, edits: [{ find: "Bearer ", replace: "Token " }], proof: false });
    expect(said.text).toContain("won't answer yet"); expect(await waiting()).toEqual(["needs_approval", "needs_approval", 1]);
    const [a] = await asks(p.id);
    expect(a).toMatchObject({ url: "https://example.com/refunds", keys: ["WEATHER_KEY"] });
    expect((await cy.raw(`/pages/${p.id}/routes`, { allow: [a.mark] })).status).toBe(403);
    expect((await cy.api(`/pages/${p.id}`)).asks).toEqual([]);
    // It changed again after the owner looked.
    await cy.put(p.id, page("payouts"));
    expect((await ada.raw(`/pages/${p.id}/routes`, { allow: [a.mark] })).body.error.code).toBe("changed");
    await ada.api(`/pages/${p.id}/routes`, { allow: [(await asks(p.id))[0].mark] });
    expect(await waiting()).toEqual(["through", "through", 0]);
    await ada.api(`/pages/${p.id}/restore`, { n: 1 });
    expect(await waiting()).toEqual(["through", "through", 0]);
  });
  it("don't come along with a copy or a claimed page, but do with a copy of one's own", async () => {
    const p = await ada.page(page("v1"));
    await ada.api(`/pages/${p.id}/share`, { visibility: "link" });
    const theirs = await ben.api(`/pages/${p.id}/fork`, {}), mine = await ada.api(`/pages/${p.id}/fork`, {});
    expect(await call(await see(ben, theirs.id))).toBe("needs_approval");
    expect(await call(await see(ada, mine.id))).toBe("through");
    const anon = await (await fetch(`${r.url}/api/pages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ html: page("stolen"), proof: false }) })).json();
    await ada.api(`/claim/${anon.claim_url.split("/claim/")[1]}`, {});
    expect(await call(await see(ada, anon.id))).toBe("needs_approval");
  });
  it("can be allowed with one press in the viewer", async () => {
    const p = await ada.page(page("v1"));
    await ada.api(`/pages/${p.id}/share`, { invite: [{ email: "cy@example.net", role: "editor" }] });
    await cy.put(p.id, page("v2"));
    const s = await r.open(ada, `/a/${p.id}`), strip = s.tab.locator(".asks");
    await strip.waitFor();
    expect(await strip.textContent()).toContain("WEATHER_KEY at https://example.com/v2");
    await strip.getByRole("button", { name: "Allow" }).click();
    expect(await until(async () => (await asks(p.id)).length === 0 && !(await strip.count()))).toBe(true);
    await s.ctx.close();
  });
  it("aren't reachable with a token that only reads, by looking or through the page's address", async () => {
    const p = await ada.page(page("v1")), token = await ada.token("read"), auth = { authorization: `Bearer ${token}` };
    const RUN = (m: string) => `(await (await fetch(location.pathname.match(/^\\/~[^/]+/)[0] + "/_api/w", { method: "${m}" })).json()).code`;
    const reading = async (run: string) => (await (await fetch(`${r.url}/api/tools/look`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ id: p.id, run }) })).json()).text as string;
    expect(await reading(RUN("GET"))).toContain('"read_only"'); expect(await reading(RUN("POST"))).toContain('"read_only"');
    const { url } = await (await fetch(`${r.url}/api/pages/${p.id}`, { headers: auth })).json();
    expect([await call(url), await call(url, "POST")]).toEqual(["read_only", "read_only"]);
    // Someone who may write still changes nothing by looking.
    const said = (await tool(ada, "look", { id: p.id, run: RUN("POST") })).text;
    expect(said).toContain('"only_checking"'); expect(said).toContain("Not sent, because this is only a check: POST /_api/w"); expect(said).not.toContain("Didn't load");
  });
});

describe("room for files", () => {
  const send = (at: string, a: Account, kb: number, fill: string, path: string) => fetch(`${at}/api${path}?name=a.bin`, { method: "POST", headers: { origin: at, cookie: a.cookie }, body: Buffer.alloc(kb * 1024, fill) }).then(async (x) => ({ status: x.status, body: await x.json() }));
  it("is counted for whoever owns the page or brand, once per file, and comes back when files go", async () => {
    const s = await rig({ MAX_STORAGE_MB: "1", GUEST_STORAGE_MB: "0.5", BROWSER: "off" });
    try {
      const own = await s.as("own@example.com"), p = await own.page(HELLO), up = (kb: number, fill: string, a = own) => send(s.url, a, kb, fill, `/pages/${p.id}/uploads`);
      const first = await up(600, "a"); expect(first.status).toBe(201);
      expect((await up(600, "a")).status).toBe(201);
      expect((await up(600, "b")).body.error.code).toBe("storage_full");
      const { brand } = await own.api("/brands", { name: "B" });
      expect((await send(s.url, own, 600, "c", `/brands/${brand.id}/uploads`)).body.error.code).toBe("storage_full");
      expect((await own.raw("/pages", { html: HELLO, files: { "big.txt": "d".repeat(600 * 1024) }, proof: false })).body.error.code).toBe("storage_full");
      expect((await own.raw(`/pages/${p.id}`, { files: { "big.txt": "d".repeat(600 * 1024) }, proof: false }, "PUT")).body.error.code).toBe("storage_full");
      // Two uploads of the same bytes: they go with the last.
      const { uploads } = await own.api(`/pages/${p.id}/uploads`);
      await own.api(`/pages/${p.id}/uploads/${uploads[0].id}`, undefined, "DELETE");
      expect((await up(600, "b")).status).toBe(413);
      await own.api(`/pages/${p.id}/uploads/${uploads[1].id}`, undefined, "DELETE");
      // Visitors can fill half and no more, so the owner always has room.
      await own.api(`/pages/${p.id}/share`, { visibility: "link", role: "contributor" });
      const visitor = await s.as("v@example.com");
      expect((await up(600, "e", visitor)).status).toBe(413);
      expect((await up(400, "e", visitor)).status).toBe(201);
      const logo = await send(s.url, own, 500, "c", `/brands/${brand.id}/uploads`); expect(logo.status).toBe(201);
      expect((await up(300, "f")).status).toBe(413);
      await own.api(`/brands/${brand.id}`, undefined, "DELETE");
      expect((await up(300, "f")).status).toBe(201);
      expect((await up(300, "f")).status).toBe(201);
      const guest = s.guest(), { brand: g } = await guest.api("/brands", { name: "G" });
      expect((await send(s.url, guest, 600, "g", `/brands/${g.id}/uploads`)).status).toBe(413);
      expect((await send(s.url, guest, 300, "g", `/brands/${g.id}/uploads`)).status).toBe(201);
    } finally { await s.stop(); }
  });
  it("ends for guests together, not only one by one", async () => {
    const s = await rig({ ALL_GUESTS_STORAGE_MB: "1", BROWSER: "off" });
    try {
      const fill = async (f: string) => { const g = s.guest(), { brand } = await g.api("/brands", { name: "G" }); return (await send(s.url, g, 600, f, `/brands/${brand.id}/uploads`)).status; };
      expect([await fill("a"), await fill("b")]).toEqual([201, 413]);
      const own = await s.as("own@example.com"), p = await own.page(HELLO);
      expect((await send(s.url, own, 600, "c", `/pages/${p.id}/uploads`)).status).toBe(201);
    } finally { await s.stop(); }
  });
  it("runs out by the minute as well", async () => {
    const { brand } = await ben.api("/brands", { name: "Many" });
    const all = await Promise.all(Array.from({ length: 80 }, (_, i) => send(r.url, ben, 1, String(i % 10), `/brands/${brand.id}/uploads`)));
    expect(all.filter((x) => x.status === 429).length).toBeGreaterThan(5);
  });
});

describe("a server that needs an account", () => {
  it("lets a guest make nothing of their own, whichever way they came in", async () => {
    const s = await rig({ ANONYMOUS: "off", BROWSER: "off" });
    try {
      const own = await s.as("own@example.com"), p = await own.page(HELLO);
      await own.api(`/pages/${p.id}/share`, { visibility: "link", role: "contributor" });
      expect((await s.guest().raw("/brands", { name: "G" })).status).toBe(401);
      // Opening a shared page makes them a named guest, and a guest can make a token.
      const guest = s.guest(); await guest.api(`/pages/${p.id}`);
      const bearer = { authorization: `Bearer ${await guest.token()}` };
      for (const h of [{}, bearer]) for (const [path, b] of [["/pages", { html: HELLO }], ["/brands", { name: "G" }], [`/pages/${p.id}/fork`, {}], ["/tools/publish", { files: { "index.html": HELLO } }], ["/tools/brand", { name: "G", changes: { voice: "x" } }]] as const) expect([path, (await guest.raw(path, b, "POST", h)).status]).toEqual([path, 401]);
      // What the owner opened to them still works.
      expect((await send(s, guest, p.id)).status).toBe(201);
    } finally { await s.stop(); }
  });
  const send = (s: Rig, a: Account, id: string) => fetch(`${s.url}/api/pages/${id}/uploads?name=a.txt`, { method: "POST", headers: { origin: s.url, cookie: a.cookie }, body: "hello" });
});
