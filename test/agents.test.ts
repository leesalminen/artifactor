import http from "node:http";
import type { AddressInfo } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { Ajv2020 } from "ajv/dist/2020.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { doc, rig, type Account, type Rig } from "./helpers.ts";

/** What an agent goes through: connecting, making a page, seeing it, fixing it, answering people. */
let r: Rig, ada: Account, ben: Account, mcp: Client;
const text = (x: any) => x.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
const call = (name: string, args: object = {}, c = mcp) => c.callTool({ name, arguments: args as any }) as Promise<any>;
async function connect(token: string) { const c = new Client({ name: "test", version: "1" }); await c.connect(new StreamableHTTPClientTransport(new URL(`${r.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } })); return c; }
beforeAll(async () => { r = await rig(); [ada, ben] = await Promise.all([r.as("ada@example.com"), r.as("ben@example.org")]); mcp = await connect(await ada.token()); });
afterAll(() => r.stop());

describe("connecting", () => {
  it("walks a new agent through OAuth, from a bare 401 to working tools", async () => {
    const no = await fetch(`${r.url}/mcp`, { method: "POST", body: "{}" });
    expect(no.status).toBe(401);
    const meta = await (await fetch(no.headers.get("www-authenticate")!.match(/resource_metadata="([^"]+)"/)![1])).json();
    const as = await (await fetch(`${meta.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json();
    // ChatGPT expects an ID token from any server with an OpenID document, so there must not be one.
    expect((await fetch(`${meta.authorization_servers[0]}/.well-known/openid-configuration`)).status).toBe(404);
    let back = "";
    const app = http.createServer((q, a) => { back = `http://x${q.url}`; a.end("All done"); }).listen(0, "127.0.0.1");
    await new Promise((ok) => app.once("listening", ok));
    const port = (app.address() as AddressInfo).port, redirect = "http://127.0.0.1:9/callback", reg = (uri: string) => fetch(as.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Test agent", redirect_uris: [uri] }) });
    expect((await reg("http://evil.test/cb")).status).toBe(400);
    const client = await (await reg(redirect)).json();
    const verifier = randomBytes(32).toString("base64url"), challenge = createHash("sha256").update(verifier).digest("base64url");
    const q = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: `http://127.0.0.1:${port}/callback`, code_challenge: challenge, code_challenge_method: "S256", state: "s1", resource: meta.resource, scope: "read write" });
    const invalidScope = new URLSearchParams(q); invalidScope.set("scope", "read admin");
    const refused = await fetch(`${r.url}/authorize?${invalidScope}`, { redirect: "manual" });
    expect(new URL(refused.headers.get("location")!).searchParams.get("error")).toBe("invalid_scope");
    const seat = await r.open(ada, `/authorize?${q}`);
    await seat.tab.getByRole("heading", { name: "Connect Test agent?" }).waitFor();
    expect(await seat.tab.getByText("ada@example.com").count()).toBe(1);
    await seat.tab.getByRole("button", { name: "Connect" }).click();
    await seat.tab.getByText("All done").waitFor();
    const got = new URL(back).searchParams;
    expect(got.get("state")).toBe("s1");
    const swap = (over: object = {}) => fetch(as.token_endpoint, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code: got.get("code")!, client_id: client.client_id, redirect_uri: `http://127.0.0.1:${port}/callback`, code_verifier: verifier, resource: meta.resource, ...over }) });
    const t = await (await swap()).json();
    expect(t.scope).toBe("read write");
    expect((await swap()).status).toBe(400); // a code works once
    const c = await connect(t.access_token);
    expect((await c.listTools()).tools.map((x) => x.name)).toContain("publish");
    // Its token is for agents only, and a refresh token works once.
    expect((await fetch(`${r.url}/api/pages`, { headers: { authorization: `Bearer ${t.access_token}` } })).status).toBe(401);
    const renew = () => fetch(as.token_endpoint, { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: client.client_id }) });
    expect((await renew()).status).toBe(200);
    expect((await renew()).status).toBe(400);
    app.close();
    await seat.ctx.close();
  });
  it("exposes tool inputs usable by clients that import them as JSON Schema 2020-12", async () => {
    const ajv = new Ajv2020({ allowUnionTypes: true });
    const { tools } = await mcp.listTools();
    expect(tools.map((t) => t.name)).toContain("data");
    for (const { name, inputSchema } of tools) {
      // Model clients can embed the parameters in a new schema under the MCP default dialect.
      const { $schema, ...parameters } = inputSchema;
      expect(() => ajv.compile(parameters), name).not.toThrow();
    }
  });
  it("gives a read-only connection only the tools that read", async () => {
    const c = await connect(await ada.token("read"));
    expect((await c.listTools()).tools.map((t) => t.name).sort()).toEqual(["export", "list", "look", "read", "start"]);
  });
});

