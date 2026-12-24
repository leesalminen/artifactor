import { createHash } from "node:crypto";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { createToken, ip, visitor } from "./auth.ts";
import { outbound, readAtMost } from "./bounded.ts";
import { APP_ORIGIN, APP_URL, PRODUCT } from "./config.ts";
import { J, one, platform, q } from "./platform.ts";
import { escapeHtml, limit, newId, Oops, secretToken, sha256, sign, unsign } from "./util.ts";

/**
 * Sign-in for agents: OAuth 2.1 with PKCE. A client says who it is either with a URL that describes it
 * or by registering. The person approves on one plain page, and can do so without making an account.
 */
export const oauth = new Hono();
const RESOURCE = `${APP_URL}/mcp`;
const SCOPES = ["read", "write"];
oauth.use("/.well-known/*", cors());
oauth.use("/oauth/*", cors());

for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) oauth.get(p, (c) => c.json({ resource: RESOURCE, authorization_servers: [APP_URL], scopes_supported: SCOPES, bearer_methods_supported: ["header"], resource_name: PRODUCT }));
const server = { issuer: APP_URL, authorization_endpoint: `${APP_URL}/authorize`, token_endpoint: `${APP_URL}/oauth/token`, registration_endpoint: `${APP_URL}/oauth/register`, revocation_endpoint: `${APP_URL}/oauth/revoke`, response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], scopes_supported: SCOPES, client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true };
oauth.get("/.well-known/oauth-authorization-server", (c) => c.json(server));
// No OpenID here: a client that finds its discovery document (ChatGPT, for one) expects an ID token and gives up without it.
// Anything else under this path is a plain 404, not the app's own page.
oauth.all("/.well-known/*", (c) => c.json({ error: "not_found" }, 404));

const goodRedirect = (u: string) => { try { const x = new URL(u); return !x.hash && (x.protocol === "https:" || (x.protocol === "http:" && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(x.hostname)) || (!/^(https?|javascript|data|file|blob|vbscript):$/.test(x.protocol) && /^[a-z][a-z0-9.+-]*:$/.test(x.protocol))); } catch { return false; } };
oauth.post("/oauth/register", async (c) => {
  limit(`register:${ip(c)}`, 10, 20);
  const b = (await c.req.json().catch(() => ({}))) as { client_name?: string; redirect_uris?: string[] };
  const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.filter((u) => typeof u === "string") : [];
  if (!uris.length || uris.length > 10 || !uris.every(goodRedirect)) return c.json({ error: "invalid_redirect_uri" }, 400);
  const id = newId(20), name = String(b.client_name ?? "An app").slice(0, 80);
  await q("insert into oauth_clients (id, name, redirects, made) values (?,?,?,?)", [id, name, J(uris), Date.now()]);
  return c.json({ client_id: id, client_name: name, redirect_uris: uris, token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }, 201);
});

interface Client { id: string; name: string; redirects: string[]; host?: string }
async function clientOf(id: string): Promise<Client | null> {
  if (/^https:\/\//.test(id)) { // The id is the address of a document that describes the client.
    const url = new URL(id);
    if (url.pathname === "/" || !(await platform().publicHost(url.hostname))) return null;
    try {
      const { r, t } = await outbound("oauth", async () => {
        const r = await platform().outside(url, { redirect: "error", headers: { accept: "application/json" }, signal: AbortSignal.timeout(5000) });
        return { r, t: new TextDecoder().decode(await readAtMost(r, 10_000)) };
      });
      if (!r.ok) { console.warn("OAuth client metadata fetch failed", r.status, url.hostname); return null; }
      const d = JSON.parse(t);
      if (d.client_id !== id || !Array.isArray(d.redirect_uris)) console.warn("OAuth client metadata invalid", url.hostname, { idMatches: d.client_id === id, hasRedirects: Array.isArray(d.redirect_uris) });
      return d.client_id === id && Array.isArray(d.redirect_uris) ? { id, name: String(d.client_name ?? url.hostname).slice(0, 80), redirects: d.redirect_uris.filter(goodRedirect), host: url.hostname } : null;
    } catch (e) { console.warn("OAuth client metadata fetch failed", url.hostname, String(e)); return null; }
  }
  const r = await one("select * from oauth_clients where id = ?", [id]);
  return r ? { id: r.id, name: r.name, redirects: JSON.parse(r.redirects) } : null;
}
/** Local apps listen on whatever port is free, so the port isn't compared for loopback addresses. */
const allowed = (c: Client, uri: string) => c.redirects.some((r) => { if (r === uri) return true; const a = new URL(r), b = new URL(uri); return /^(localhost|127\.0\.0\.1|\[::1\])$/.test(a.hostname) && a.hostname === b.hostname && a.protocol === b.protocol && a.pathname === b.pathname && a.search === b.search; });

