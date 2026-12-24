import { parse, type DefaultTreeAdapterTypes as T } from "parse5";
import { z } from "zod";
import { Oops } from "./util.ts";

/**
 * What a page says about itself, in one block of JSON inside the page:
 *   <script type="application/json" id="artifactor"> { "db": {...}, "connect": [...], "tweaks": [...] } </script>
 * Nothing is declared anywhere else, so the page and its permissions can never drift apart.
 */
const Level = z.enum(["viewer", "contributor", "editor", "owner", "own", "author"]);
const Rule = z.strictObject({
  read: Level.optional(),
  write: Level.optional(),
  perPerson: z.boolean().optional(),
});
const Tweak = z.strictObject({
  var: z.string().regex(/^--[\w-]+$/).optional(),
  attr: z.string().regex(/^data-[\w-]+$/).optional(),
  type: z.enum(["color", "range", "select", "toggle"]).default("color"),
  label: z.string().max(60),
  min: z.number().optional(), max: z.number().optional(), step: z.number().optional(), unit: z.string().max(5).optional(),
  options: z.array(z.string().max(80)).max(20).optional(),
  /** What the page already shows. It only overrides the page once someone has changed it, which is when `set` appears. */
  value: z.union([z.string().max(200), z.number(), z.boolean()]).optional(),
  set: z.literal(true).optional(),
});
const Host = z.string().max(200).transform((s) => s.replace(/^https?:\/\//, "").replace(/\/.*$/, "").toLowerCase())
  .refine((h) => /^(\*\.)?([a-z0-9-]+\.)+[a-z]{2,}$/.test(h) && !/(^|\.)(localhost|local|internal|lan|home|corp|arpa)$/.test(h), "must be a public hostname such as api.open-meteo.com");
/** One thing a person's hand might do. Used by `look`, and by a page to say how its other screens are reached. */
export const Step = z.object({
  click: z.string().optional(), hover: z.string().optional(), type: z.object({ into: z.string(), text: z.string() }).optional(), press: z.string().optional().describe("A key, e.g. ArrowRight."), scroll: z.union([z.string(), z.number()]).optional(),
  drag: z.object({ from: z.string(), to: z.string().describe('A target, or pixels: "120,-40".') }).optional(), hold: z.string().optional().describe("Press and keep pressing. As the last step, it is still held in the picture."), for: z.number().optional().describe("How long to hold, in milliseconds."),
  reload: z.boolean().optional().describe("Load the page again, to check that what was entered is still there."), wait: z.number().optional().describe("Milliseconds."),
});
const SCREEN = 'should be JavaScript in a string, one step, or a list of either, e.g. [{"click": "Start"}, {"wait": 500}, "score = 90"]. A step is click, hover, type {into, text}, press, drag {from, to}, hold (with for), scroll, wait or reload';
const Method = z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]), Who = z.enum(["viewer", "contributor", "editor", "owner"]);
export const Manifest = z.strictObject({
  db: z.record(z.string().regex(/^(\*|[\w][\w\-./]{0,120})$/), Rule).optional(),
  connect: z.array(Host).max(12).optional(),
  tweaks: z.array(Tweak).max(24).optional(),
  ai: z.boolean().optional(),
  api: z.record(z.string().regex(/^[\w-]{1,60}$/), z.strictObject({
    url: z.string().url().startsWith("https://"),
    headers: z.record(z.string(), z.string().max(500)).optional(),
    methods: z.array(Method).optional(),
    /** Who may call it: one level for everything, or one per method. Like records, viewers read and contributors write unless it says otherwise. */
    role: z.union([Who, z.partialRecord(Method, Who)]).optional(),
    cache: z.number().min(0).max(86400).optional(),
    perMinute: z.number().min(1).max(600).optional(),
  })).optional(),
  spa: z.boolean().optional(),
  isolated: z.boolean().optional(),
  devices: z.array(z.enum(["camera", "microphone", "geolocation", "motion"])).optional(),
  theme: z.enum(["auto", "light", "dark"]).optional(),
  /** Screens the check should also see: a name, and the JavaScript or the steps that lead there. */
  screens: z.record(z.string().min(1).max(40), z.union([z.string().max(2000), Step.strict(), z.array(z.union([z.string().max(2000), Step.strict()])).max(12)])).refine((s) => Object.keys(s).length <= 6, "can name up to 6 screens").optional(),
});
export type Manifest = z.infer<typeof Manifest>;

export const MANIFEST_ID = "artifactor";
type El = T.Element;
export const isEl = (n: T.Node): n is El => "tagName" in n;
export const attr = (el: El, name: string) => el.attrs.find((a) => a.name === name)?.value;
export function* walk(node: T.Node): Generator<El> {
  if (isEl(node)) yield node;
  const kids = "content" in node ? (node as T.Template).content.childNodes : "childNodes" in node ? node.childNodes : [];
  for (const c of kids) yield* walk(c);
}
export const textOf = (n: T.Node): string => ("value" in n && n.nodeName === "#text" ? (n as T.TextNode).value : "childNodes" in n ? n.childNodes.map(textOf).join("") : "");

