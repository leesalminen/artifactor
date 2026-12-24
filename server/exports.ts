import { zipSync } from "fflate";
import { parse } from "parse5";
import type { Page } from "./access.ts";
import { APP_URL } from "./config.ts";
import { getBlob } from "./blobs.ts";
import { brandCss } from "./brands.ts";
import { lookCss } from "./craft.ts";
import { attr, isEl, readPage, textOf, walk } from "./page.ts";
import { hub, J, one, platform, q } from "./platform.ts";
import { getVersion, readText } from "./pages.ts";
import { lay, press, sheetSize, sheetsOf } from "./paper.ts";
import { withPage } from "./proof.ts";
import { tweakAttrs, tweakCss, type Actor } from "./serve.ts";
import { escapeHtml, Oops } from "./util.ts";

export const FORMATS = { html: "One HTML file that works offline", zip: "The source files", pdf: "PDF", png: "Picture", pptx: "PowerPoint, for decks", md: "Markdown", json: "The page's data" } as const;
export type Format = keyof typeof FORMATS;
export interface Export { name: string; type: string; body: Uint8Array; /** What came out, as a picture, and on how many sheets. */ look?: Buffer; sheets?: number }
/** For pictures: which page of a site, which frame of a canvas or slide of a deck, one element, or an exact size in pixels. */
export interface Crop { path?: string; frame?: string | number; selector?: string; width?: number; height?: number; look?: boolean }

/** What it holds is what `who` may see. */
export async function exportPage(p: Page, n: number, who: Actor, format: Format, crop: Crop = {}): Promise<Export> {
  const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 60);
  // A part or a size is in the name, so several pictures of one page don't land on top of each other.
  const name = [plain(p.title) || "page", ...(format === "png" ? [crop.path?.replace(/\.html?$/, ""), crop.frame, crop.selector, crop.width && crop.height && `${crop.width}x${crop.height}`] : []).filter((x) => x !== undefined && x !== 0).map((x) => plain(String(x)))].filter(Boolean).join("-");
  const out = (ext: string, type: string, body: Uint8Array | string): Export => ({ name: `${name}.${ext}`, type, body: typeof body === "string" ? Buffer.from(body) : body });
  const v = await getVersion(p.id, n);
  switch (format) {
    case "html": return out("html", "text/html; charset=utf-8", await standalone(p, n));
    case "zip": {
      const files: Record<string, Uint8Array> = {};
      for (const [path, f] of Object.entries(v.files)) files[path] = (await getBlob(f.hash))!;
      for (const u of await q("select * from uploads where page_id = ?", [p.id])) files[`uploads/${u.id.split(".").pop()}-${u.name.replace(/[^\w.\-]+/g, "_")}`] = (await getBlob(u.hash))!;
      return out("zip", "application/zip", zipSync(files, { level: 6 }));
    }
    case "json": {
      const data: Record<string, unknown[]> = {};
      for (const c of await hub(p.id).collections()) { const r = await hub(p.id).query(who, { collection: c.collection, limit: 2000 }); if (r.ok) data[c.collection] = r.value; }
      return out("json", "application/json", JSON.stringify(data, null, 2));
    }
    case "md": return out("md", "text/markdown; charset=utf-8", markdown(await readText(v.files, "index.html"), p.title));
    case "png": case "pdf": case "pptx": return shoot(p, n, who, format, out, crop, Object.keys(v.files));
  }
  throw new Oops(400, "bad_format", `Export as one of: ${Object.keys(FORMATS).join(", ")}.`);
}

/** Every frame of a canvas, or every slide, as a picture of its own. */
export async function exportFrames(p: Page, n: number, who: Actor, path?: string): Promise<Export[]> {
  const names = await withPage(p, n, who, { width: 1280, height: 900, scale: 1, file: path }, (tab) => tab.evaluate(`(()=>{const c=document.querySelector("af-canvas"),d=document.querySelector("af-deck");return c?[...c.querySelectorAll("af-frame")].map((f,i)=>f.getAttribute("name")||String(i+1)):d&&d.slides?Array.from(d.slides,(_,i)=>i+1):[]})()`)) as (string | number)[];
  if (!names.length) throw new Oops(422, "no_frames", "This page has no frames or slides to take pictures of.");
  if (names.length > 40) throw new Oops(422, "too_many", `That's ${names.length} pictures. Ask for them one at a time with "frame", or export the page as pdf.`);
  // Two frames with one name are told apart by their place.
  const out: Export[] = []; for (const [i, name] of names.entries()) { const e = await exportPage(p, n, who, "png", { frame: typeof name === "string" && names.indexOf(name) !== i ? i + 1 : name, path }); out.push(e); }
  return out;
}

