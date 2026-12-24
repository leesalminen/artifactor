import { useCallback, useEffect, useState } from "react";

export interface Me { id: string; email: string | null; name: string; guest: boolean; admin: boolean; color: string }
export interface Person { id: string; name: string; guest: boolean; color: string }
export interface Can { write: boolean; edit: boolean; comment: boolean; own: boolean }
export interface PageInfo { id: string; title: string; kind: string; about: string; slug: string | null; live: number; pinned: number | null; visibility: "private" | "link" | "public"; link_role: string; locked: boolean; share_ends: number | null; brand_id: string | null; folder: string | null; listed: boolean; starred: boolean; thumb: string | null; views?: number; made: number; changed: number; ends: number | null; deleted: number | null; url: string; owner?: string; mine?: boolean; comments?: number }
export interface Issue { rule: string; level: "error" | "warn" | "note"; say: string; where?: string[]; count?: number; in: string[] }
export interface Proof { at: number; ms: number; issues: Issue[]; notes: string[]; shots: Record<string, string>; brand?: string }
export interface Tweak { var?: string; attr?: string; type: "color" | "range" | "select" | "toggle"; label: string; min?: number; max?: number; step?: number; unit?: string; options?: string[]; value?: string | number | boolean; set?: true }
export interface Opened { page: PageInfo; role: string; can: Can; me: Person & { role: string; can: Can }; owner: Person; version: { n: number; note: string; made: number; via: string; proof: Proof | null; tweaks: Tweak[]; theme: string; db: boolean; ai: boolean; files: number }; url: string; mode: string; brand: { id: string; name: string; rev: number } | null; audience: string | null; asks: { name: string; url: string; keys: string[]; uses: { method: string; role: string }[]; mark: string }[] }
export interface Brand { id: string; name: string; rev: number; spec: any; is_default: boolean; changed: number; palettes: { light: Record<string, string>; dark: Record<string, string> }; notes: string[]; css: string }
export interface Thread { id: string; n: number; version: number; anchor: any; resolved: number | null; made: number; author: Person; comments: { id: string; body: string; via: string | null; made: number; author: Person }[] }
export interface Config { product: string; url: string; content: string; signups: string; anonymous: boolean; maxFile: number; source: string }

export class Problem extends Error { constructor(public status: number, public code: string, message: string, public data: any) { super(message); } }
export async function api<T = any>(path: string, body?: unknown, method?: string): Promise<T> {
  let r: Response;
  try { r = await fetch(`/api${path}`, { method: method ?? (body === undefined ? "GET" : "POST"), headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }); }
  catch { throw new Problem(0, "offline", "Can't reach the server. Check your connection and try again.", {}); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Problem(r.status, j.error?.code ?? "error", j.error?.message ?? "Something went wrong.", j.error ?? {});
  return j;
}
export function useLoad<T>(path: string | null, deps: unknown[] = []) {
  const [data, set] = useState<T | null>(null), [error, fail] = useState<Problem | null>(null);
  const reload = useCallback(() => { if (path) api<T>(path).then((d) => { set(d); fail(null); }, fail); }, [path]);
  useEffect(reload, [reload, ...deps]);
  return { data, error, reload, set };
}

export const ago = (t: number) => { const s = (Date.now() - t) / 1000; if (s < 60) return "just now"; if (s < 3600) return `${Math.floor(s / 60)} min ago`; if (s < 86400) return `${Math.floor(s / 3600)} h ago`; if (s < 86400 * 7) return `${Math.floor(s / 86400)} d ago`; return new Date(t).toLocaleDateString("en", { day: "numeric", month: "short", year: new Date(t).getFullYear() === new Date().getFullYear() ? undefined : "numeric" }); };
export const shot = (h: string | null | undefined) => (h ? `/shot/${h}.jpg` : undefined);

// ---- A very small router ------------------------------------------------------------------------------
export const go = (to: string, replace = false) => { if (to === location.pathname + location.search) return; history[replace ? "replaceState" : "pushState"](null, "", to); dispatchEvent(new Event("go")); if (!replace) scrollTo(0, 0); };
export function usePath() { const [p, set] = useState(location.pathname + location.search); useEffect(() => { const f = () => set(location.pathname + location.search); addEventListener("go", f); addEventListener("popstate", f); return () => { removeEventListener("go", f); removeEventListener("popstate", f); }; }, []); return new URL(p, location.origin); }
