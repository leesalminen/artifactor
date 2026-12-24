import { z } from "zod";
import { mayMake, type User } from "./auth.ts";
import { contrast, distance, parseColor, toHex, type Rgb } from "./color.ts";
import { getBlob, keep as store, release } from "./blobs.ts";
import { LIMITS } from "./config.ts";
import { batch, J, one, platform, q } from "./platform.ts";
import { COLOR_TOKENS, complete, counterpart, declare, SERIES, themed, type ColorToken, type Palette } from "./tokens.ts";
import { limit, newId, notFound, Oops, sha256 } from "./util.ts";

/** A brand is data: a few colours, two or three fonts, some shape, and words. Everything a page needs is compiled from it. */
const Color = z.string().max(80).refine((s) => !!parseColor(s), "isn't a colour I can read (use hex, rgb, hsl or oklch)").transform((s) => toHex(parseColor(s)!));
const Colors = z.partialRecord(z.enum([...COLOR_TOKENS, ...SERIES]), Color);
const Font = z.object({
  family: z.string().min(1).max(80).regex(/^[\w \-.&']+$/, "has characters a font name can't have"),
  /** The Google Fonts query that loads it, found when the brand is saved. */
  google: z.string().max(200).optional(),
  files: z.array(z.object({ id: z.string().max(60), weight: z.string().regex(/^[\d ]{1,9}$/).default("400"), style: z.enum(["normal", "italic"]).default("normal") })).max(12).optional(),
  fallback: z.string().max(120).regex(/^[\w \-,"']*$/).optional(),
});
export const BrandSpec = z.object({
  light: Colors.default({}),
  dark: Colors.default({}),
  fonts: z.object({ display: Font.optional(), body: Font.optional(), mono: Font.optional() }).default({}),
  shape: z.object({
    radius: z.number().min(0).max(40).default(8),
    button: z.number().min(0).max(999).default(8),
    border: z.enum(["none", "hairline", "bold"]).default("hairline"),
    weight: z.number().min(100).max(1000).default(700),
    tracking: z.number().min(-0.1).max(0.3).default(-0.02),
    caps: z.boolean().default(false),
  }).default({ radius: 8, button: 8, border: "hairline", weight: 700, tracking: -0.02, caps: false }),
  named: z.array(z.object({ name: z.string().regex(/^[\w-]{1,60}$/), value: z.string().max(200).regex(/^[^;{}<>]*$/), usage: z.string().max(200).optional() })).max(200).default([]),
  logo: z.string().max(60).optional(),
  logoDark: z.string().max(60).optional(),
  /** The colour the logo sits on where it comes from: a header, or the page. */
  logoPlate: Color.optional(),
  /** The themes whose page colour would swallow part of the logo. */
  logoLost: z.array(z.enum(["light", "dark"])).default([]),
  logoRatio: z.number().min(0.1).max(30).optional(),
  /** A picture of the website the brand was read from, for agents to look at. */
  look: z.string().max(60).optional(),
  voice: z.string().max(2000).default(""),
  rules: z.array(z.string().max(300)).max(40).default([]),
  avoid: z.array(z.string().max(300)).max(40).default([]),
  source: z.string().max(300).optional(),
  /** What a page in this brand opens in. A company whose site is only ever dark has dark pages, until a reader chooses otherwise. */
  theme: z.enum(["auto", "light", "dark"]).default("auto"),
});
export type BrandSpec = z.infer<typeof BrandSpec>;
export interface Brand { id: string; owner_id: string; name: string; rev: number; spec: BrandSpec; is_default: number; made: number; changed: number }

const parse = (r: any): Brand => ({ ...r, spec: JSON.parse(r.spec) });
export const listBrands = async (u: User) => (await q("select * from brands where owner_id = ? order by is_default desc, changed desc", [u.id])).map(parse);
export async function getBrand(u: User, ref: string): Promise<Brand> {
  const r = await one("select * from brands where owner_id = ? and (id = ? or lower(name) = lower(?)) limit 1", [u.id, ref, ref]);
  if (!r) throw notFound(`The brand "${ref}"`);
  return parse(r);
}
export const brandById = async (id: string): Promise<Brand | null> => { const r = await one("select * from brands where id = ?", [id]); return r ? parse(r) : null; };

async function mayAdd(u: User) {
  mayMake(u);
  if (u.guest && (await one<{ n: number }>("select count(*) n from brands where owner_id = ?", [u.id]))!.n >= LIMITS.guestPages) throw new Oops(402, "guest_limit", `A guest workspace holds ${LIMITS.guestPages} brands. Sign in with an email to keep going; everything here comes with you.`);
}
export async function saveBrand(u: User, input: { id?: string; name?: string; spec?: unknown; isDefault?: boolean }): Promise<Brand> {
  const now = Date.now();
  let id = input.id;
  limit(`brand:${u.id}`, 60, 120);
  if (!id) await mayAdd(u);
  if (input.spec !== undefined) {
    const got = BrandSpec.safeParse(input.spec);
    if (!got.success) throw new Oops(422, "bad_brand", got.error.issues.map((i) => `${i.path.join(".") || "The brand"}: ${i.message}`).join("; "));
    const spec = got.data;
    for (const f of Object.values(spec.fonts)) if (f && !f.files?.length) f.google = await googleFont(f.family);
    if (id) {
      const cur = await getBrand(u, id);
      id = cur.id;
      if (J(cur.spec) !== J(spec)) await batch([
        ["update brands set spec = ?, rev = rev + 1, changed = ? where id = ?", [J(spec), now, id]],
        ["insert into brand_revs (brand_id, rev, spec, made) values (?, ?, ?, ?)", [id, cur.rev + 1, J(spec), now]],
      ]);
    } else {
      id = newId(12);
      const first = !(await one("select 1 from brands where owner_id = ?", [u.id]));
      await batch([
        ["insert into brands (id, owner_id, name, spec, is_default, made, changed) values (?,?,?,?,?,?,?)", [id, u.id, (input.name ?? "My brand").slice(0, 80), J(spec), Number(!!input.isDefault || (first && input.isDefault === undefined)), now, now]],
        ["insert into brand_revs (brand_id, rev, spec, made) values (?, 1, ?, ?)", [id, J(spec), now]],
      ]);
    }
  }
  if (!id) throw new Oops(400, "no_brand", "Say which brand, or send a spec for a new one.");
  const b = await getBrand(u, id);
  if (input.name) await q("update brands set name = ?, changed = ? where id = ?", [input.name.slice(0, 80), now, b.id]);
  if (input.isDefault !== undefined) await batch([...(input.isDefault ? [["update brands set is_default = 0 where owner_id = ?", [u.id]] as [string, any[]]] : []), ["update brands set is_default = ? where id = ?", [Number(input.isDefault), b.id]]]);
  return getBrand(u, b.id);
}
export async function deleteBrand(u: User, ref: string) {
  const b = await getBrand(u, ref);
  await batch([["update pages set brand_id = null where brand_id = ?", [b.id]], ["delete from brand_revs where brand_id = ?", [b.id]], ["delete from uploads where brand_id = ?", [b.id]], ["delete from brands where id = ?", [b.id]]]);
  await release(`brand:${b.id}`);
}

// ---- Fonts --------------------------------------------------------------------------------------

const known = new Map<string, string | undefined>();
/** The richest set of weights Google Fonts will serve for a family, or undefined if it doesn't have it. */
export async function googleFont(family: string): Promise<string | undefined> {
  if (known.has(family)) return known.get(family);
  const name = encodeURIComponent(family).replace(/%20/g, "+");
  const tries = [":ital,wght@0,100..900;1,100..900", ":wght@100..900", ":wght@200..900", ":wght@200..800", ":wght@300..900", ":wght@300..800", ":wght@300..700", ":wght@400..900", ":wght@400..800", ":wght@400..700", ":wght@400;500;600;700", ":wght@400;500;700", ":wght@400;700", ""];
  try {
    const plain = await fetch(`https://fonts.googleapis.com/css2?family=${name}`, { signal: AbortSignal.timeout(5000) });
    await plain.body?.cancel();
    if (!plain.ok) { known.set(family, undefined); return; }
    const got = await Promise.all(tries.map(async (t) => { const r = await fetch(`https://fonts.googleapis.com/css2?family=${name}${t}`, { signal: AbortSignal.timeout(6000) }); await r.body?.cancel(); return r.ok; }));
    const best = `family=${name}${tries[got.indexOf(true)] ?? ""}`;
    known.set(family, best);
    return best;
  } catch { return undefined; } // Offline: not remembered, so a later save tries again.
}

const GENERIC = { display: "ui-sans-serif, system-ui, sans-serif", body: "ui-sans-serif, system-ui, sans-serif", mono: "ui-monospace, SFMono-Regular, Menlo, monospace" };
const stack = (f: z.infer<typeof Font> | undefined, kind: keyof typeof GENERIC) => (f ? `"${f.family}", ${f.fallback ?? GENERIC[kind]}` : GENERIC[kind]);

// ---- Compiling ----------------------------------------------------------------------------------

export function palettes(spec: BrandSpec): { light: Palette; dark: Palette } {
  const hasLight = Object.keys(spec.light).length > 0, hasDark = Object.keys(spec.dark).length > 0;
  const light = hasLight || !hasDark ? spec.light : counterpart(spec.dark, "light");
  const dark = { ...counterpart(light, "dark", spec.named.find((n) => n.name === "band")?.value), ...spec.dark };
  return { light: complete(light, "light"), dark: complete(dark, "dark") };
}

/** A logo made for a coloured header keeps that colour under it wherever the page is a different one. */
const s0 = (spec: BrandSpec) => {
  if (!spec.logo || !spec.logoPlate) return "";
  // Where the page already has the plate's colour, a plate would only push the logo out of line.
  const both = palettes(spec), lost = spec.logoLost.filter((t) => (t === "light" || !spec.logoDark) && contrast(parseColor(spec.logoPlate!) ?? [0, 0, 0], parseColor(both[t].bg)!) > 1.08);
  const plate = (at: string) => `${at} .af-logo:not([data-bare]){padding:.6rem .9rem;border-radius:min(var(--radius),12px);background-color:${spec.logoPlate}}`;
  return lost.map((t) => `${plate(`:root[data-theme=${t}]`)}@media(prefers-color-scheme:${t}){${plate(`:root:not([data-theme=${t === "light" ? "dark" : "light"}])`)}}`).join("");
};
export function compile(spec: BrandSpec): string {
  const { light, dark } = palettes(spec);
  const google = [...new Set(Object.values(spec.fonts).map((f) => f?.google).filter(Boolean))];
  const faces = Object.values(spec.fonts).flatMap((f) => (f?.files ?? []).map((x) => `@font-face{font-family:"${f!.family}";src:url("/_blob/${x.id}");font-weight:${x.weight};font-style:${x.style};font-display:swap}`));
  const s = spec.shape, line = s.border === "none" ? "0" : s.border === "bold" ? "2px" : "1px";
  const display = spec.fonts.display ?? spec.fonts.body;
  const own = [
    `--font-display:${stack(display, "display")}`, `--font-body:${stack(spec.fonts.body ?? spec.fonts.display, "body")}`, `--font-mono:${stack(spec.fonts.mono, "mono")}`,
    `--radius:${s.radius}px`, `--radius-button:${s.button}px`, `--border:${line}`, `--display-weight:${s.weight}`, `--display-tracking:${s.tracking}em`,
    ...spec.named.map((n) => `--${n.name}:${n.value}`),
    ...(spec.logo ? [`--logo:url("/_blob/${spec.logo}")`] : []), ...(spec.logoRatio ? [`--logo-ratio:${spec.logoRatio}`] : []),
  ].join(";");
  const band = spec.named.some((n) => n.name === "band");
  const darkLogo = spec.logoDark ? `;--logo:url("/_blob/${spec.logoDark}")` : "";
  return `${google.length ? `@import url("https://fonts.googleapis.com/css2?${google.join("&")}&display=swap");\n` : ""}${faces.join("\n")}
/* Tokens. Doubled :root so the brand wins over a page's own fallback values. */
${themed(`${declare(light)};${band ? "" : `--band:${light.ink};--on-band:${light.bg};`}${own}`, `${declare(dark)}${band ? `;${spec.named.filter((n) => /^(on-)?band$/.test(n.name)).map((n) => `--${n.name}:${n.value}`).join(";")}` : `;--band:color-mix(in oklab,${dark.bg},${dark.ink} 10%);--on-band:${dark.ink}`}${darkLogo}`, ":root:root")}
/* Defaults and components, in a layer so any page rule wins. */
@layer af-brand{
${parts(s.caps)}
${s0(spec)}
}
`;
}
/** What every branded page starts with, and every page that links a look. */
export const parts = (caps = false) => `body{margin:0;background:var(--bg);color:var(--ink);font-family:var(--font-body)}
h1,h2,h3{font-family:var(--font-display);font-weight:var(--display-weight);letter-spacing:var(--display-tracking);text-wrap:balance${caps ? ";text-transform:uppercase" : ""}}
a{color:var(--accent-ink)}
.af-btn{display:inline-flex;align-items:center;justify-content:center;gap:.5em;min-height:44px;padding:.6em 1.25em;border:max(var(--border),1px) solid var(--accent);border-radius:var(--radius-button);background:var(--accent);color:var(--on-accent);font:600 1rem/1.2 var(--font-body);text-decoration:none;cursor:pointer;transition:background .15s,color .15s}
.af-btn:hover{background:color-mix(in oklab,var(--accent) 88%,var(--ink))}
.af-btn:focus-visible,.af-field:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.af-btn[data-quiet]{background:transparent;color:var(--ink);border-color:var(--line)}
.af-btn[data-quiet]:hover{background:color-mix(in oklab,var(--ink) 6%,transparent)}
.af-card{background:var(--surface);border:var(--border) solid var(--line);border-radius:var(--radius);padding:1.5rem}
.af-field{width:100%;min-height:44px;padding:.6em .8em;border:max(var(--border),1px) solid var(--line);border-radius:min(var(--radius),12px);background:var(--surface);color:var(--ink);font:inherit}
.af-tag{display:inline-block;padding:.2em .6em;border-radius:min(var(--radius),6px);background:color-mix(in oklab,var(--accent) 12%,var(--bg));font-size:.875rem;font-weight:600}
.af-logo{display:inline-block;box-sizing:content-box!important;height:2.25rem;width:fit-content;flex:none;aspect-ratio:var(--logo-ratio,4);background:var(--logo,none) left center/contain no-repeat content-box border-box;vertical-align:middle}`;
export async function brandCss(id: string, rev?: number): Promise<string | null> {
  const r = rev ? await one<{ spec: string }>("select spec from brand_revs where brand_id = ? and rev = ?", [id, rev]) : await one<{ spec: string }>("select spec from brands where id = ?", [id]);
  return r ? compile(JSON.parse(r.spec)) : null;
}

/** What an agent needs to know to work in this brand. */
export function contract(b: Brand): string {
  const { light, dark } = palettes(b.spec), s = b.spec;
  const row = (k: ColorToken, use: string) => `--${k}  ${light[k]} / ${dark[k]}  ${use}`;
  const font = (k: "display" | "body" | "mono") => { const f = s.fonts[k]; return f ? `--font-${k}  ${f.family}${f.google || f.files?.length ? "" : " (not a font this server can load, so a plain fallback shows: look at the picture and set the closest Google font with changes, or ask for the font files)"}` : ""; };
  return [
    `# ${b.name}`,
    "This brand is linked into the page for you, and it updates everywhere when the owner changes it. Don't copy its values: use the tokens. Don't define :root colours of your own and don't load other fonts.",
    "", `Colours (light / dark${s.theme === "auto" ? ", switched automatically" : `; pages open in ${s.theme}, like their site, and a reader can switch`}):`,
    row("bg", "page background"), row("surface", "cards, panels, inputs"), row("ink", "text"), row("muted", "secondary text"), row("line", "borders and rules"),
    row("accent", "the one action or emphasis colour"), row("on-accent", "text on accent"), row("accent-ink", "the accent when it is text or a thin line"), row("accent-2", "a second voice, sparingly"), row("good", "status only"), row("warn", "status only"), row("bad", "status only"),
    `--c1 to --c8  data series, in this order: ${SERIES.map((k) => light[k]).join(" ")}`,
    ...(s.named.length ? ["", "Also available:", ...s.named.map((n) => `--${n.name}  ${n.value}${n.usage ? `  ${n.usage}` : ""}`)] : []),
    "", "Type:", font("display"), font("body"), font("mono"),
    `Display weight var(--display-weight) (${s.shape.weight}), tracking var(--display-tracking)${s.shape.caps ? ", set in capitals" : ""}.`,
    `Corners: var(--radius) (${s.shape.radius}px); buttons var(--radius-button) (${s.shape.button >= 100 ? "fully round" : `${s.shape.button}px`}). Borders: ${s.shape.border}.`,
    "", "Ready-made: .af-btn (add data-quiet for the secondary), .af-card, .af-field, .af-tag" + (s.logo ? ', and .af-logo, which shows the logo in the right version for the theme (give it aria-label and role="img"; set height to size it, 36px unless you say).' : "."),
    ...(s.voice ? ["", `Voice: ${s.voice}`] : []),
    ...(s.rules.length ? ["", "Always:", ...s.rules.map((r) => `- ${r}`)] : []),
    ...(s.avoid.length ? ["", "Never:", ...s.avoid.map((r) => `- ${r}`)] : []),
  ].filter((l, i, a) => l !== "" || a[i - 1] !== "").join("\n");
}

/** Colours seen on a rendered page that the brand doesn't have, by how much of the page they cover. */
export function offBrand(spec: BrandSpec, seen: { color: string; share: number; what: string }[]) {
  const { light, dark } = palettes(spec);
  const have = [light, dark].flatMap((p) => Object.values(p)).concat(spec.named.map((n) => n.value)).map(parseColor).filter(Boolean) as Rgb[];
  return seen.filter(({ color }) => {
    const c = parseColor(color);
    if (!c) return false;
    if (have.some((h) => distance(h, c) < 0.045)) return false;
    // Tints between two brand colours are fine: hover states, washes, soft lines.
    for (const p of [light, dark]) for (const a of ["accent", "ink", "accent-2", "good", "warn", "bad", "c1", "c2", "c3", "c4", "c5", "c6"] as const) for (const b of ["bg", "surface", "ink"] as const) if (between(parseColor(p[a])!, parseColor(p[b])!, c)) return false;
    return true;
  });
}
function between(a: Rgb, b: Rgb, c: Rgb) {
  const ab = a.map((v, i) => b[i] - v), len = ab.reduce((n, v) => n + v * v, 0);
  if (!len) return false;
  const t = Math.min(1, Math.max(0, a.reduce((n, v, i) => n + (c[i] - v) * ab[i], 0) / len));
  return distance(a.map((v, i) => v + ab[i] * t) as Rgb, c) < 0.04;
}

/** Problems worth telling a brand's owner about. */
export function brandNotes(spec: BrandSpec): string[] {
  const out: string[] = [];
  for (const [name, p] of Object.entries(palettes(spec))) {
    const at = (k: ColorToken) => parseColor(p[k])!;
    const pair = (a: ColorToken, b: ColorToken, min: number, say: string) => { const r = contrast(at(a), at(b)); if (r < min) out.push(`In the ${name} theme, ${say} (${r.toFixed(1)}:1, ${min}:1 needed).`); };
    pair("ink", "bg", 4.5, "text is hard to read on the background");
    pair("muted", "bg", 4.5, "secondary text is hard to read on the background");
    pair("on-accent", "accent", 4.5, "text on the accent colour is hard to read");
  }
  for (const [k, f] of Object.entries(spec.fonts)) if (f && !f.google && !f.files?.length) out.push(`${f.family} (${k}) isn't on Google Fonts. Upload its files, or pages will show a fallback.`);
  return out;
}

// ---- Reading other people's formats ---------------------------------------------------------------

const ALIASES: [ColorToken, RegExp][] = [
  ["accent-ink", /^(accent-ink|(link|accent|primary|brand)-?text|text-(accent|link|brand|primary-accent))$/],
  ["on-accent", /^(on-?(accent|primary|brand)|(accent|primary|brand)-(foreground|fg|text|contrast|content))$/],
  ["bg", /^(bg|background|canvas|paper|page|base|body-bg|surface-0|bg-(primary|default|base|page)|(background|bg)-?(default|primary|page|0))$/],
  ["surface", /^(surface|card|panel|surface-?(1|default|primary|raised)|bg-(secondary|elevated|surface|card)|background-secondary|popover)$/],
  ["muted", /^(muted-?(foreground|fg|text)|muted|(text|fg|ink|foreground)-?(muted|secondary|subtle|2|soft)|secondary-text)$/],
  ["ink", /^(ink|text|fg|foreground|body|(text|fg)-?(primary|default|base|1)|body-text|copy|on-(bg|background|surface))$/],
  ["line", /^(line|border|divider|rule|hairline|stroke|outline|border-?(default|primary|subtle|base))$/],
  ["accent", /^(accent|primary|brand|(accent|primary|brand)-?(500|600|default|base|main)|action|link|cta)$/],
  ["accent-2", /^(accent-?2|secondary|tertiary|accent-secondary|secondary-?(500|600|default))$/],
  ["good", /^(good|success|positive|ok|green|success-?(500|600|default))$/],
  ["warn", /^(warn|warning|caution|amber|warning-?(500|600|default))$/],
  ["bad", /^(bad|danger|error|destructive|negative|critical|(danger|error)-?(500|600|default))$/],
];
const slug = (s: string) => s.replace(/^--/, "").replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase().replace(/^(color|colors|colour|sys-color|ds|theme)[-./]/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const hslish = (v: string) => (/^[\d.]+(deg)?\s+[\d.]+%\s+[\d.]+%$/.test(v.trim()) ? `hsl(${v.trim()})` : v);

/** Accepts design tokens in the forms people have them: CSS variables, W3C tokens JSON, or a {color:{tokens:[…]}} file. */
export function readTokens(text: string): BrandSpec {
  const light: [string, string, string?][] = [], dark: [string, string][] = [];
  const fonts: Record<string, string> = {};
  let radius: number | undefined, button: number | undefined, weight: number | undefined, tracking: number | undefined;
  const take = (name: string, value: string, theme: "light" | "dark", usage?: string) => {
    const n = slug(name), v = hslish(String(value).trim());
    if (/font|typeface|family/.test(n) && /[a-z]/i.test(v) && !/\d(px|rem|em)|^\d/.test(v)) { fonts[/mono|code/.test(n) ? "mono" : /display|head|title|serif/.test(n) ? "display" : "body"] ??= v.split(",")[0].replace(/["']/g, "").trim(); return; }
    if (/(display|heading|title)-weight$/.test(n)) { const w = Number(v); if (w >= 100 && w <= 1000) weight ??= w; return; }
    if (/(display|heading|title)-(tracking|letter-spacing)$/.test(n)) { const m = v.match(/^(-?[\d.]+)em$/); if (m) tracking ??= Number(m[1]); return; }
    if (/^(radius-(button|btn|control)|(button|btn)-radius)$/.test(n)) { const m = v.match(/^([\d.]+)(px|rem)?$/); if (m) button ??= Math.min(999, Number(m[1]) * (m[2] === "rem" ? 16 : 1)); return; }
    if (/^(radius|border-radius|rounded)(-?(md|default|base|m|lg|card))?$/.test(n)) { const m = v.match(/^([\d.]+)(px|rem)?$/); if (m) radius ??= Number(m[1]) * (m[2] === "rem" ? 16 : 1); return; }
    if (parseColor(v)) (theme === "dark" ? dark : light).push([n, toHex(parseColor(v)!), usage]);
  };
  let json: any;
  try { json = JSON.parse(text); } catch {}
  if (json && typeof json === "object") {
    const raw: Record<string, unknown> = {};
    const deref = (v: unknown): unknown => { const m = typeof v === "string" && v.match(/^\{(.+)\}$/); return m ? deref(raw[m[1]]) : v; };
    const visit = (o: any, path: string[], each: (p: string[], v: any, o: any) => void) => {
      if (!o || typeof o !== "object") return;
      if ("$value" in o || ("value" in o && typeof o.value !== "object")) return each(path, o.$value ?? o.value, o);
      for (const [k, v] of Object.entries(o)) if (!k.startsWith("$")) typeof v === "object" ? visit(v, [...path, k], each) : each([...path, k], v, {});
    };
    if (Array.isArray(json.color?.tokens)) {
      for (const t of json.color.tokens) {
        const v = t.value ?? t.values;
        if (typeof v === "string") take(t.name, v, "light", t.usage);
        else if (v && typeof v === "object") { const e = Object.entries(v) as [string, string][]; take(t.name, (v as any).light ?? e[0]?.[1], "light", t.usage); const d = e.find(([k]) => /dark|night/i.test(k)); if (d) take(t.name, d[1], "dark"); }
      }
      visit({ type: json.type, radius: json.radius }, [], (p, v) => take(p.join("-"), v, "light"));
    } else {
      visit(json, [], (p, v) => (raw[p.join(".")] = v));
      visit(json, [], (p, v, o) => {
        const isDark = p.some((s) => /^(dark|night)$/i.test(s)), name = p.filter((s) => !/^(light|dark|night|day|color|colors)$/i.test(s)).join("-");
        let val: any = deref(v);
        if (Array.isArray(val)) val = val[0];
        if (val && typeof val === "object" && "components" in val) val = val.hex ?? `rgb(${val.components.map((x: number) => Math.round(x * 255)).join(" ")})`;
        if (typeof val === "string" || typeof val === "number") take(name, String(val), isDark ? "dark" : "light", o.$description);
      });
    }
  } else {
    let css = text.replace(/\/\*[\s\S]*?\*\//g, "");
    // In a whole stylesheet, only what's set for the page as a whole is a token; the rest are a part's own workings.
    const root = /(^|[\s,}(])(:root|html|@theme|:host)[^{}]*\{[^{}]*--[\w-]+\s*:/;
    if (root.test(css)) css = css.replace(/([^{}]*)\{([^{}]*)\}/g, (all, sel: string) => (/(:root|html|body|@theme|:host|\.dark|\.light|\[data-(theme|mode))/.test(sel) || !/--[\w-]+\s*:/.test(all) ? all : ""));
    const darkParts: string[] = [];
    const rest = css.replace(/@media[^{]*prefers-color-scheme:\s*dark[^{]*\{([\s\S]*?\})\s*\}/g, (_, b) => (darkParts.push(b), "")).replace(/[^{}]*(\.dark|\[data-theme=["']?dark["']?\])[^{}]*\{([^}]*)\}/g, (_, _s, b) => (darkParts.push(b), ""));
    const vars = (src: string) => [...src.matchAll(/--([\w-]+)\s*:\s*([^;}]+)/g)].map((m) => [m[1], m[2].trim()] as const);
    const all = new Map(vars(rest)), inDark = new Map([...all, ...vars(darkParts.join("\n"))]);
    const res = (v: string, from: Map<string, string>, depth = 0): string => (depth > 6 ? v : v.replace(/var\(\s*--([\w-]+)\s*(?:,[^)]*)?\)/g, (w, n) => (from.has(n) ? res(from.get(n)!, from, depth + 1) : w)));
    for (const [k, v] of all) take(k, res(v, all), "light");
    for (const [k] of vars(darkParts.join("\n"))) take(k, res(inDark.get(k)!, inDark), "dark");
  }
  if (!light.length && !dark.length) throw new Oops(422, "no_tokens", "I couldn't find any colours in that. Paste CSS variables, a design tokens JSON file, or give a website address.");
  const map = (list: [string, string, string?][]) => {
    const out: Partial<Palette> = {};
    for (const [token, re] of ALIASES) { const hit = list.find(([n]) => re.test(n)); if (hit) out[token] = hit[1]; }
    list.filter(([n]) => /^(chart|series|data|viz|c)-?\d+$/.test(n)).slice(0, 8).forEach(([, v], i) => (out[SERIES[i]] = v));
    return out;
  };
  const l = map(light), d = map(dark);
  if (!l.accent && !d.accent) { // Nothing is called primary: take the most colourful one.
    const vivid = light.map((x) => ({ x, c: parseColor(x[1])! })).sort((a, b) => spread(b.c) - spread(a.c))[0];
    if (vivid) l.accent = vivid.x[1];
  }
  const used = new Set([...COLOR_TOKENS, ...SERIES] as string[]);
  const seen = new Set<string>();
  const named = light.filter(([n]) => !used.has(n) && !seen.has(n) && seen.add(n)).slice(0, 80).map(([name, value, usage]) => ({ name, value, ...(usage ? { usage: usage.slice(0, 200) } : {}) }));
  const face = (k: string) => (fonts[k] && !/^(system-ui|ui-|sans-serif|serif|monospace|inherit|-apple)/.test(fonts[k]) && /^[\w \-.&']+$/.test(fonts[k]) ? { family: fonts[k] } : undefined);
  return BrandSpec.parse({ light: l, dark: d, named, fonts: { display: face("display"), body: face("body"), mono: face("mono") }, ...(radius !== undefined || button !== undefined || weight || tracking !== undefined ? { shape: { ...(radius !== undefined ? { radius: Math.min(40, radius), button: Math.min(40, radius) } : {}), ...(button !== undefined ? { button } : {}), ...(weight ? { weight } : {}), ...(tracking !== undefined ? { tracking: Math.max(-0.1, Math.min(0.3, tracking)) } : {}) } } : {}) });
}
const spread = (c: Rgb) => Math.max(...c) - Math.min(...c);

// ---- Reading a website ----------------------------------------------------------------------------

export interface Site { name: string; words: string; spec: BrandSpec; look?: Buffer; logo?: { png: Buffer; ratio: number; lost: ("light" | "dark")[] } }
/** Opens the site in a real browser and reads what it actually looks like: colours, type, shape, its logo, and a picture. */
export async function readSite(address: string): Promise<Site> {
  let url: URL;
  try { url = new URL(/^https?:\/\//.test(address) ? address : `https://${address}`); } catch { throw new Oops(400, "bad_url", "That isn't a web address."); }
  if (!(await platform().publicHost(url.hostname))) throw new Oops(403, "private_host", "That address isn't on the public internet.");
  const br = await platform().browser();
  if (!br) throw new Oops(503, "no_browser", "This server has no browser, so it can't read a website. Paste the brand's CSS variables or tokens instead.");
  const ctx = await br.browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "light", userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140 Safari/537.36" });
  try {
    if (br.local) await ctx.route("**/*", async (r) => { try { const u = new URL(r.request().url()); return /^(data|blob):/.test(u.protocol) || (await platform().publicHost(u.hostname)) ? r.continue() : r.abort(); } catch { return r.abort(); } });
    const page = await ctx.newPage();
    const probe = Buffer.from((await platform().asset("assets/audit.js"))!.body).toString("utf8");
    await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => { throw new Oops(502, "unreachable", `${url.hostname} didn't load.`); });
    await page.waitForLoadState("networkidle", { timeout: 6000 }).catch(() => {});
    const read = async () => (await page.evaluate(`${probe};__af.brand()`)) as any;
    const a = await read();
    const words = (await page.evaluate(`(() => { const out = [], had = new Set(); for (const e of document.querySelectorAll("h1,h2,h3,p,li,blockquote")) { const r = e.getBoundingClientRect(), t = (e.innerText || "").trim().replace(/\\s+/g, " "); if (!r.width || !r.height || t.length < (/^H/.test(e.tagName) ? 3 : 40) || had.has(t) || e.closest("nav,footer,[aria-hidden=true],[class*=cookie i]")) continue; had.add(t); out.push((/^H/.test(e.tagName) ? "## " : "") + t.slice(0, 280)); if (out.length >= 26 || out.join("").length > 2600) break; } return out.join("\\n"); })()`).catch(() => "")) as string;
    const look = await page.screenshot({ type: "jpeg", quality: 72, animations: "disabled", timeout: 8000 }).catch(() => undefined);
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(400);
    const b = await read();
    const dark = b.bg !== a.bg && parseColor(b.bg) && contrast(parseColor(b.bg)!, [1, 1, 1]) > 7 ? b : null;
    const pick = (r: any): Partial<Palette> => JSON.parse(J({ bg: r.bg, ink: r.ink, accent: r.accent, "on-accent": r.onAccent, "accent-2": r.accent2, muted: r.muted, line: r.line }));
    const startsDark = contrast(parseColor(a.bg) ?? [1, 1, 1], [1, 1, 1]) > 7;
    const font = (f: string | null) => (f && /^[\w \-.&']+$/.test(f) ? { family: f } : undefined);
    // Last, because it hides everything else: the logo alone, on nothing, three times its size.
    await page.emulateMedia({ colorScheme: startsDark ? "dark" : "light" });
    const logo = a.logo ? await cutOut(page) : undefined;
    const named = [...(a.band ? [{ name: "band", value: a.band, usage: "the big colour of the site's header, hero or footer: use it for one full-width band or a full-bleed opening" }, { name: "on-band", value: a.onBand, usage: "text on --band" }] : []), ...a.vars.filter(([n]: string[]) => /^[\w-]{1,60}$/.test(n) && ![...COLOR_TOKENS, ...SERIES, "band", "on-band", "radius", "logo"].includes(n as any)).map(([name, value]: string[]) => ({ name, value, usage: "the site's own name for it" }))];
    const spec = BrandSpec.parse({
      light: startsDark ? {} : pick(a), dark: startsDark ? pick(a) : dark ? pick(dark) : {}, named,
      fonts: { display: font(a.display), body: font(a.body), mono: font(a.mono) },
      shape: { radius: Math.min(40, a.radius), button: Math.min(999, a.button), border: a.border, weight: a.weight, tracking: Math.max(-0.1, Math.min(0.3, a.tracking)), caps: a.caps },
      source: url.origin + (url.pathname.length > 1 ? url.pathname.replace(/\/$/, "") : ""),
      ...(logo ? { logoRatio: Math.round(logo.ratio * 1000) / 1000 } : {}),
      // A white logo cut from a dark header would vanish on a light page.
      ...(logo ? { logoPlate: a.logo.on, logoLost: logo.lost } : {}),
      theme: dark ? "auto" : startsDark ? "dark" : "light",
    });
    return { name: String(a.name || url.hostname.replace(/^www\./, "")).slice(0, 80), words, spec, look, logo };
  } finally {
    await ctx.close().catch(() => {});
    await br.done();
  }
}
async function cutOut(page: any): Promise<Site["logo"]> {
  try {
    const size = await page.evaluate(`(() => { const e = document.querySelector("[data-af-logo]"); if (!e) return null; const r = e.getBoundingClientRect(), k = Math.min(4, 480 / r.width, 240 / r.height), st = document.createElement("style"); st.textContent = "html,body{background:transparent!important}*,*::before,*::after{visibility:hidden!important;transition:none!important;animation:none!important}[data-af-logo],[data-af-logo] *{visibility:visible!important}[data-af-logo]{zoom:" + k + "}"; document.head.append(st); scrollTo(0, 0); return { w: r.width, h: r.height }; })()`) as { w: number; h: number } | null;
    if (!size) return;
    const png = await page.locator("[data-af-logo]").first().screenshot({ omitBackground: true, type: "png", timeout: 5000 });
    if (png.length < 200 || png.length > 900_000) return;
    // How much of it is nearly white, and how much nearly black: that much would vanish on such a page.
    const [pale, deep] = (await page.evaluate(`(async () => { const s = atob(${J(png.toString("base64"))}), b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); const m = await createImageBitmap(new Blob([b])), k = Math.min(1, 240 / m.width), c = new OffscreenCanvas(Math.ceil(m.width * k), Math.ceil(m.height * k)), g = c.getContext("2d"); g.drawImage(m, 0, 0, c.width, c.height); const d = g.getImageData(0, 0, c.width, c.height).data; let n = 0, p = 0, q = 0; for (let i = 0; i < d.length; i += 4) { if (d[i + 3] < 128) continue; n++; const l = (0.2126 * (d[i] / 255) ** 2.2 + 0.7152 * (d[i + 1] / 255) ** 2.2 + 0.0722 * (d[i + 2] / 255) ** 2.2); if (l > 0.55) p++; if (l < 0.06) q++; } return n ? [p / n, q / n] : [0, 0]; })()`)) as [number, number];
    return { png, ratio: size.w / size.h, lost: [...(pale > 0.12 ? ["light" as const] : []), ...(deep > 0.12 ? ["dark" as const] : [])] };
  } catch { return; }
}
/** Reads a site and keeps the result, with its logo and picture. What the owner wrote or chose by hand stays. */
export async function brandFromSite(u: User, address: string, o: { id?: string; name?: string; isDefault?: boolean } = {}): Promise<{ brand: Brand; look?: Buffer; words: string }> {
  const had = o.id ? await getBrand(u, o.id) : null;
  if (!had) await mayAdd(u);
  const s = await readSite(address);
  const keep = had ? { voice: had.spec.voice, rules: had.spec.rules, avoid: had.spec.avoid, ...(had.spec.logo && !had.spec.look ? { logo: had.spec.logo, logoDark: had.spec.logoDark } : {}) } : {};
  let b = await saveBrand(u, { id: had?.id, name: o.name ?? (had ? undefined : s.name), spec: { ...s.spec, ...keep }, ...(had ? {} : { isDefault: o.isDefault }) });
  const add = async (bytes: Buffer | undefined, name: string, type: string) => { if (!bytes) return; const hash = sha256(bytes), size = bytes.length, id = newId(16); await store(`brand:${b.id}`, u.id, [{ hash, size, bytes }]); await q("insert into uploads (id, page_id, brand_id, hash, type, name, size, author_id, made) values (?,?,?,?,?,?,?,?,?)", [id, null, b.id, hash, type, name, size, u.id, Date.now()]); return id; };
  const [logo, look] = [await add(s.logo?.png, "logo.png", "image/png"), await add(s.look, "site.jpg", "image/jpeg")];
  const more = { ...(logo && !b.spec.logo ? { logo } : {}), ...(look ? { look } : {}) };
  if (Object.keys(more).length) b = await saveBrand(u, { id: b.id, spec: { ...b.spec, ...more } });
  return { brand: b, look: s.look, words: s.words };
}
/** The picture kept from the brand's website. */
export async function lookOf(b: Brand): Promise<Buffer | null> { const r = b.spec.look ? await one<{ hash: string }>("select hash from uploads where id = ?", [b.spec.look]) : null; return r ? getBlob(r.hash) : null; }