async function shoot(p: Page, n: number, who: Actor, format: "png" | "pdf" | "pptx", out: (ext: string, type: string, b: Uint8Array) => Export, o: Crop, files: string[]): Promise<Export> {
  const file = o.path ? [o.path, `${o.path}.html`, `${o.path}/index.html`].map((f) => f.replace(/^\/+/, "")).find((f) => files.includes(f)) : undefined;
  if (o.path && !file) throw new Oops(404, "no_file", `This site has no "${o.path}". Its pages: ${files.filter((f) => /\.html?$/.test(f)).join(", ")}.`);
  // Asked for a size, the picture has exactly that many pixels. Otherwise it's twice as sharp as the screen.
  const exact = format === "png" && !!(o.width && o.height), side = (n: number | undefined, or: number) => Math.min(4000, Math.max(100, Math.round(n ?? or)));
  return withPage(p, n, who, { width: format === "png" ? side(o.width, 1440) : 1280, height: format === "png" ? side(o.height, 900) : 900, scale: format === "png" && !exact ? 2 : 1, file }, async (tab, ctxOf) => {
    const deck = (await tab.evaluate(`(()=>{const d=document.querySelector("af-deck");return d&&d.slides?d.slides.length:0})()`)) as number;
    if (format === "png") {
      const png = (b: Buffer) => out("png", "image/png", b), fail = (what: string) => { throw new Oops(422, "not_found_on_page", what); };
      if (o.frame !== undefined) {
        const box = (await tab.evaluate(`(()=>{const c=document.querySelector("af-canvas"),d=document.querySelector("af-deck");if(c)return c.alone(${J(o.frame)});if(d){d.setAttribute("still","");d.show(${Math.max(0, Number(o.frame) - 1) || 0},99);return {w:0}}return null})()`)) as { w: number; h: number; names?: string[] } | null;
        if (!box) fail("This page has no frames or slides to pick from.");
        if (box!.names) fail(`There's no frame called "${o.frame}". There are: ${box!.names.join(", ")}.`);
        if (box!.w) { await tab.setViewportSize({ width: side(box!.w, 1), height: side(box!.h, 1) }); await tab.evaluate(`document.querySelector("af-canvas").alone(${J(o.frame)})`); }
        await tab.waitForTimeout(400);
        // A post or a story has a size it must be; a phone's screen is sharper at twice its own.
        return png(await tab.screenshot({ type: "png", scale: box!.w >= 1000 ? "css" : "device" }));
      }
      if (o.selector) {
        // Something on a canvas is measured in its own frame at true size, not at whatever zoom the canvas opened with.
        const box = (await tab.evaluate(`(()=>{const e=document.querySelector(${J(o.selector)}),f=e&&e.closest("af-frame"),c=f&&f.closest("af-canvas");return c?c.alone([...c.querySelectorAll("af-frame")].indexOf(f)+1):null})()`).catch(() => null)) as { w: number; h: number } | null;
        if (box?.w) { await tab.setViewportSize({ width: side(box.w, 1), height: side(box.h, 1) }); await tab.waitForTimeout(400); }
      }
      if (o.selector) return png(await tab.locator(o.selector).first().screenshot({ type: "png", timeout: 5000 }).catch(() => fail(`Nothing on the page matches "${o.selector}".`)));
      // A poster is its sheet, not the desk it lies on.
      if (p.kind === "poster" && !o.width) { const s = await sheetSize(tab); if (s) { await tab.setViewportSize({ width: s.w, height: s.h }); await tab.waitForTimeout(400); return png(await tab.screenshot({ type: "png" })); } }
      return png(await tab.screenshot({ type: "png", fullPage: !deck && !exact }));
    }
    if (format === "pdf") {
      if (deck) { await tab.emulateMedia({ media: "print" }); return out("pdf", "application/pdf", await tab.pdf({ width: "1920px", height: "1080px", printBackground: true, preferCSSPageSize: true })); }
      await lay(tab);
      const pdf = await press(tab), seen = o.look ? await sheetsOf(ctxOf, pdf).catch(() => null) : null;
      return { ...out("pdf", "application/pdf", pdf), look: seen?.image, sheets: seen?.pages };
    }
    if (!deck) throw new Oops(422, "not_a_deck", "Only decks export to PowerPoint. This page has no <af-deck>.");
    // Each slide: a picture of it without its words, then the words on top as real, editable text.
    const Pptx = (await import("pptxgenjs")).default as any;
    const pres = new (Pptx.default ?? Pptx)();
    pres.defineLayout({ name: "wide", width: 13.333, height: 7.5 });
    pres.layout = "wide";
    pres.title = p.title;
    await tab.setViewportSize({ width: 1920, height: 1080 });
    for (let i = 0; i < Math.min(deck, 100); i++) {
      const got = (await tab.evaluate(`document.querySelector("af-deck").capture(${i})`)) as { texts: any[]; notes: string };
      const bg = await tab.screenshot({ type: "jpeg", quality: 90 });
      const slide = pres.addSlide();
      slide.background = { data: `image/jpeg;base64,${bg.toString("base64")}` };
      const k = 13.333 / 1920;
      for (const t of got.texts) slide.addText(t.runs.map((r: any) => ({ text: r.text, options: { bold: r.bold, italic: r.italic, color: r.color, breakLine: r.br } })), { x: t.x * k, y: t.y * k, w: Math.min(13.333 - t.x * k, t.w * k + 0.12), h: t.h * k, fontSize: Math.round(t.size * k * 72 * 10) / 10, fontFace: t.font, align: t.align, valign: "top", margin: 0, lineSpacingMultiple: Math.min(1.6, Math.max(0.7, t.leading / 1.2)), charSpacing: t.tracking * k * 72, fit: "none", wrap: t.lines > 1 });
      if (got.notes) slide.addNotes(got.notes);
    }
    return out("pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation", new Uint8Array(await pres.write({ outputType: "arraybuffer" })));
  });
}