describe("making a page", () => {
  it("returns pictures and measured problems, then a clean proof once they're fixed", async () => {
    const start = text(await call("start", { kind: "page", about: "Opening hours for a bakery" }));
    expect(start.length).toBeGreaterThan(3000);
    const bad = await call("publish", { files: { "index.html": doc(`<h1 style="color:#eee;background:#fff">Open early</h1><p style="width:1700px;background:#ddd">Every day from six in the morning</p><script>nope()</script>`) } });
    expect(bad.content.filter((c: any) => c.type === "image")).toHaveLength(1);
    expect(text(bad)).toMatch(/nope is not defined/);
    expect(text(bad)).toMatch(/contrast|hard to read|unreadable/i);
    const id = bad._meta?.id ?? bad.structuredContent?.id ?? text(bad).match(/\/a\/([\w-]+)/)![1];
    const good = await call("edit", { id, edits: [{ find: "color:#eee;background:#fff", replace: "color:#222;background:#fff" }, { find: "width:1700px;", replace: "" }, { find: "<script>nope()</script>", replace: "" }] });
    expect(text(good)).not.toMatch(/nope|past the/);
    expect(text(await call("edit", { id, edits: [{ find: "not there", replace: "x" }] }))).toMatch(/isn't in the live version/);
  });
  it("filters page data with triples and rejects invalid filters", async () => {
    const { id } = await ada.page(doc("<h1>Fruit</h1>", { db: { fruit: {} } }));
    const data = (args: object) => call("data", { id, collection: "fruit", ...args });
    const write = ["lime", "pear"].map((name) => ({ op: "add", data: { name } }));
    expect(text(await data({ write }))).toContain("2 changes");
    const result = text(await data({ where: [["name", "in", ["lime"]]] }));
    expect(result).toContain("lime");
    expect(result).not.toContain("pear");
    for (const filter of [["name", "=="], ["name", "bad", "lime"], [1, "==", "lime"]]) {
      expect((await data({ where: [filter] })).isError).toBe(true);
    }
  });
  it("names an argument it doesn't know instead of ignoring it", async () => {
    const e = await call("list", { search: "x" }).catch((x) => ({ content: [{ type: "text", text: String(x) }] }));
    expect(text(e)).toMatch(/search/);
  });
  it("tries the page like a person would, and measures it", async () => {
    const p = await ada.page(doc(`<h1>Counter</h1><button onclick="n.textContent=+n.textContent+1">Add</button><output id="n">0</output><input id="who">`, { db: { x: {} } }));
    const l = await call("look", { id: p.id, width: 500, height: 400, steps: [{ click: "button" }, { click: "text=Add" }, { click: "Add" }, { type: { into: "#who", text: "Mo" } }], run: "[n.textContent, who.value, innerWidth]" });
    expect(text(l)).toContain(`["3","Mo",500]`);
    expect(l.content.some((c: any) => c.type === "image")).toBe(true);
  });
  it("merges its edit with someone else's, and says so", async () => {
    const page = (a: string, b: string) => doc(`<h1>${a}</h1>\n<p>One</p>\n<p>Two</p>\n<p>Three</p>\n<p>${b}</p>`), p = await ada.page(page("Top", "Bottom"));
    await ada.put(p.id, page("Top, by hand", "Bottom"));
    const m = await call("publish", { id: p.id, base: 1, proof: false, files: { "index.html": page("Top", "Bottom, by agent") } });
    expect(text(m)).toMatch(/merge/i);
    expect((await ada.raw(`/pages/${p.id}/source`)).body).toBe(page("Top, by hand", "Bottom, by agent"));
    const clash = await call("publish", { id: p.id, base: 1, proof: false, files: { "index.html": page("Top, by agent", "Bottom") } });
    expect(clash.isError).toBe(true);
  });
  it("reads comments with the element they point at, answers and resolves", async () => {
    const p = await ada.page(doc(`<h1>Menu</h1><p id="soup">Soup, 6</p>`));
    await ada.api(`/pages/${p.id}/share`, { visibility: "link", role: "commenter" });
    await ben.api(`/pages/${p.id}/threads`, { body: "Is it vegan?", anchor: { path: "#soup", text: "Soup, 6", x: 0.5, y: 0.5 } });
    const f = text(await call("feedback", { id: p.id }));
    expect(f).toContain("Is it vegan?");
    expect(f).toContain("Soup, 6");
    const thread = f.match(/^\[(\w+)\]/m)![1];
    await call("feedback", { id: p.id, thread, reply: "Yes, and it says so now.", resolve: true });
    const { threads } = await ben.api(`/pages/${p.id}/threads`);
    expect(threads[0].comments[1]).toMatchObject({ body: "Yes, and it says so now.", via: "agent" });
    expect(threads[0].resolved).toBeTruthy();
  });
  it("makes a brand from tokens and applies it to a page, in light and dark", async () => {
    const b = text(await call("brand", { name: "Kelp", tokens: ":root{--background:#f4f1ea;--foreground:#13231d;--primary:#0c5c4c;--radius:3px}", make_default: true }));
    expect(b).toMatch(/--accent/);
    const p = await call("publish", { files: { "index.html": doc(`<h1>Kelp</h1><a href="#x" style="background:var(--accent);color:var(--on-accent)">Go</a>`) }, proof: false });
    const id = text(p).match(/\/a\/([\w-]+)/)![1], read = "[getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),getComputedStyle(document.documentElement).getPropertyValue('--radius').trim()]";
    const [light, dark] = await Promise.all([call("look", { id, run: read }), call("look", { id, run: read, theme: "dark" })]);
    expect(text(light)).toContain(`["#0c5c4c","3px"]`);
    expect(text(dark)).not.toContain("#0c5c4c");
  });
  it("sends a file by address, not through the conversation", async () => {
    const p = await ada.page(doc("<h1>Pictures</h1>")), u = text(await call("upload", { id: p.id })), to = u.match(/"(http[^"]+)"/)![1].replace("FILENAME", "dot.svg");
    const up = await (await fetch(to, { method: "PUT", body: `<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>` })).json();
    expect(up.url).toMatch(/^\/_blob\//);
    expect((await fetch(to.replace(/up\/./, "up/x"), { method: "PUT", body: "x" })).status).toBe(403);
  });
  it("goes back to an old version without losing the new one", async () => {
    const p = await ada.page(doc("<h1>First</h1>"));
    await ada.put(p.id, doc("<h1>Second</h1>"));
    await call("history", { id: p.id, restore: 1 });
    expect((await ada.raw(`/pages/${p.id}/source`)).body).toContain("First");
    expect(text(await call("history", { id: p.id }))).toMatch(/3 \(live\)/);
  });
});