interface Ask { client_id: string; redirect_uri: string; code_challenge: string; state?: string; scope: string; resource?: string; exp: number; name: string }
oauth.get("/authorize", async (c) => {
  const p = c.req.query();
  if (/^https:/.test(p.client_id ?? "")) limit(`client:${ip(c)}`, 20, 30);
  const client = p.client_id ? await clientOf(p.client_id) : null;
  if (!client) return c.html(page("This app can't connect", "<p>It didn't say who it is in a way this server could check. Update the app and try again.</p>"), 400);
  if (!p.redirect_uri || !goodRedirect(p.redirect_uri) || !allowed(client, p.redirect_uri)) return c.html(page("This app can't connect", "<p>It asked to be answered at an address it hadn't registered.</p>"), 400);
  const back = (error: string) => c.redirect(answer(p.redirect_uri, { error, state: p.state }));
  if (p.response_type !== "code") return back("unsupported_response_type");
  if (!p.code_challenge || p.code_challenge_method !== "S256") return back("invalid_request");
  if (p.resource && p.resource.replace(/\/$/, "") !== RESOURCE && p.resource.replace(/\/$/, "") !== APP_URL) return back("invalid_target");
  const requested = (p.scope ?? "write").trim().split(/\s+/);
  if (requested.some((s) => !SCOPES.includes(s))) return back("invalid_scope");
  const scope = [...new Set(requested)].join(" ");
  const u = await visitor(c);
  const ask = sign({ client_id: client.id, redirect_uri: p.redirect_uri, code_challenge: p.code_challenge, state: p.state, scope, resource: RESOURCE, name: client.name, user: u.id, exp: Date.now() + 600_000 });
  const to = new URL(p.redirect_uri), where = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(to.hostname) ? "this computer" : to.host || to.protocol;
  return c.html(page(`Connect ${client.name}?`, `
<p>It will be able to ${scope === "read" ? "read your pages, their comments and data" : "publish and change your pages, read their comments and data, and use your brands"}. You can disconnect it any time in Settings.</p>
<dl><dt>Works as</dt><dd>${u.email ? escapeHtml(u.email) : `${escapeHtml(u.name)}, a guest on this browser`}</dd><dt>Answers to</dt><dd>${escapeHtml(where)}${client.host ? `, described by ${escapeHtml(client.host)}` : ""}</dd></dl>
<form method="post"><input type="hidden" name="ask" value="${escapeHtml(ask)}"><button name="go" value="yes">Connect</button><button name="go" value="no" class="quiet">Cancel</button></form>
${u.email ? "" : `<p class="small">Have an account? <a href="/signin?next=${encodeURIComponent(c.req.path + "?" + new URL(c.req.url).searchParams)}">Sign in first</a>. Otherwise go ahead: you can add an email later and keep everything.</p>`}`));
});
oauth.post("/authorize", async (c) => {
  if (c.req.header("origin") !== APP_ORIGIN) throw new Oops(403, "bad_origin", "Start again from the app.");
  const f = await c.req.parseBody(), a = unsign<Ask & { user: string }>(String(f.ask)), u = await visitor(c);
  if (!a || a.user !== u.id) return c.html(page("That took too long", "<p>Go back to the app and connect again.</p>"), 400);
  if (f.go !== "yes") return c.redirect(answer(a.redirect_uri, { error: "access_denied", state: a.state }));
  const code = secretToken("code");
  await q("insert into oauth_codes (hash, client_id, client_name, user_id, redirect, challenge, resource, scope, ends) values (?,?,?,?,?,?,?,?,?)", [sha256(code), a.client_id, a.name, u.id, a.redirect_uri, a.code_challenge, a.resource ?? null, a.scope, Date.now() + 120_000]);
  return c.redirect(answer(a.redirect_uri, { code, state: a.state }));
});
const answer = (uri: string, p: Record<string, string | undefined>) => { const u = new URL(uri); for (const [k, v] of Object.entries({ ...p, iss: APP_URL })) if (v) u.searchParams.set(k, v); return u.href; };

