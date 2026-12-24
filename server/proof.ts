import type { BrowserContext, Locator, Page as Tab } from "playwright-core";
import type { Audit, Finding } from "../runtime/audit.ts";
import type { Page, Role } from "./access.ts";
import { hold, putBlob, type Held } from "./blobs.ts";
import { brandById, lookOf, offBrand } from "./brands.ts";
import { CONTENT_HOST } from "./config.ts";
import { J, one, platform, q } from "./platform.ts";
import { getVersion, readText, type Version } from "./pages.ts";
import { lay, onPaper, press, prints, sheetsOf } from "./paper.ts";
import { readPage } from "./page.ts";
import { CDN_HOSTS, HELD, proofUrl, serveContent, type Actor } from "./serve.ts";
import { escapeHtml, Oops, pause, serial } from "./util.ts";

/**
 * The proof: every publish is opened in a real browser, photographed and measured, and the result goes
 * back to whoever published. An agent sees what it made before anyone else does.
 */
export interface Issue { rule: string; level: Finding["level"]; say: string; where?: string[]; count?: number; in: string[] }
export interface Proof { at: number; ms: number; issues: Issue[]; notes: string[]; shots: Record<string, string>; outline: string[]; words: number; height: number; brand?: string; sheets?: number; /** Who ran it, and whether it read the page's records, which others may not be allowed to see. */ by?: string; private?: boolean }

const VIEWS = {
  desktop: { width: 1280, height: 800, dark: false, phone: false },
  dark: { width: 1280, height: 800, dark: true, phone: false },
  phone: { width: 390, height: 844, dark: false, phone: true },
};
type View = { width: number; height: number; dark: boolean; phone: boolean; light?: boolean; as?: string; keep?: boolean; file?: string; data?: Record<string, unknown[]> };

const MAX_TABS = Number(process.env.PROOFS_AT_ONCE ?? 3);
const tabs = new Set<{ at: number }>();
let queued = 0;
/**
 * A browser tab is the most expensive thing here, so only a few open at once. Whoever is waiting looks for a free
 * place by itself: Cloudflare ends a request that does nothing but wait for another one to finish. A request can
 * also vanish halfway, so its place is given away after a while.
 */
async function turn<T>(fn: () => Promise<T>): Promise<T> {
  const full = () => { for (const t of tabs) if (Date.now() - t.at > 150_000) tabs.delete(t); return tabs.size >= MAX_TABS; };
  if (full()) {
    if (queued > 30) throw new Oops(503, "busy", "The proofing browser is busy. Try again in a minute.");
    queued++;
    try { for (const t0 = Date.now(); full(); await pause(50)) if (Date.now() - t0 > 90_000) throw new Oops(503, "busy", "The proofing browser is busy. Try again in a minute."); } finally { queued--; }
  }
  const mine = { at: Date.now() };
  tabs.add(mine);
  try { return await fn(); } finally { tabs.delete(mine); }
}

/** Lends a loaded page to an export. */
export function withPage<T>(p: Page, n: number, who: Actor, o: { width: number; height: number; scale: number; file?: string }, fn: (tab: Tab, ctxOf: (o: any) => Promise<BrowserContext>) => Promise<T>): Promise<T> {
  return turn(async () => {
    const br = await platform().browser();
    if (!br) throw new Oops(503, "no_browser", "This server has no browser, so it can only export HTML, source, Markdown and data.");
    try {
      const { ctx, tab } = await open(p, who, await getVersion(p.id, n), { width: o.width, height: o.height, dark: false, phone: false, file: o.file }, p.brand_id, (x) => br.browser.newContext({ ...x, deviceScaleFactor: o.scale }), br.local);
      try { await walk(tab); return await fn(tab, br.browser.newContext.bind(br.browser) as any); } finally { await ctx.close().catch(() => {}); }
    } finally { await br.done(); }
  });
}

/** Pages written for a service that has a model may call it: `claude.complete`, `claude.use("sample")` or the old `artifactor.ai`. */
const ASKS = `[...document.scripts].some((s)=>/\\bclaude\\s*\\??\\.\\s*complete\\b|\\bclaude\\s*\\??\\.\\s*use\\(\\s*["']sample|\\bartifactor\\s*\\.\\s*ai\\b/.test(s.textContent))`;

