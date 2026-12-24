import { Oops, pause } from "./util.ts";

/**
 * Limits on what strangers can make this server fetch. An answer is counted as it arrives, since its stated length
 * can be missing or a lie, and the sender is cut off at the limit. Only so many requests are out at once, so the
 * memory they can take together has a ceiling too.
 */
export async function readAtMost(res: Response, max: number): Promise<Uint8Array<ArrayBuffer>> {
  const over = () => new Oops(502, "too_big", `That server's answer is larger than ${max >= 1048576 ? `${max / 1048576} MB` : `${Math.floor(max / 1000)} KB`}.`);
  if (Number(res.headers.get("content-length")) > max) { await res.body?.cancel().catch(() => {}); throw over(); }
  if (!res.body) return new Uint8Array(0);
  const parts: Uint8Array[] = [], r = res.body.getReader();
  let n = 0;
  for (;;) {
    const { done, value } = await r.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) { await r.cancel().catch(() => {}); throw over(); }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out;
}

const ALL = 24, EACH = 6, LINE = 200;
const out = new Set<{ key: string; at: number }>();
let waiting = 0;
/** Takes a place, waiting briefly for one. On Cloudflare a request can vanish halfway, so an old place is given away. */
export async function outbound<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const full = () => {
    let same = 0;
    for (const o of out) if (Date.now() - o.at > 45_000) out.delete(o); else if (o.key === key) same++;
    return out.size >= ALL || same >= EACH;
  };
  const busy = () => new Oops(503, "busy", "Too many outside requests are running. Try again in a moment.");
  if (full()) {
    if (waiting >= LINE) throw busy();
    waiting++;
    try { for (const t0 = Date.now(); full(); await pause(40)) if (Date.now() - t0 > 8000) throw busy(); } finally { waiting--; }
  }
  const mine = { key, at: Date.now() };
  out.add(mine);
  try { return await fn(); } finally { out.delete(mine); }
}