/** Everything in one file: runtime, brand, fonts, images and starting data. Opens from a disk or any web host. */
async function standalone(p: Page, n: number): Promise<string> {
  const v = await getVersion(p.id, n);
  let html = await readText(v.files, "index.html");
  const dataUri = async (hash: string, type: string) => `data:${type.replace(/; /, ";")};base64,${(await getBlob(hash))!.toString("base64")}`;
  const asset = async (path: string) => { const a = await platform().asset(path); return a ? Buffer.from(a.body).toString("utf8").replace(/<\/script/gi, "<\\/script") : ""; };
  const inlineCss = async (css: string, dir = ""): Promise<string> => {
    let out = css;
    for (const m of new Set([...css.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)].map((x) => x[1]))) { const got = await local(m, dir); if (got) out = out.split(m).join(got); }
    for (const m of [...out.matchAll(/@import\s+url\(["']?(https:\/\/fonts\.googleapis\.com\/[^"')]+)["']?\);?/g)]) out = out.replace(m[0], await fonts(m[1]));
    return out;
  };
  async function local(ref: string, dir = ""): Promise<string | null> {
    if (/^(data:|https?:|blob:|#|mailto:|tel:|javascript:)/i.test(ref)) return null;
    const up = ref.match(/_blob\/([a-z0-9.]+)$/)?.[1];
    if (up) { const u = await one("select * from uploads where (id = ? and (page_id = ? or brand_id is not null)) or id = ?", [up, p.id, `${p.id}.${up}`]); return u ? dataUri(u.hash, u.type) : null; }
    const path = new URL(ref, `http://x/${dir}`).pathname.slice(1), f = v.files[decodeURIComponent(path)];
    return f ? dataUri(f.hash, f.type) : null;
  }
  const doc = parse(html, { sourceCodeLocationInfo: true });
  const swaps: [number, number, string][] = [], looks = new Set<string>();
  for (const el of walk(doc)) {
    const loc = el.sourceCodeLocation;
    if (!loc) continue;
    const src = attr(el, "src"), href = attr(el, "href"), worn = el.tagName === "af-frame" ? attr(el, "look") : null;
    if (worn) looks.add(worn);
    if (el.tagName === "script" && src) {
      const kit = src.match(/_kit\/([a-z]+)\.js$/)?.[1], file = v.files[src.replace(/^\.?\//, "")];
      const code = kit ? await asset(`assets/kit-${kit}.js`) : file ? (await getBlob(file.hash))!.toString("utf8").replace(/<\/script/gi, "<\\/script") : null;
      if (code !== null) swaps.push([loc.startOffset, loc.endOffset, attr(el, "type") === "module" || kit ? `<script type="module">${code}</script>` : `<script>${code}</script>`]);
      continue;
    }
    if (el.tagName === "link" && attr(el, "rel") === "stylesheet" && href) {
      const file = v.files[href.replace(/^\.?\//, "")];
      if (file) swaps.push([loc.startOffset, loc.endOffset, `<style>${await inlineCss((await getBlob(file.hash))!.toString("utf8"), href)}</style>`]);
      else if (/_look\/([a-z-]+)\.css$/.test(href)) { const css = await lookCss(href.match(/_look\/([a-z-]+)\.css$/)![1]); if (css) swaps.push([loc.startOffset, loc.endOffset, `<style>${await inlineCss(css)}</style>`]); }
      else if (/^https:\/\/fonts\.googleapis\.com\/css/.test(href)) swaps.push([loc.startOffset, loc.endOffset, `<style>${await fonts(href)}</style>`]);
      continue;
    }
    if (el.tagName === "style" && loc.startTag && loc.endTag) { const css = html.slice(loc.startTag.endOffset, loc.endTag.startOffset), done = await inlineCss(css); if (done !== css) swaps.push([loc.startTag.endOffset, loc.endTag.startOffset, done]); continue; }
    for (const a of ["src", "poster", ...(el.tagName === "image" || (el.tagName === "link" && /icon/.test(attr(el, "rel") ?? "")) ? ["href"] : [])]) {
      const val = attr(el, a), at = loc.attrs?.[a];
      const got = val && at ? await local(val) : null;
      if (got) swaps.push([at!.startOffset, at!.endOffset, `${a}="${got}"`]);
    }
  }
  for (const [a, b, s] of swaps.sort((x, y) => y[0] - x[0])) html = html.slice(0, a) + s + html.slice(b);

  const data: Record<string, unknown[]> = {};
  if (v.manifest.db) for (const [c, rule] of Object.entries(v.manifest.db)) { if (c === "*" || (rule.read && rule.read !== "viewer")) continue; const r = await hub(p.id).query({ id: "export", role: "viewer" }, { collection: c, limit: 1000 }); if (r.ok && r.value.length) data[c] = r.value; }
  const info = readPage(html);
  const frames = (await Promise.all([...looks].map(async (id) => { const css = await lookCss(id, true); return css ? `<style data-af-look="${id}">${await inlineCss(css)}</style>` : ""; }))).join("");
  const css = p.brand_id ? await inlineCss((await brandCss(p.brand_id)) ?? "") : "";
  // The data comes first: the runtime reads it as soon as it runs.
  const head = `${info.hasViewport ? "" : '<meta name="viewport" content="width=device-width, initial-scale=1">'}${Object.keys(data).length ? `<script type="application/json" id="artifactor-data">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>` : ""}<script data-mode="file"${tweakAttrs(v.manifest)} data-url="${escapeHtml(`${APP_URL}/a/${p.id}`)}" data-id="${p.id}" data-v="${n}"${info.usesClaude ? " data-claude" : ""}${v.manifest.theme && v.manifest.theme !== "auto" ? ` data-theme="${v.manifest.theme}"` : ""}>${await asset("assets/rt.js")}</script>${css ? `<style>${css}</style>` : ""}${tweakCss(v.manifest)}`;
  const out = html.slice(0, info.headAt) + (/<meta[^>]+charset/i.test(html) ? "" : '<meta charset="utf-8">') + (info.title ? "" : `<title>${escapeHtml(p.title)}</title>`) + head + frames + html.slice(info.headAt);
  return info.hasDoctype ? out : `<!doctype html>${out}`;
}
/** Google's stylesheet with its Latin font files folded in. If it can't be fetched, the link stays. */
async function fonts(url: string): Promise<string> {
  try {
    const css = await (await platform().outside(url.replace(/&amp;/g, "&"), { headers: { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140 Safari/537.36" }, signal: AbortSignal.timeout(8000) })).text();
    const faces = [...css.matchAll(/\/\*\s*([\w-]+)\s*\*\/\s*(@font-face\s*\{[^}]+\})/g)].filter((m) => /^latin(-ext)?$/.test(m[1])).map((m) => m[2]);
    return (await Promise.all((faces.length ? faces : [css]).map(async (f) => { const u = f.match(/url\((https:\/\/fonts\.gstatic\.com\/[^)]+)\)/)?.[1]; if (!u) return f; const r = await platform().outside(u, { signal: AbortSignal.timeout(8000) }); return f.replace(u, `data:font/woff2;base64,${Buffer.from(await r.arrayBuffer()).toString("base64")}`); }))).join("\n");
  } catch { return `@import url("${url}");`; }
}

/** The words and structure of a page, for reading or pasting elsewhere. */
export function markdown(html: string, title: string): string {
  const inline = (n: any): string => {
    if (n.nodeName === "#text") return n.value.replace(/\s+/g, " ");
    if (!isEl(n) || /^(script|style|svg|template|noscript|button|select)$/.test(n.tagName)) return "";
    const t = n.childNodes.map(inline).join("");
    if (!t.trim() && n.tagName !== "img" && n.tagName !== "br") return "";
    switch (n.tagName) { case "strong": case "b": return `**${t.trim()}**`; case "em": case "i": return `*${t.trim()}*`; case "code": return `\`${t}\``; case "a": return attr(n, "href") ? `[${t.trim()}](${attr(n, "href")})` : t; case "br": return "\n"; case "img": return attr(n, "alt") ? `![${attr(n, "alt")}](${attr(n, "src")?.startsWith("data:") ? "" : attr(n, "src")})` : ""; default: return t; }
  };
  const out: string[] = [];
  const block = (n: any, depth = 0) => {
    if (!isEl(n)) { if (n.nodeName === "#text" && n.value.trim()) out.push(n.value.trim().replace(/\s+/g, " ")); return; }
    const t = n.tagName, h = t.match(/^h([1-6])$/)?.[1];
    if (/^(script|style|svg|template|noscript|head|button|select|canvas)$/.test(t)) return;
    if (h) return void out.push(`${"#".repeat(Number(h))} ${inline(n).trim()}`);
    if (t === "hr") return void out.push("---");
    if (t === "pre") return void out.push("```\n" + textOf(n).trim() + "\n```");
    if (t === "ul" || t === "ol") { const items = n.childNodes.filter((c): c is any => isEl(c) && c.tagName === "li"); out.push(items.map((li, i) => `${"  ".repeat(depth)}${t === "ol" ? `${i + 1}.` : "-"} ${inline(li).trim()}`).join("\n")); return; }
    if (t === "table") { const rows = [...walk(n)].filter((r) => r.tagName === "tr").map((r) => r.childNodes.filter((c): c is any => isEl(c)).map((c) => inline(c).trim().replace(/\|/g, "\\|"))); if (rows.length) out.push([`| ${rows[0].join(" | ")} |`, `|${rows[0].map(() => " --- ").join("|")}|`, ...rows.slice(1).map((r) => `| ${r.join(" | ")} |`)].join("\n")); return; }
    if (t === "blockquote") return void out.push(inline(n).trim().split("\n").map((l) => `> ${l}`).join("\n"));
    if (t === "html" || t === "body" || n.childNodes.some((c: any) => isEl(c) && /^(div|section|article|main|header|footer|nav|aside|p|h\d|ul|ol|table|pre|figure|blockquote|form|dl|af-[a-z]+)$/.test(c.tagName))) { n.childNodes.forEach((c: any) => block(c, depth)); return; }
    const s = inline(n).trim();
    if (s) out.push(s);
  };
  parse(html).childNodes.forEach((c) => block(c));
  return (out[0]?.startsWith("# ") ? out : [`# ${title}`, ...out]).join("\n\n").replace(/\n{3,}/g, "\n\n") + "\n";
}