oauth.post("/oauth/token", async (c) => {
  limit(`token:${ip(c)}`, 60, 60);
  const f = (await c.req.parseBody()) as Record<string, string>;
  const bad = (error: string, d?: string) => c.json({ error, error_description: d }, 400, { "cache-control": "no-store" });
  const issue = async (userId: string, clientId: string, name: string, scope: string, resource: string | null) => {
    const opts = { clientId, resource: resource ?? RESOURCE }, t = await createToken(userId, name, "oauth", scope, { ...opts, days: 7 }), r = await createToken(userId, name, "refresh", scope, { ...opts, days: 180 });
    return c.json({ access_token: t.raw, token_type: "Bearer", expires_in: 7 * 86400, refresh_token: r.raw, scope }, 200, { "cache-control": "no-store" });
  };
  if (f.grant_type === "authorization_code") {
    const r = await one("delete from oauth_codes where hash = ? returning *", [sha256(f.code ?? "")]);
    if (!r || r.ends < Date.now()) return bad("invalid_grant", "That code has expired or was used.");
    if (f.client_id !== r.client_id || f.redirect_uri !== r.redirect || createHash("sha256").update(f.code_verifier ?? "").digest("base64url") !== r.challenge) return bad("invalid_grant");
    if (f.resource && f.resource.replace(/\/$/, "") !== RESOURCE && f.resource.replace(/\/$/, "") !== APP_URL) return bad("invalid_target");
    return issue(r.user_id, r.client_id, r.client_name, r.scope, r.resource);
  }
  if (f.grant_type === "refresh_token") {
    // Each refresh token works once; the next one comes with the answer.
    const r = await one("delete from tokens where hash = ? and kind = 'refresh' and ends > ? returning *", [sha256(f.refresh_token ?? ""), Date.now()]);
    if (!r || r.client_id !== f.client_id) return bad("invalid_grant");
    await q("delete from tokens where user_id = ? and client_id = ? and kind = 'oauth' and ends < ?", [r.user_id, r.client_id, Date.now()]);
    return issue(r.user_id, r.client_id, r.name, r.scope, r.resource);
  }
  return bad("unsupported_grant_type");
});
oauth.post("/oauth/revoke", async (c) => { const f = (await c.req.parseBody()) as Record<string, string>; await q("delete from tokens where hash = ? and kind in ('oauth','refresh')", [sha256(f.token ?? "")]); return c.body(null, 200); });

const page = (title: string, inner: string) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>
@font-face{font-family:"Mona Sans Variable";src:url(/fonts/mona.woff2);font-weight:200 900;font-stretch:75% 125%}
:root{--bg:#f7c5b5;--card:#fff;--ink:#2a0e12;--soft:#6d5253;--line:#eadfdc;--go:#c93a25}@media(prefers-color-scheme:dark){:root{--bg:#2a1116;--card:#1a0b0e;--ink:#fbe9e3;--soft:#c9a9a5;--line:#442329;--go:#ff7a5c}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--ink);font:17px/1.5 "Mona Sans Variable",system-ui,sans-serif}main{box-sizing:border-box;width:min(460px,calc(100vw - 32px));margin:32px 0;padding:88px 36px 36px;background:var(--card);border-radius:230px 230px 6px 6px}
h1{font-size:30px;line-height:1.1;font-weight:750;font-stretch:112%;letter-spacing:-.02em;margin:32px 0 12px;text-align:center;text-wrap:balance}dl{display:grid;grid-template-columns:auto 1fr;gap:8px 16px;margin:20px 0;padding:16px 0;border-block:1px solid var(--line);font-size:15px}dt{color:var(--soft)}dd{margin:0;overflow-wrap:anywhere}
button{font:650 17px/1 inherit;font-family:inherit;min-height:48px;width:100%;border:0;border-radius:6px;background:var(--go);color:#fff;cursor:pointer}@media(prefers-color-scheme:dark){button{color:#1a0b0e}}button.quiet{background:none;color:var(--ink);margin-top:6px}button:focus-visible,a:focus-visible{outline:3px solid var(--ink);outline-offset:2px}a{color:inherit}.small{font-size:14px;color:var(--soft)}
</style><main><h1>${escapeHtml(title)}</h1>${inner}</main></html>`;