export interface PageInfo {
  title?: string; description?: string; manifest: Manifest; manifestSpan?: [number, number];
  headAt: number; hasViewport: boolean; hasDoctype: boolean; usesClaude: boolean; look?: string; kits: string[]; hosts: string[]; emoji: number;
}

export function readPage(html: string): PageInfo {
  const doc = parse(html, { sourceCodeLocationInfo: true });
  const info: PageInfo = { manifest: {}, headAt: 0, hasViewport: false, hasDoctype: /^\s*(<!--[\s\S]*?-->\s*)*<!doctype html/i.test(html), usesClaude: /\bclaude\s*(\?\.|\.)\s*(use|complete|hot)\b/.test(html), kits: [], hosts: [], emoji: 0 };
  const hosts = new Set<string>();
  const kits = new Set<string>();
  for (const el of walk(doc)) {
    const loc = el.sourceCodeLocation;
    const url = attr(el, "src") ?? (el.tagName === "link" ? attr(el, "href") : undefined);
    if (url && /^https?:\/\//i.test(url)) try { hosts.add(new URL(url).host); } catch {}
    const kit = url?.match(/^\/?_kit\/([a-z]+)\.js$/)?.[1];
    if (kit) kits.add(kit);
    info.look ??= url?.match(/^\/?_look\/([a-z-]+)\.css$/)?.[1];
    if (el.tagName === "head" && loc?.startTag) info.headAt = loc.startTag.endOffset;
    if (el.tagName === "title" && !info.title && el.namespaceURI.endsWith("xhtml")) info.title = textOf(el).trim().slice(0, 200) || undefined;
    if (el.tagName === "meta" && attr(el, "name") === "viewport") info.hasViewport = true;
    if (el.tagName === "meta" && attr(el, "name") === "description") info.description = attr(el, "content")?.slice(0, 400);
    if (el.tagName === "script" && attr(el, "id") === MANIFEST_ID) {
      const raw = textOf(el);
      if (loc?.startTag && loc.endTag) info.manifestSpan = [loc.startTag.endOffset, loc.endTag.startOffset];
      let json: unknown;
      try { json = JSON.parse(raw); } catch (e) { throw new Oops(422, "bad_manifest", `The page's <script id="${MANIFEST_ID}"> block isn't valid JSON: ${(e as Error).message}`); }
      const got = Manifest.safeParse(json);
      if (!got.success) throw new Oops(422, "bad_manifest", `The page's <script id="${MANIFEST_ID}"> block has a problem: ${[...new Set(got.error.issues.map((i) => (i.path[0] === "screens" && i.path[1] ? `screens.${String(i.path[1])} ${SCREEN}` : `${i.path.join(".") || "it"} ${i.message}`)))].join("; ")}`);
      info.manifest = got.data;
    }
  }
  if (!info.headAt) {
    // No <head> tag in the source: insert after <html>, else after the doctype, else at the start.
    info.headAt = html.match(/^[\s\S]*?<html[^>]*>/i)?.[0].length ?? html.match(/^\s*(<!--[\s\S]*?-->\s*)*<!doctype[^>]*>/i)?.[0].length ?? 0;
  }
  info.hosts = [...hosts];
  info.kits = [...kits];
  return info;
}

/**
 * Whether the markup has a password, one-time code or card number field. It reads what's written, not what runs:
 * a script can still add such a field, or ask in a plain one. It stops the ordinary case; reports handle the rest.
 */
export function asksSecrets(markup: string): boolean {
  for (const el of walk(parse(markup))) if (el.tagName === "input" && (/^\s*password\s*$/i.test(attr(el, "type") ?? "") || /cc-|one-time-code|password/i.test(attr(el, "autocomplete") ?? ""))) return true;
  return false;
}

/** Marks each element whose text sits directly in the source, so it can be edited in place and written back exactly. */
export function annotate(html: string): string {
  const doc = parse(html, { sourceCodeLocationInfo: true });
  const inserts: [number, string][] = [];
  const skip = new Set(["script", "style", "title", "head", "html", "body", "textarea", "select", "option", "noscript", "template", "svg"]);
  for (const el of walk(doc)) {
    const loc = el.sourceCodeLocation;
    if (!loc?.startTag || !loc.endTag || skip.has(el.tagName)) continue;
    const texty = el.childNodes.some((n) => n.nodeName === "#text" && (n as T.TextNode).value.trim());
    if (!texty) continue;
    const nameEnd = loc.startTag.startOffset + 1 + (html.slice(loc.startTag.startOffset + 1).match(/^[^\s/>]+/)?.[0].length ?? 0);
    inserts.push([nameEnd, ` data-af-src="${loc.startTag.endOffset}-${loc.endTag.startOffset}"`]);
  }
  let out = "", at = 0;
  for (const [pos, s] of inserts.sort((a, b) => a[0] - b[0])) { out += html.slice(at, pos) + s; at = pos; }
  return out + html.slice(at);
}