const opOf = (body: string | null) => { try { return JSON.parse(body ?? "").op; } catch { return null; } };
interface Seen { errors: string[]; blocked: Set<string>; failed: Set<string>; /** It asked for the page's records, or who is behind them. */ data: boolean; /** API calls that aren't made while checking. */ held: Set<string> }
async function open(p: Page, who: Actor, v: Version, view: View, brand: string | null, ctxOf: (o: any) => Promise<BrowserContext>, local: boolean) {
  const ctx = await ctxOf({ viewport: { width: view.width, height: view.height }, colorScheme: view.dark ? "dark" : "light", isMobile: view.phone, hasTouch: view.phone, deviceScaleFactor: view.phone ? 2 : 1, acceptDownloads: false, serviceWorkers: "block" });
  const seen: Seen = { errors: [], blocked: new Set(), failed: new Set(), data: false, held: new Set() };
  if (local) {
    // Pages are served straight from this process, and nothing they load can reach our own network.
    await ctx.route("**/*", async (r) => {
      const req = r.request(), url = new URL(req.url());
      if (!/^https?:$/.test(url.protocol)) return r.continue();
      if (url.host.endsWith(`.${CONTENT_HOST}`)) {
        const body = req.postDataBuffer();
        const res = await serveContent(new Request(url, { method: req.method(), headers: req.headers(), body: body ? new Uint8Array(body) : undefined }), url.host);
        return r.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) }).catch(() => {});
      }
      return (await platform().publicHost(url.hostname)) ? r.continue().catch(() => {}) : r.abort().catch(() => {});
    });
    await ctx.routeWebSocket(/.*/, async (ws) => { if (await platform().publicHost(new URL(ws.url()).hostname)) ws.connectToServer(); else ws.close(); });
  }
  if (view.dark || view.light) await ctx.addInitScript(`window.__afTheme=${J(view.dark ? "dark" : "light")}`);
  if (view.data) await ctx.addInitScript(`window.__afSeed=${J(view.data)}`);
  if (view.as || view.keep) await ctx.addInitScript(`${view.as ? `window.__afAs=${J(view.as)};` : ""}${view.keep ? "window.__afKeep=1;" : ""}`);
  const tab = await ctx.newPage();
  tab.setDefaultTimeout(6000);
  tab.on("request", (r) => { if (r.method() === "POST" && /\/_op$/.test(r.url()) && opOf(r.postData()) !== "me") seen.data = true; });
  tab.on("pageerror", (e) => seen.errors.push(`${e.name}: ${e.message}`.slice(0, 300)));
  tab.on("dialog", (d) => d.dismiss().catch(() => {}));
  tab.on("console", (m) => {
    if (m.type() !== "error") return;
    const t = m.text();
    const csp = /Content Security Policy|violates the following/i.test(t) && t.match(/'?(https?|wss?):\/\/([^/'"\s]+)/);
    if (csp) seen.blocked.add(csp[2]);
    else if (!/^Failed to load resource|favicon/i.test(t)) seen.errors.push(t.slice(0, 300));
  });
  tab.on("requestfailed", (r) => { const why = r.failure()?.errorText ?? ""; if (/csp|BLOCKED_BY_CLIENT/i.test(why)) { if (/csp/i.test(why)) seen.blocked.add(new URL(r.url()).host); } else if (!/ABORTED/.test(why)) seen.failed.add(r.url().slice(0, 200)); });
  tab.on("response", (r) => { if (r.headers()[HELD]) seen.held.add(`${r.request().method()} ${short(r.url())}`); else if (r.status() >= 400 && !/favicon/.test(r.url())) seen.failed.add(`${short(r.url())} (${r.status()})`); });
  const first = await tab.goto(proofUrl(p, v.n, view.as ? { ...who, as: view.as as Role } : who, brand) + (view.file ?? "").split("/").map(encodeURIComponent).join("/"), { waitUntil: "load", timeout: 25000 }).catch((e) => { if (!/Timeout/.test(String(e))) throw e; seen.errors.push("The page didn't finish loading within 25 seconds."); return null; });
  // Better no picture than one of a closed door.
  if (first?.status() === 403) { await ctx.close().catch(() => {}); throw new Oops(403, "not_allowed", "Access to this page changed while it was being opened."); }
  await settle(tab);
  return { ctx, tab, seen };
}
async function settle(tab: Tab) {
  await Promise.race([tab.evaluate("document.fonts.ready.then(()=>1)").catch(() => {}), tab.waitForTimeout(3000)]);
  await tab.waitForLoadState("networkidle", { timeout: 2500 }).catch(() => {});
  await tab.waitForTimeout(700);
  await calm(tab);
}
/** Waits for what's still sliding or fading in to arrive, so nothing is judged half way. What never ends isn't waited for. */
const calm = (tab: Tab) => tab.evaluate(`Promise.race([Promise.allSettled(document.getAnimations().filter((a) => a.playState === "running" && a.effect && a.effect.getComputedTiming().endTime < 5000).map((a) => a.finished)), new Promise((r) => setTimeout(r, 1800))]).then(() => 1)`).catch(() => {});
const short = (u: string) => u.replace(/\/~[^/]+\//, "/").replace(/^https?:\/\/[^/]*\.?view[^/]*/, "").slice(0, 160);
const script = async () => Buffer.from((await platform().asset("assets/audit.js"))!.body).toString("utf8");
const shoot = (tab: Tab, o: { full?: boolean; height?: number; width?: number } = {}) => tab.screenshot({ type: "jpeg", quality: 82, ...(o.full ? { fullPage: true, clip: undefined } : {}), animations: "allow", timeout: 15000 });

/** What an API was not asked, and why. */
export const notSent = (calls: string[]) => `Not sent, because this is only a check: ${calls.slice(0, 5).join(", ")}. The page got an error instead of an answer.`;

export async function proof(asked: Page, n: number, who: Actor): Promise<Proof | null> {
  return serial(`proof:${asked.id}`, () => turn(async () => {
    const p = (await one<Page>("select * from pages where id = ?", [asked.id])) ?? asked;
    const v = await getVersion(p.id, n);
    const br = await platform().browser();
    if (!br) return null;
    const held = new Set<string>();
    let data = false, deck = false, wide: Buffer | null = null, sheets: number | undefined;
    const frames: Frame[] = [], films: Record<string, Frame[]> = {}, t0 = Date.now(), js = await script();
    const issues: Issue[] = [], notes: string[] = [], shots: Record<string, string> = {}, kept: Held[] = [], raw: Record<string, Buffer> = {}, audits: Record<string, Audit> = {};
    const add = (i: Omit<Issue, "in">, where: string) => { const same = issues.find((x) => x.rule === i.rule && x.say.replace(/[\d.]+px/g, "") === i.say.replace(/[\d.]+px/g, "")); if (same) { if (!same.in.includes(where)) same.in.push(where); } else issues.push({ ...i, in: [where] }); };
    try {
      await Promise.all(Object.entries(VIEWS).map(async ([name, view]) => {
        const { ctx, tab, seen } = await open(p, who, v, view, p.brand_id, (o) => br.browser.newContext(o), br.local);
        try {
          raw[name] = await shoot(tab);
          audits[name] = (await tab.evaluate(`${js};__af.audit({phone:${view.phone},kind:${J(p.kind)}})`)) as Audit;
          for (const f of audits[name].findings) add(f, name);
          await vanished(tab, raw[name], name, add);
          if (name === "phone" && audits.phone.height > 1100 && !audits.phone.findings.some((f) => f.rule === "sideways") && !/^(deck|board|canvas)$/.test(p.kind)) { await walk(tab); raw.tall = await tab.screenshot({ type: "jpeg", quality: 78, scale: "css", fullPage: true, timeout: 15000 }).catch(() => raw.phone); }
          if (name === "desktop") {
            const slides = (await tab.evaluate(`(()=>{const d=document.querySelector("af-deck");return d&&d.proof?d.proof():null})()`).catch(() => null)) as { slides: number; over: { n: number; by: number; what: string }[]; dull?: string[] } | null;
            deck = !!slides; notes.push(...(slides?.dull ?? []));
            for (const o of slides?.over ?? []) add({ rule: "slide-overflow", level: "error", say: `Slide ${o.n}: ${o.what} runs ${o.by}px past the edge of the slide.` }, name);
            // Every slide is on screen now, so the ones after the first get measured too.
            if (slides) for (const f of ((await tab.evaluate("__af.audit()").catch(() => null)) as Audit | null)?.findings ?? []) if (/^(contrast|covered|chart|overlap|cut-off|image|alt|vars)$/.test(f.rule)) add(f, name);
            if (await tab.evaluate(ASKS).catch(() => false)) add({ rule: "no-model", level: "error", say: "The page asks an AI model for answers, and there isn't one here, so that part won't work for anyone. Work the answer out in the page's own code, write it into the page now, or call a service of the owner's through an API route." }, name);
            const wrote = (await tab.evaluate("window.__afWrites||0").catch(() => 0)) as number;
            if (wrote) add({ rule: "write-on-load", level: "warn", say: "The page writes to its database as soon as it opens, before anyone does anything. Every visit would add to it. Show starting content without saving it." }, name);
            const small = (await tab.evaluate(`document.querySelector("af-board:not([inline])")?.all??1`).catch(() => 1)) as number;
            if (small < 0.45) notes.push(`Seen whole on a laptop, this board is at ${Math.round(small * 100)}%, too small to read, so it opens on its first part. Make it shorter or narrower: "flow": "down" on a frame with many steps in a row, "cols" on a frame of notes, or a second board.`);
            if (!slides) await walk(tab);
            let clip: { x: number; y: number; width: number; height: number } | undefined;
            if (slides) {
              await tab.setViewportSize({ width: 1500, height: 1200 }); await tab.waitForTimeout(150);
              const low = (await tab.evaluate(`Math.max(...[...document.querySelectorAll("af-deck>section")].map((s)=>s.getBoundingClientRect().bottom))`).catch(() => 1182)) as number;
              clip = { x: 0, y: 0, width: 1500, height: Math.min(1200, Math.max(300, Math.ceil(low) + 18)) };
            }
            raw.full = await tab.screenshot({ type: "jpeg", quality: 80, ...(clip ? { clip } : { fullPage: true }), timeout: 15000 }).catch(() => raw.desktop);
            if (!slides && raw.full !== raw.desktop && audits.desktop.height > 900) await vanished(tab, raw.full, name, add, true);
            if (!slides) wide = await between(tab, add, p.kind);
            for (const f of await framesOf(tab, name, add)) { frames.push(f); }
          }
          if (name !== "dark") films[name] = await screensOf(tab, v.manifest.screens, view, name, add);
          for (const e of new Set(seen.errors)) add({ rule: "script", level: "error", say: `Script error: ${e}` }, name);
          for (const h of seen.blocked) add({ rule: "blocked", level: "error", say: `The page tried to reach ${h}, and that is blocked. Add "${h}" to "connect" in the page's artifactor block, or load it from an allowed CDN (${CDN_HOSTS.slice(0, 4).join(", ")}).` }, name);
          for (const u of seen.failed) add({ rule: "failed", level: "error", say: `Didn't load: ${short(u)}` }, name);
          for (const u of seen.held) held.add(u);
        } finally { data ||= seen.data; await ctx.close().catch(() => {}); }
      }));
      // A site's other pages, and the page as the people it's shared with will see it.
      const code = (await Promise.all(Object.keys(v.files).filter((f) => /\.(html?|m?js)$/.test(f) && v.files[f].size < 600_000).slice(0, 12).map((f) => readText(v.files, f)))).join("\n");
      const rest = Object.keys(v.files).filter((f) => /\.html?$/.test(f) && f !== "index.html").sort().slice(0, 6), sides: Frame[] = [];
      const apart = /\bme\s*(\?\.|\.)\s*(can|role)\b|\bcan\s*(\?\.|\.)\s*(write|edit)\b/.test(code) && !/^(deck|board|doc|sheet)$/.test(p.kind), guest = p.visibility === "private" ? "contributor" : p.link_role;
      // The picture for link previews is for anyone, so when there are records it's taken with a stranger's access.
      const records = data, strangers = [...new Set<Role>([...(apart ? [guest] : []), ...(records ? ["viewer" as const] : [])])];
      await Promise.all([
        ...(rest.length ? (["desktop", "phone"] as const) : []).map(async (name) => {
          const view = VIEWS[name], home = proofUrl(p, n, who, p.brand_id), { ctx, tab, seen } = await open(p, who, v, { ...view, file: rest[0] }, p.brand_id, (o) => br.browser.newContext(o), br.local);
          try {
            for (const [i, file] of rest.entries()) {
              if (i) { seen.errors.length = 0; seen.failed.clear(); await tab.goto(home + file.split("/").map(encodeURIComponent).join("/"), { waitUntil: "load", timeout: 20000 }).catch(() => {}); await settle(tab); }
              sides.push({ name: `${file}${view.phone ? ", phone" : ""}`, w: view.width, h: view.height, image: await tab.screenshot({ type: "jpeg", quality: 80, scale: "css", timeout: 15000 }) });
              const a = (await tab.evaluate(`${js};__af.audit({phone:${view.phone},kind:${J(p.kind)}})`).catch(() => null)) as Audit | null;
              for (const f of a?.findings ?? []) if (f.level !== "note") add({ ...f, where: f.where?.map((w) => `${file}: ${w}`) ?? [file] }, name);
              await vanished(tab, sides[sides.length - 1].image, name, add, false, file);
              if (a?.tells.length && !view.phone) notes.push(`${file}: ${a.tells[0]}`);
              for (const e of new Set(seen.errors)) add({ rule: "script", level: "error", say: `Script error in ${file}: ${e}` }, name);
              for (const u of seen.failed) add({ rule: "failed", level: "error", say: `${file} didn't load: ${short(u)}` }, name);
              const more = await readText(v.files, file).then((t) => readPage(t).manifest.screens, () => undefined);
              films[name] = [...(films[name] ?? []), ...(await screensOf(tab, more, view, name, add))];
            }
          } finally { data ||= seen.data; await ctx.close().catch(() => {}); }
        }),
        ...(!deck && prints(p, code) ? [0] : []).map(async () => {
          const { ctx, tab } = await open(p, who, v, VIEWS.desktop, p.brand_id, (o) => br.browser.newContext(o), br.local);
          try {
            await walk(tab);
            const s = await lay(tab), a = (await tab.evaluate(`${js};__af.audit({kind:${J(p.kind)}})`).catch(() => null)) as Audit | null, got = await sheetsOf(br.browser.newContext.bind(br.browser) as any, await press(tab)), said = onPaper(p.kind, a, s, got);
            raw.paper = got.image; sheets = got.pages;
            for (const f of said.faults) add(f, "on paper");
            notes.push(...said.notes);
          } catch (e) { console.error("paper:", e); } finally { await ctx.close().catch(() => {}); }
        }),
        ...strangers.map(async (role) => {
          const { ctx, tab } = await open(p, who, v, { ...VIEWS.desktop, as: role }, p.brand_id, (o) => br.browser.newContext(o), br.local);
          try {
            const shot = await shoot(tab);
            if (records && role === "viewer") raw.visitor = shot;
            if (!apart || role !== guest) return;
            const a = (await tab.evaluate(`${js};__af.audit({kind:${J(p.kind)}})`).catch(() => null)) as Audit | null, own = audits.desktop;
            if (!a || !own || (a.words === own.words && Math.abs(a.height - own.height) < 8)) return;
            raw.guest = shot;
            for (const f of a.findings) if (f.level !== "note" && !own.findings.some((x) => x.rule === f.rule && x.say === f.say)) add(f, `as a ${guest}`);
            notes.push(`People you share it with see something else than you do. The last picture is theirs, as a ${guest}${records && guest !== "viewer" ? "" : ", and it's the one used for link previews"}.`);
          } finally { await ctx.close().catch(() => {}); }
        }),
      ]);
      const brand = p.brand_id ? await brandById(p.brand_id) : null, same = !!audits.desktop && !!audits.dark && audits.desktop.bg === audits.dark.bg;
      if (same && wide) raw.wide = wide;
      if (same && (v.manifest.theme ?? "auto") === "auto" && (brand?.spec.theme ?? "auto") === "auto")
        notes.push('The page looks the same in dark mode. If that is the intent, say so with "theme": "light" (or "dark") in the artifactor block. Otherwise give the tokens dark values.');
      // A company's own button colours are its own business, as long as they can be read at button size.
      if (brand) for (const t of [brand.spec.light, brand.spec.dark] as Record<string, string | undefined>[]) { const own = t?.accent && t["on-accent"] ? `${t["on-accent"]} on ${t.accent} is `.toLowerCase() : null, i = own ? issues.findIndex((x) => x.rule === "contrast" && x.level === "warn" && x.say.toLowerCase().includes(own)) : -1; if (i >= 0) issues.splice(i, 1); }
      if (brand && audits.desktop) {
        const odd = offBrand(brand.spec, audits.desktop.colors.filter((c) => c.share > 0.002));
        if (odd.length) add({ rule: "off-brand", level: "warn", say: `Colours that aren't in ${brand.name}: ${odd.slice(0, 5).map((o) => o.color).join(", ")}. Use the brand's tokens.`, where: odd.slice(0, 5).map((o) => o.what), count: odd.length }, "desktop");
        const own = Object.values(brand.spec.fonts).map((f) => f?.family.toLowerCase());
        const strange = audits.desktop.fonts.filter((f) => own.length && !own.includes(f.toLowerCase()) && !/^(ui-|system-ui|sans-serif|serif|monospace)/.test(f));
        if (own.some(Boolean) && strange.length) add({ rule: "off-brand", level: "warn", say: `Fonts that aren't in ${brand.name}: ${strange.join(", ")}. Use var(--font-display) and var(--font-body).` }, "desktop");
      }
      notes.push(...(audits.desktop?.tells ?? []));
      if (raw.desktop && raw.phone && raw.dark) {
        const site = brand ? await lookOf(brand).catch(() => null) : null;
        const flat: string[] = [];
        Object.assign(raw, await contact(br.browser.newContext.bind(br.browser) as any, { ...raw, ...(site ? { site } : {}) }, { title: p.title, deck, frames, height: audits.desktop?.height ?? 0, phone: audits.phone?.height ?? 0, brand: brand?.name, flat }));
        for (const k of flat) add({ rule: "blank", level: "error", say: "The first screen is one flat colour: nothing on it can be seen. Something has no size, sits outside the screen, or is the colour of its ground. Look at the heights, aspect-ratio and position of the outermost box first." }, k);
      }
      const film = [...(films.desktop ?? []), ...(films.phone ?? [])];
      if (film.length) raw.screens = await strip(br.browser.newContext.bind(br.browser) as any, film);
      else if (/^(game|app)$/.test(p.kind)) notes.push(`Only the first screen was checked. Name the others in the artifactor block and each gets measured and photographed too: "screens": ${p.kind === "game" ? '{"Playing": [{"click": "Start"}], "Lost": "endGame(false)"}' : '{"Adding": [{"click": "Add one"}], "Full": "fillWithSamples(40)"}'}.`);
      if (sides.length) raw.pages = await strip(br.browser.newContext.bind(br.browser) as any, sides.sort((a, b) => rest.findIndex((f) => a.name.startsWith(f)) - rest.findIndex((f) => b.name.startsWith(f)) || b.w - a.w));
      for (const [k, b] of Object.entries(raw)) if (!/^(tall|wide)$/.test(k)) { const h = await putBlob(b); shots[k] = h.hash; kept.push(h); }
      await hold(p.id, kept);
      if (held.size) notes.push(notSent([...held]));
      const order = { error: 0, warn: 1, note: 2 };
      issues.sort((a, b) => order[a.level] - order[b.level] || Number(b.rule === "blank") - Number(a.rule === "blank"));
      const out: Proof = { at: Date.now(), ms: Date.now() - t0, issues, notes, shots, outline: audits.desktop?.outline ?? [], words: audits.desktop?.words ?? 0, height: audits.desktop?.height ?? 0, brand: brand?.name, sheets, by: who.id, private: data };
      await q("update versions set proof = ? where page_id = ? and n = ?", [J(out), p.id, n]);
      if (n === (await one("select live from pages where id = ?", [p.id]))?.live) await q("update pages set thumb = ? where id = ?", [records ? (shots.visitor ?? null) : (shots.guest ?? shots.desktop), p.id]);
      return out;
    } finally { await br.done(); }
  }));
}

/** Looks for words in the picture itself, and says which can't be seen. */
async function vanished(tab: Tab, shot: Buffer, where: string, add: (i: Omit<Issue, "in">, where: string) => void, full = false, label = "") {
  const f = (await tab.evaluate(`__af.lost(${J(shot.toString("base64"))},${full})`).catch(() => null)) as Finding | null;
  if (f) add({ ...f, where: label ? f.where?.map((w) => `${label}: ${w}`) : f.where }, where);
}
/** The widths between the pictures, a tablet and a big monitor: measured, not photographed, and only for real faults. */
async function between(tab: Tab, add: (i: Omit<Issue, "in">, where: string) => void, kind: string): Promise<Buffer | null> {
  for (const [name, width, height] of [["small phone, 320px", 320, 640], ...(/^(game|app)$/.test(kind) ? [["phone on its side", 844, 390] as const] : []), ["tablet, 820px", 820, 1100], ["large screen, 1920px", 1920, 1080]] as const) {
    await tab.setViewportSize({ width, height }); await tab.waitForTimeout(260);
    const found = ((await tab.evaluate("__af.audit()").catch(() => null)) as Audit | null)?.findings ?? [];
    for (const f of found) if (f.level === "error" && f.rule !== "contrast") add(f, name);
  }
  return shoot(tab).catch(() => null);
}
/** The screens a page names for itself, each reached from a fresh start, then measured and photographed. */
async function screensOf(tab: Tab, screens: Version["manifest"]["screens"], view: View, where: string, add: (i: Omit<Issue, "in">, where: string) => void): Promise<Frame[]> {
  const out: Frame[] = [];
  for (const [name, how] of Object.entries(screens ?? {}).slice(0, 6)) {
    await tab.setViewportSize({ width: view.width, height: view.height });
    await tab.reload({ waitUntil: "load" }).catch(() => {}); await settle(tab);
    try {
      if (typeof how === "string") await run(tab, how);
      else { const { step } = hands(tab, []), all = [how].flat(); for (const [i, s] of all.entries()) { if (typeof s === "string") await run(tab, s); else await step(s, i === all.length - 1); await tab.waitForTimeout(150); } }
    } catch (e) { add({ rule: "screen", level: "error", say: `The screen "${name}" couldn't be reached: ${String((e as Error).message).replace(/^page\.evaluate: /, "").split("\n")[0].slice(0, 200)}` }, where); continue; }
    await tab.waitForTimeout(500); await calm(tab);
    for (const f of ((await tab.evaluate(`${await script()};__af.audit({phone:${view.phone}})`).catch(() => null)) as Audit | null)?.findings ?? []) if (/^(contrast|covered|chart|overlap|cut-off|sideways|spill|split|crosses|joined|image|tiny|tap)$/.test(f.rule)) add({ ...f, where: f.where?.map((w) => `${name}: ${w}`) }, where);
    out.push({ name: `${name}${view.phone ? "" : ", desktop"}`, w: view.width, h: view.height, image: await tab.screenshot({ type: "jpeg", quality: 80, scale: "css", timeout: 15000 }) });
    await vanished(tab, out[out.length - 1].image, where, add, false, name);
    await tab.mouse.up().catch(() => {});
  }
  return out;
}
interface Frame { name: string; w: number; h: number; image: Buffer }
/** Each frame of a canvas at a size where its words can be read. */
async function framesOf(tab: Tab, where: string, add: (i: Omit<Issue, "in">, where: string) => void): Promise<Frame[]> {
  const n = (await tab.evaluate(`document.querySelector("af-canvas")?.count??0`).catch(() => 0)) as number, out: Frame[] = [];
  if (!n) return out;
  await tab.setViewportSize({ width: 1500, height: 1010 }); await tab.waitForTimeout(150);
  for (let i = 0; i < Math.min(n, 9); i++) {
    type Spot = { x: number; y: number; width: number; height: number; name: string } | null;
    let H = 1010, r = (await tab.evaluate(`document.querySelector("af-canvas").show(${i})`).catch(() => null)) as Spot;
    if (!r) continue;
    // A poster or a story is judged whole, foot and all. Only a long page of an app is shown from its top.
    if (r.y + r.height > H && r.height / r.width < 2.3) {
      await tab.setViewportSize({ width: 1500, height: H = 1400 }); await tab.waitForTimeout(120);
      r = (await tab.evaluate(`document.querySelector("af-canvas").show(${i},true)`).catch(() => null)) as Spot; if (!r) continue;
    }
    const x = Math.max(0, r.x - 8), y = Math.max(0, r.y - 8), clip = { x, y, width: Math.min(1500 - x, r.width + 16), height: Math.min(H - y, r.height + 16) };
    const image = await tab.screenshot({ type: "jpeg", quality: 84, clip, timeout: 15000 }).catch(() => null);
    const f = image && (await tab.evaluate(`__af.lost(${J(image.toString("base64"))},false,${J(clip)})`).catch(() => null)) as Finding | null;
    const name = r.name || `Frame ${i + 1}`; if (H > 1010) await tab.setViewportSize({ width: 1500, height: 1010 });
    if (!image) continue;
    if (f) add({ ...f, where: f.where?.map((w) => `${name}: ${w}`) }, where);
    out.push({ name, w: clip.width, h: clip.height, image });
  }
  return out;
}

/** Scrolls through once so content that appears on scroll is there for the full-length picture. */
async function walk(tab: Tab) {
  await tab.evaluate(`(async()=>{const h=Math.min(document.documentElement.scrollHeight,12000);for(let y=0;y<h;y+=600){scrollTo(0,y);await new Promise(r=>setTimeout(r,60))}scrollTo(0,0);await new Promise(r=>setTimeout(r,250))})()`).catch(() => {});
}

const page = (body: string, h: number) => `<!doctype html><meta charset="utf-8"><style>body{margin:0;width:1500px;height:${h}px;background:#6f6a6b;position:relative;font:600 14px system-ui;color:#fff}figure{position:absolute;margin:0}img{display:block;width:100%;height:100%;object-fit:cover;object-position:top}figcaption{position:absolute;top:-22px;left:0;white-space:nowrap}</style>${body}`;
/** Rows of frames, each row as tall as it can be while filling the width. */
function rowsOf(frames: Frame[]) {
  const rows: Frame[][] = [], W = 1500, gap = 18, most = frames.length > 5 ? 560 : 820;
  let row: Frame[] = [], sum = 0, y = 34, body = "";
  for (const f of frames) { const a = f.w / f.h; if (row.length && (W - gap * (row.length + 2)) / (sum + a) < Math.min(most, 420)) { rows.push(row); row = []; sum = 0; } row.push(f); sum += a; }
  rows.push(row);
  for (const r of rows) { const a = r.reduce((n, f) => n + f.w / f.h, 0), h = Math.min(most, Math.max(...r.map((f) => f.h)), (W - gap * (r.length + 1)) / a); let x = gap; for (const f of r) { const w = (h * f.w) / f.h; body += `<figure style="left:${x}px;top:${y}px;width:${w}px;height:${h}px"><figcaption>${escapeHtml(f.name.slice(0, Math.max(6, Math.floor(w / 8))))}</figcaption><img src="data:image/jpeg;base64,${f.image.toString("base64")}"></figure>`; x += w + gap; } y += h + 40; }
  return { html: page(body, Math.ceil(y)), height: Math.ceil(y) };
}

/**
 * The pictures that go back: the first screen in every setting, to judge at a glance, the whole page large enough to read, and the same on a phone.
 * For a branded page the first also shows the company's own site, since that's what it has to live up to.
 */
async function contact(ctxOf: (o: any) => Promise<BrowserContext>, raw: Record<string, Buffer>, o: { title: string; deck: boolean; frames: Frame[]; height: number; phone: number; brand?: string; flat: string[] }): Promise<Record<string, Buffer>> {
  const ctx = await ctxOf({ viewport: { width: 1500, height: 1024 }, deviceScaleFactor: 1 });
  try {
    const tab = await ctx.newPage(), out: Record<string, Buffer> = {};
    const src = (k: string) => `data:image/jpeg;base64,${raw[k].toString("base64")}`;
    const fig = (cap: string, x: number, y: number, w: number, h: number, k: string) => `<figure style="left:${x}px;top:${y}px;width:${w}px;height:${h}px"><figcaption>${escapeHtml(cap)}</figcaption><img src="${src(k)}"></figure>`;
    /** One long picture cut into columns, read down and then across. */
    const cut = async (cap: string, k: string, cols: number, w: number, tall: number, left: number) => {
      await tab.setViewportSize({ width: cols * (w + 16) + 16, height: tall + 48 + (left > 40 ? 24 : 0) });
      await tab.setContent(`<!doctype html><meta charset="utf-8"><style>body{margin:0;padding:34px 16px 0;background:#6f6a6b;font:600 14px system-ui;color:#fff;position:relative}p{position:absolute;margin:0;top:9px;left:16px}div{display:flex;gap:16px}span{display:block;overflow:hidden;width:${w}px;height:${tall}px}img{display:block;width:${w}px;height:auto}footer{padding-top:6px}</style><p>${cap}, top to bottom${cols > 1 ? `, in ${cols} columns` : ""}</p><div>${Array.from({ length: cols }, (_, i) => `<span><img src="${src(k)}" style="margin-top:-${i * tall}px"></span>`).join("")}</div>${left > 40 ? `<footer>${left.toLocaleString("en")}px more below this.</footer>` : ""}`);
      await tab.waitForTimeout(80);
      return tab.screenshot({ type: "jpeg", quality: 82 });
    };
    await tab.setContent(page(`${fig(o.deck ? "First slide" : raw.wide ? "Desktop" : "Desktop, light", 24, 34, 1000, 625, "desktop")}${fig("Phone", 1048, 34, 428, 926, "phone")}${fig(raw.wide ? "Large screen, 1920px" : "Dark", 24, 694, raw.site ? 488 : 506, raw.site ? 305 : 316, raw.wide ? "wide" : "dark")}${raw.site ? fig(`${o.brand}'s own site, for comparison`, 536, 694, 488, 305, "site") : ""}`, 1024));
    await tab.waitForTimeout(80);
    out.sheet = await tab.screenshot({ type: "jpeg", quality: 84 });
    // One flat colour is a page that shows nothing, whatever its source says.
    const flat = (await tab.evaluate(`Promise.all(${J([["desktop", src("desktop")], ["phone", src("phone")]])}.map(async ([k, s]) => { const i = new Image(); i.src = s; await i.decode(); const c = document.createElement("canvas"); c.width = 320; c.height = 200; const g = c.getContext("2d", { willReadFrequently: true }); g.drawImage(i, 0, 0, 320, 200); const d = g.getImageData(0, 0, 320, 200).data; let lo = [255, 255, 255], hi = [0, 0, 0]; for (let p = 0; p < d.length; p += 4) for (let j = 0; j < 3; j++) { lo[j] = Math.min(lo[j], d[p + j]); hi[j] = Math.max(hi[j], d[p + j]); } return hi.every((h, j) => h - lo[j] < 12) ? k : null; }))`).catch(() => [])) as (string | null)[];
    o.flat.push(...flat.filter((k) => k !== null));
    if (o.deck) out.long = raw.full;
    else if (o.frames.length) {
      const { html, height } = rowsOf(o.frames);
      await tab.setViewportSize({ width: 1500, height: Math.min(1900, height) });
      await tab.setContent(html);
      await tab.waitForTimeout(80);
      out.long = await tab.screenshot({ type: "jpeg", quality: 84 });
    }
    else if (o.height > 900) {
      // The fewer columns, the easier to read, so only long pages get three.
      const cols = o.height <= 1950 ? 1 : o.height <= 5100 ? 2 : 3, w = cols === 1 ? 1000 : cols === 2 ? 726 : 476, k = w / 1280, tall = Math.min(1476, Math.ceil((o.height * k) / cols)), left = Math.round(o.height - (tall * cols) / k);
      out.long = await cut("The whole page", "full", cols, w, tall, left);
    }
    if (raw.tall) {
      // The phone page at its real size, cut into columns, so the parts below the first screen get looked at too.
      const cols = Math.min(4, Math.max(2, Math.ceil(o.phone / 1420))), tall = Math.min(1420, Math.ceil(o.phone / cols));
      out.pocket = await cut("The whole page on a phone", "tall", cols, 390, tall, Math.round(o.phone - tall * cols));
    }
    return out;
  } finally { await ctx.close().catch(() => {}); }
}

export type Step = { click?: string; hover?: string; type?: { into: string; text: string }; press?: string; scroll?: string | number; wait?: number; drag?: { from: string; to: string }; reload?: boolean; hold?: string; for?: number };
export interface LookInput { data?: Record<string, unknown[]>; version?: number; width?: number; height?: number; theme?: "light" | "dark"; full?: boolean; selector?: string; steps?: Step[]; run?: string; brand?: string | null; slide?: number; as?: string; each?: boolean; path?: string }

/** An expression or a few statements, with await allowed in either. Which one it is gets settled before anything runs. */
async function run(tab: Tab, js: string) {
  const reads = (s: string) => tab.evaluate(`void (async () => ${s})`).then(() => true, () => false);
  return tab.evaluate((await reads(`(${js}\n)`)) ? `(async () => (${js}\n))()` : `(async () => {${js}\n})()`);
}
/** Picks something up and puts it down on something else, or so many pixels away: "120,-40". */
async function drag(tab: Tab, what: Locator, to: string, at: (s: string) => Promise<Locator>) {
  await what.scrollIntoViewIfNeeded();
  const a = await what.boundingBox(), by = to.match(/^\s*([+-]?\d+)\s*,\s*([+-]?\d+)\s*$/), b = by ? null : await (await at(to)).boundingBox();
  if (!a || (!by && !b)) throw new Error("One end of the drag isn't on the screen.");
  const x = a.x + a.width / 2, y = a.y + a.height / 2, tx = by ? x + Number(by[1]) : b!.x + b!.width / 2, ty = by ? y + Number(by[2]) : b!.y + b!.height / 2;
  await tab.mouse.move(x, y); await tab.mouse.down();
  for (let i = 1; i <= 12; i++) { await tab.mouse.move(x + ((tx - x) * i) / 12, y + ((ty - y) * i) / 12); await tab.waitForTimeout(16); }
  await tab.mouse.up();
}

const stepName = (s: Step) => s.click ? `Click ${s.click}` : s.type ? `Type ${s.type.text} into ${s.type.into}` : s.press ? `Press ${s.press}` : s.drag ? `Drag ${s.drag.from}` : s.hold ? `Hold ${s.hold}` : s.reload ? "Load it again" : s.hover ? `Point at ${s.hover}` : s.scroll !== undefined ? `Scroll to ${s.scroll}` : "Wait";
/** Several pictures as one, in rows. */
async function strip(ctxOf: (o: any) => Promise<BrowserContext>, frames: Frame[]) {
  const ctx = await ctxOf({ viewport: { width: 1500, height: 900 }, deviceScaleFactor: 1 });
  try { const tab = await ctx.newPage(), { html, height } = rowsOf(frames); await tab.setViewportSize({ width: 1500, height: Math.min(1900, height) }); await tab.setContent(html); await tab.waitForTimeout(80); return await tab.screenshot({ type: "jpeg", quality: 84 }); }
  finally { await ctx.close().catch(() => {}); }
}

/** What a person's hands can do to a page, for steps written by an agent. */
function hands(tab: Tab, said: string[]) {
  /** Agents name things as CSS, as Playwright does (text=, role=), or by the words a person would see. */
  const at = async (s: string) => {
    if (/^(css|text|role|xpath|id|data-testid)=|^\/\/|>>/.test(s)) return tab.locator(s).first();
    if (/[#.[>:]|^[a-z][\w-]*$/.test(s)) { const n = await tab.locator(s).count().catch(() => -1); if (n > 0) return tab.locator(s).first(); if (n === 0 && /^[#.[]/.test(s)) { await tab.locator(s).first().waitFor({ state: "attached", timeout: 1500 }).catch(() => { throw new Error(`nothing on the page matches ${s}.`); }); return tab.locator(s).first(); } }
    // A page may set ’ where the step has '.
    const like = (exact: boolean): string | RegExp => { if (!/['’‘"“”]/.test(s)) return s; const p = s.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/['’‘]/g, "['’‘]").replace(/["“”]/g, '["“”]').replace(/\s+/g, "\\s+"); return new RegExp(exact ? `^\\s*${p}\\s*$` : p, exact ? "" : "i"); };
    // The exact words win over words that merely contain them: "Remove this line" isn't "Change or remove this line".
    const by = (exact: boolean, t = like(exact)) => tab.getByRole("button", { name: t, exact }).or(tab.getByRole("link", { name: t, exact })).or(tab.getByRole("tab", { name: t, exact })).or(tab.getByLabel(t, { exact })).or(tab.getByPlaceholder(t, { exact })).or(tab.getByText(t, { exact })).filter({ visible: true });
    for (const l of [by(true), by(false)]) {
      const n = await l.count().catch(() => 0);
      if (!n) continue;
      const names = [...new Set(await l.evaluateAll((els) => els.filter((e) => !els.some((x) => x !== e && x.contains(e))).map((e) => (e.getAttribute("aria-label") ?? (e as HTMLElement).innerText ?? "").trim().replace(/\s+/g, " ").slice(0, 60))))];
      if (names.length > 1) said.push(`"${s}" fits ${names.length} things (${names.slice(0, 3).map((x) => `"${x}"`).join(", ")}${names.length > 3 ? ", …" : ""}). The first was used; name another by its full words or a selector.`);
      return l.first();
    }
    const late = by(false).first();
    if (await late.waitFor({ state: "visible", timeout: 1500 }).then(() => true, () => false)) return late;
    const can = [...new Set((await tab.locator("button,a[href],[role=button],[role=tab],summary,label").filter({ visible: true }).evaluateAll((els) => els.map((e) => ((e as HTMLElement).innerText || e.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ").slice(0, 40)).filter(Boolean)).catch(() => [])))];
    throw new Error(`nothing visible says "${s}".${can.length ? ` What can be pressed: ${can.slice(0, 12).map((x) => `"${x}"`).join(", ")}${can.length > 12 ? ", …" : ""}.` : ""}`);
  };
  /** On a canvas, what's to be photographed or pressed is brought up close first, at a size people would use it. */
  const near = (l: Locator) => l.evaluate((e) => { const c = e.closest("af-canvas") as any; if (c && e.closest("af-frame")) c.show(e); }).catch(() => {});
  const step = async (s: Step, last = false) => {
    if (s.click) {
      const b = await at(s.click);
      if (await b.isDisabled({ timeout: 1500 }).catch(() => false)) throw new Error("that control is disabled right now, so a person couldn't press it either.");
      await near(b);
      await b.click({ timeout: 4000 }).catch(async (e) => {
        // A checkbox laid invisibly over its own label is what a person's finger lands on too, so that press counts.
        const over = String((e as Error).message).match(/<([^\n]{1,160})> (?:from [^\n]{1,120} )?intercepts pointer events/)?.[1];
        if (!over) throw e;
        if (await b.evaluate((x) => { const r = x.getBoundingClientRect(), t = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2), l = x.closest("label,button,a"); return !!t && !!l && l.contains(t); }).catch(() => false)) return b.click({ force: true });
        throw new Error(`something covers it, so a person couldn't press it either: <${over}>.`);
      });
    }
    if (s.hover) await (await at(s.hover)).hover();
    if (s.type) {
      const f = await at(s.type.into), what = await f.evaluate((e) => (e.tagName === "INPUT" ? (e as HTMLInputElement).type : e.tagName).toLowerCase());
      if (what === "select") await f.selectOption({ label: s.type.text }).catch(() => f.selectOption(s.type!.text));
      else if (/^(checkbox|radio)$/.test(what)) await f.setChecked(!/^(no|off|false|0|)$/i.test(s.type.text));
      else await f.fill(s.type.text);
    }
    if (s.drag) await drag(tab, await at(s.drag.from), s.drag.to, at);
    if (s.reload) { await tab.reload({ waitUntil: "load" }); await settle(tab); }
    if (s.press) await tab.keyboard.press(s.press);
    if (typeof s.scroll === "number") await tab.evaluate(`scrollTo(0,${s.scroll})`);
    else if (s.scroll) await (await at(s.scroll)).scrollIntoViewIfNeeded();
    if (s.wait) await tab.waitForTimeout(Math.min(15000, s.wait));
    if (s.hold) {
      const l = await at(s.hold); await near(l); await l.scrollIntoViewIfNeeded().catch(() => {});
      const r = await l.boundingBox(); if (!r) throw new Error("it isn't on the screen.");
      await tab.mouse.move(r.x + r.width / 2, r.y + r.height / 2); await tab.mouse.down(); await tab.waitForTimeout(Math.min(8000, s.for ?? 800));
      // The last hold is still held when the picture is taken.
      if (!last) await tab.mouse.up();
    }
  };
  return { at, near, step };
}

/** Opens the page, does what it's told, and reports what it sees. Data changes made here are thrown away. */
export async function look(p: Page, n: number, who: Actor, o: LookInput) {
  return turn(async () => {
    const v = await getVersion(p.id, n), pages = Object.keys(v.files).filter((f) => /\.html?$/.test(f));
    if (o.path) { const file = [o.path, `${o.path}.html`, `${o.path}/index.html`].map((f) => f.replace(/^\/+/, "")).find((f) => v.files[f]); if (!file) throw new Oops(404, "no_file", `This site has no "${o.path}". Its pages: ${pages.join(", ")}.`); o = { ...o, path: file }; }
    const br = await platform().browser();
    if (!br) throw new Oops(503, "no_browser", "This server has no browser, so it can't look at pages.");
    const width = Math.min(2000, Math.max(280, o.width ?? 1280)), height = Math.min(2000, Math.max(300, o.height ?? (width < 600 ? 844 : 800)));
    try {
      const { ctx, tab, seen } = await open(p, who, v, { width, height, dark: o.theme === "dark", light: o.theme === "light", phone: width < 600, as: o.as, keep: o.steps?.some((s) => s.reload), file: o.path, data: o.data }, o.brand === undefined ? p.brand_id : o.brand, (x) => br.browser.newContext(x), br.local);
      try {
        const said: string[] = [], { at, near, step } = hands(tab, said);
        const turnTo = async () => {
          if (o.slide) { const n = await tab.evaluate(`(() => { const c = document.querySelector("af-canvas"); return c ? (c.show(${Math.round(o.slide) - 1}), c.count) : 0; })()`).catch(() => 0) as number; if (n) { if (o.slide > n) throw new Oops(422, "no_frame", `There are ${n} frames.`); return void (await tab.waitForTimeout(150)); } } if (!o.slide) return; const n = await tab.evaluate(`(() => { const d = document.querySelector("af-deck"); if (!d) return 0; d.setAttribute("still", ""); d.show(${Math.round(o.slide) - 1}, 99); return d.slides.length; })()`) as number; if (!n) throw new Oops(422, "not_a_deck", "This page has no slides."); if (o.slide > n) throw new Oops(422, "no_slide", `There are ${n} slides.`); await tab.waitForTimeout(250); };
        await turnTo();
        const film: Frame[] = [];
        for (const [i, s] of (o.steps ?? []).slice(0, 20).entries()) {
          try {
            if (o.each && i < 11) { if (i) await tab.waitForTimeout(250); film.push({ name: i ? `${i}. ${stepName(o.steps![i - 1])}` : "At the start", w: width, h: height, image: await tab.screenshot({ type: "jpeg", quality: 84 }) }); }
            await step(s, i === Math.min(20, o.steps!.length) - 1);
            await tab.waitForTimeout(180);
          } catch (e) { throw new Oops(422, "step_failed", `Step ${i + 1} (${J(s)}) didn't work: ${String((e as Error).message).split("\n")[0].slice(0, 200)}`); }
        }
        if (o.steps?.length) { await tab.waitForTimeout(300); await calm(tab); }
        if (o.each && film.length) film.push({ name: `${film.length}. ${stepName(o.steps![film.length - 1])}`, w: width, h: height, image: await tab.screenshot({ type: "jpeg", quality: 84 }) });
        let value: unknown, broke: string | undefined;
        if (o.run) try { value = await run(tab, o.run); await calm(tab); } catch (e) { broke = String((e as Error).message).replace(/^page\.evaluate: /, "").split("\n")[0].slice(0, 300); }
        if (o.full) await walk(tab);
        if (o.selector) await near(await at(o.selector));
        const image = o.selector ? await (await at(o.selector)).screenshot({ type: "jpeg", quality: 85 }).catch(() => { throw new Oops(422, "not_found_on_page", `Nothing on the page matches "${o.selector}".`); }) : await tab.screenshot({ type: "jpeg", quality: 85, fullPage: o.full });
        const audit = (await tab.evaluate(`${await script()};__af.audit({phone:${width < 600}})`)) as Audit;
        const all = film.length ? await strip(br.browser.newContext.bind(br.browser) as any, film) : null;
        return { image: all ?? image, value, broke, said, long: o.full ? audit.height : 0, audit, errors: [...new Set(seen.errors)], blocked: [...seen.blocked], failed: [...seen.failed].map(short), held: [...seen.held], width, height };
      } finally { await ctx.close().catch(() => {}); }
    } finally { await br.done(); }
  });
}

/** The proof in words, for an agent. */
export function describe(pf: Proof | null, extra: { brand?: boolean } = {}): string {
  if (!pf) return "Not proofed: this server has no browser. Nobody has seen the page rendered yet.";
  const line = (i: Issue) => `- ${i.say}${i.count && i.count > 1 ? ` (${i.count} places)` : ""}${i.where?.length ? ` At: ${i.where.slice(0, 3).join("; ")}.` : ""}${i.in.length < 3 && !(i.in.length === 1 && i.in[0] === "desktop") ? ` [${i.in.join(", ")}]` : ""}`;
  const fix = pf.issues.filter((i) => i.level === "error"), warn = pf.issues.filter((i) => i.level !== "error");
  return [
    fix.length ? `Fix these ${fix.length === 1 ? "first" : `${fix.length}`}:\n${fix.map(line).join("\n")}` : `Proofed at desktop, dark and phone sizes${pf.sheets ? " and on paper" : ""}: nothing broken${warn.length ? `, ${warn.length === 1 ? "one thing" : `${warn.length} things`} to put right` : ""}.`,
    pf.sheets ? `Printed, it takes ${pf.sheets === 1 ? "one sheet" : `${pf.sheets} sheets`}. The picture of ${pf.sheets === 1 ? "it" : "them"} is what \`export\` as pdf gives.` : "",
    warn.length ? `Worth fixing:\n${warn.map(line).join("\n")}` : "",
    pf.notes.length ? `On the design:\n${pf.notes.map((n) => `- ${n}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
}
