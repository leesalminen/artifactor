import { useCallback, useEffect, useRef, useState } from "react";
import { api, go, Problem, type Opened, type Person, type Proof, type Thread } from "./api.ts";
import { PageHost, type Anchor } from "./host.ts";
import { Avatar, Button, Icon, Link, Mark, Menu, theme, useApp, useDo } from "./ui.tsx";
import { Comments, Data, Files, History, ProofPanel, Stats, Tweaks } from "./panels.tsx";
import { Dress, Export, Share } from "./Share.tsx";

type Panel = "comments" | "history" | "tweaks" | "proof" | "data" | "files" | "stats" | null;
export function Viewer({ id, embed }: { id: string; embed?: boolean }) {
  const { me, toast, ask } = useApp();
  const box = useRef<HTMLDivElement>(null), host = useRef<PageHost | null>(null);
  const [info, setInfo] = useState<Opened | null>(null), [error, setError] = useState<Problem | null>(null);
  const [panel, setPanel] = useState<Panel>(null), [dialog, setDialog] = useState<"share" | "export" | "brand" | null>(null);
  const [here, setHere] = useState<Person[]>([]), [online, setOnline] = useState(true);
  const [threads, setThreads] = useState<Thread[]>([]), [active, setActive] = useState<string | null>(null), [draft, setDraft] = useState<{ anchor: Anchor; html?: string } | null>(null);
  const [editing, setEditing] = useState(false), [picking, setPicking] = useState(false);
  const [preview, setPreview] = useState<number | null>(null), [proof, setProof] = useState<Proof | null>(null), [problems, setProblems] = useState<string[]>([]), [lost, setLost] = useState<string[]>([]);
  const [busy, run] = useDo();
  const live = useRef<{ info: Opened | null; editing: boolean; preview: number | null; picking: boolean }>({ info: null, editing: false, preview: null, picking: false });
  live.current = { info, editing, preview, picking };

  const load = useCallback(async (o: { swap?: boolean; edit?: boolean; v?: number | null; visit?: boolean } = {}) => {
    try {
      const q = new URLSearchParams({ ...(embed ? { mode: "embed" } : o.edit ? { mode: "edit" } : {}), ...(o.v ? { v: String(o.v) } : {}), ...(o.visit ? { visit: "1" } : {}) });
      const r = await api<Opened>(`/pages/${live.current.info?.page.id ?? id}?${q}`);
      setInfo(r); setError(null);
      if (r.version.proof) setProof(r.version.proof);
      document.title = r.page.title;
      host.current?.show(r, { swap: o.swap });
      return r;
    } catch (e) { setError(e as Problem); host.current?.destroy(); host.current = null; }
  }, [id, embed]);
  const comments = useCallback(async () => { const cur = live.current.info; if (cur) setThreads((await api<{ threads: Thread[] }>(`/pages/${cur.page.id}/threads`).catch(() => ({ threads: [] }))).threads); }, []);

  const on = useRef<any>({});
  on.current = {
    version: (m: any) => {
      const cur = live.current;
      if (cur.preview) return;
      // Editors move to the newest version; everyone else only when what they're served changes.
      if (!cur.info?.can.edit && cur.info?.page.pinned && m.pinned === cur.info.page.pinned && !m.restyle) return;
      load({ swap: true, edit: cur.editing });
      if (m.by && m.by !== cur.info?.me.id) toast("Updated to a new version");
    },
    comments, access: () => load({ swap: true, edit: live.current.editing }),
    here: setHere, online: setOnline, problem: (s: string) => setProblems((p) => (p.includes(s) ? p : [...p, s].slice(-20))),
    loaded: () => {}, lost: (t: string) => setLost((l) => (l.includes(t) ? l : [...l, t])),
    picked: (p: any) => { setPicking(false); if (!p.anchor) return; setDraft({ anchor: p.anchor, html: p.html }); setPanel("comments"); },
    pin: (t: string) => { setActive(t); setPanel("comments"); },
    text: async (e: any) => { const cur = live.current.info!; await run(async () => { await api(`/pages/${cur.page.id}/text`, { ...e, base: cur.version.n }); }); },
    key: () => {},
  };
  useEffect(() => {
    const events = new Proxy({}, { get: (_, k: string) => (...a: any[]) => on.current[k]?.(...a) }) as any;
    host.current = new PageHost(box.current!, events);
    const dress = () => host.current?.setTheme(theme());
    dress();
    addEventListener("retheme", dress);
    load({ visit: true }).then((r) => {
      if (!r) return;
      dress(); comments();
      const q = new URLSearchParams(location.search);
      if (q.get("panel")) { setPanel(q.get("panel") as Panel); history.replaceState(null, "", location.pathname + location.hash); }
    });
    return () => { removeEventListener("retheme", dress); host.current?.destroy(); host.current = null; };
  }, [id]);
  useEffect(() => { host.current?.tell({ ev: "pins", pins: panel === "comments" ? threads.filter((t) => t.anchor && !t.resolved).map((t) => ({ id: t.id, n: t.n, anchor: t.anchor, active: t.id === active, color: t.author.color })) : [] }); }, [threads, panel, active, info?.version.n]);

  if (error) return <Closed error={error} id={id} retry={() => { setError(null); host.current = new PageHost(box.current!, on.current); load(); }} box={box} />;
  const p = info?.page, can = info?.can, canEdit = !!can?.edit, own = !!can?.own;
  const toggle = (x: Panel) => setPanel((c) => (c === x ? null : x));
  const open = threads.filter((t) => !t.resolved).length;
  const pick = () => { if (picking) { host.current?.tell({ ev: "pick", on: false }); setPicking(false); return; } setPicking(true); host.current?.tell({ ev: "pick", label: "Comment" }); host.current?.focus(); };
  const setEdit = (v: boolean) => { setEditing(v); load({ edit: v, swap: true }); };
  /** People bring their own agent, so what it should do next goes to the clipboard, with the address it needs. */
  const hand = (text: string) => void navigator.clipboard.writeText(`${text}\n\nThe page is ${p!.url}, on Artifactor.`).then(() => toast("Copied. Paste it to your agent."), () => toast("Your browser wouldn't copy that.", { bad: true }));
  const look = (n: number | null) => { setPreview(n); load({ v: n, swap: true }); };
  const bad = proof?.issues.filter((i) => i.level === "error").length ?? 0;

  return <div className={`viewer ${embed ? "embed" : ""} ${panel ? "open" : ""}`}>
    {!embed && <header className="vbar">
      <Link to="/" className="home" aria-label="All pages"><Mark size={26} /></Link>
      {p ? <Title key={p.title} title={p.title} edit={canEdit} save={(t) => run(async () => { await api(`/pages/${p.id}`, { title: t }, "PATCH"); await load(); })} /> : <span className="vtitle" />}
      {info && <span className="vmeta">{own ? null : <>by {info.owner.name}</>}{canEdit && <button className="linkish" onClick={() => toggle("history")}>Version {info.version.n}{preview ? " (old)" : ""}</button>}{!online && <span className="off">Reconnecting…</span>}</span>}
      <div className="vacts">
        {here.length > 0 && <span className="heads" title={`${here.map((h) => h.name).join(", ")} ${here.length > 1 ? "are" : "is"} here`}>{here.slice(0, 4).map((h) => <Avatar key={h.id} p={h} size={26} />)}{here.length > 4 && <small>+{here.length - 4}</small>}</span>}
        {can?.comment && <Button look="bare" icon="comment" aria-pressed={panel === "comments"} onClick={() => toggle("comments")} aria-label={open ? `Comments, ${open} open` : "Comments"}>{open ? <b className="count">{open}</b> : null}</Button>}
        {info && <Menu label="More" button={(b) => <Button look="bare" icon="more" {...b} />} items={[
          canEdit && { label: "Edit text on the page", icon: "text", on: editing, toggle: true, run: () => setEdit(!editing) },
          canEdit && info.version.tweaks.length > 0 && { label: "Tweaks", icon: "sliders", run: () => setPanel("tweaks") },
          own && { label: "Brand", icon: "drop", note: info.brand?.name ?? "None", run: () => setDialog("brand") },
          canEdit && { label: "Proof", icon: "eye", note: bad ? `${bad} to fix` : proof ? "Nothing broken" : "Not checked yet", run: () => setPanel("proof") },
          canEdit && { label: "History", icon: "clock", run: () => setPanel("history") },
          canEdit && info.version.db && { label: "Data", icon: "db", run: () => setPanel("data") },
          canEdit && { label: "Source files", icon: "code", run: () => setPanel("files") },
          own && { label: "Visitors", icon: "chart", run: () => setPanel("stats") },
          canEdit && "-",
          { label: "Export", icon: "down2", run: () => setDialog("export") },
          { label: "Make a copy", icon: "copy", run: () => run(async () => { const r = await api<{ id: string }>(`/pages/${p!.id}/fork`, {}); go(`/a/${r.id}`); toast("This copy is yours"); }) },
          "-",
          ...(["auto", "light", "dark"] as const).map((t) => ({ label: { auto: "Match my system", light: "Light", dark: "Dark" }[t], icon: { auto: "eye", light: "sun", dark: "moon" }[t], on: theme() === t, run: () => { theme(t); setInfo({ ...info }); } })),
          "-",
          own ? { label: "Move to trash", icon: "trash", danger: true, run: async () => { if (await ask(`Move “${p!.title}” to the trash?`, "Its link stops working. You can bring it back for 30 days.", "Move to trash", true)) { await run(() => api(`/pages/${p!.id}`, undefined, "DELETE")); go("/"); } } } : { label: "Report this page", icon: "flag", run: async () => { const why = prompt("What's wrong with this page?"); if (why) run(() => api(`/pages/${p!.id}/report`, { reason: why }), "Thanks. Someone will look at it."); } },
        ]} />}
        {own ? <Button look="solid" icon={p?.visibility === "private" ? "lock" : p?.visibility === "public" ? "globe" : "link"} onClick={() => setDialog("share")}>Share</Button> : info && me?.guest !== false && <Link to={`/signin?next=/a/${p!.id}`} className="btn line">Sign in</Link>}
      </div>
    </header>}
    {!embed && !preview && !editing && !!info?.asks.length && <Asks info={info} busy={busy} yes={() => run(async () => { await api(`/pages/${p!.id}/routes`, { allow: info.asks.map((a) => a.mark) }); }, "Allowed").finally(() => load({ swap: true }))} />}
    {!embed && p?.ends && !info?.asks.length && <div className="strip">This page disappears {new Date(p.ends).toLocaleString("en", { weekday: "long", hour: "numeric", minute: "2-digit" })}. {own ? <Link to={`/signin?next=/a/${p.id}`}>Add your email to keep it</Link> : "Whoever has its claim link can keep it."}</div>}
    {preview && info && <div className="strip">You're looking at version {preview}. <button className="linkish" onClick={() => run(async () => { await api(`/pages/${p!.id}/restore`, { n: preview }); setPreview(null); await load({ swap: true }); }, `Version ${preview} is live again`)}>Make it live</button> <button className="linkish" onClick={() => look(null)}>Back to the newest</button></div>}
    {editing && <div className="strip">Double-click any text to change it. Enter saves, Escape cancels. <button className="linkish" onClick={() => setEdit(false)}>Done</button></div>}
    {picking && <div className="strip">Click the part you mean. <button className="linkish" onClick={pick}>Cancel</button></div>}
    <main className="stage"><div className="frame" ref={box} />{!info && <div className="waiting"><span className="spin big" /></div>}</main>
    {!embed && panel && info && <aside className="panel" aria-label={panel}>
      {panel === "comments" && <Comments info={info} threads={threads} active={active} setActive={(t) => { setActive(t); if (t) host.current?.tell({ ev: "pin.show", id: t }); }} draft={draft} setDraft={setDraft} pick={pick} reload={comments} lost={lost} onClose={() => setPanel(null)} toAgent={(t) => { hand(`Someone commented${t.anchor?.text ? ` on "${t.anchor.text.slice(0, 80)}"` : ""}: "${t.comments[0].body}". Change the page to answer that.`); }} />}
      {panel === "history" && <History info={info} preview={preview} look={look} onClose={() => { setPanel(null); if (preview) look(null); }} />}
      {panel === "tweaks" && <Tweaks info={info} tell={(m) => host.current?.tell(m)} onClose={() => setPanel(null)} />}
      {panel === "proof" && <ProofPanel info={info} proof={proof} setProof={setProof} problems={problems} onClose={() => setPanel(null)} toAgent={hand} />}
      {panel === "data" && <Data id={p!.id} onClose={() => setPanel(null)} />}
      {panel === "files" && <Files info={info} onClose={() => setPanel(null)} reload={() => load({ swap: true })} />}
      {panel === "stats" && <Stats id={p!.id} onClose={() => setPanel(null)} />}
    </aside>}
    {dialog === "share" && info && <Share info={info} onClose={() => setDialog(null)} onChange={() => load()} />}
    {dialog === "brand" && info && <Dress info={info} onClose={() => setDialog(null)} onChange={() => load({ swap: true })} />}
    {dialog === "export" && info && <Export info={info} onClose={() => setDialog(null)} />}
    {busy && <div className="progress" />}
    {embed && info && <a className="ebar" href={info.page.url} target="_blank" rel="noreferrer"><Mark size={18} />{info.page.title}</a>}
  </div>;
}

/** The page itself can't press this: it runs in a frame on another site. */
function Asks({ info, busy, yes }: { info: Opened; busy: boolean; yes: () => void }) {
  const who: Record<string, string> = { viewer: "anyone who can open it", contributor: "people who can add to it", editor: "editors", owner: "you" };
  return <div className="strip asks">This page asks to use {info.asks.length > 1 ? "your keys" : "a key of yours"}. {info.asks.map((a) => <span key={a.mark}><b>{a.keys.join(", ")}</b> at <code>{a.url}</code> ({a.uses.map((u) => `${u.method} by ${who[u.role]}`).join(", ")}). </span>)}Editors can change what the page does with it. <button className="linkish" disabled={busy} onClick={yes}>Allow</button></div>;
}

function Title({ title, edit, save }: { title: string; edit: boolean; save: (t: string) => void }) {
  const [v, set] = useState(title);
  if (!edit) return <h1 className="vtitle">{title}</h1>;
  return <input className="vtitle" aria-label="Title" value={v} size={Math.max(6, Math.min(48, v.length + 1))} maxLength={200} onChange={(e) => set(e.target.value)} onBlur={() => (v.trim() && v !== title ? save(v.trim()) : set(title))} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); if (e.key === "Escape") { set(title); setTimeout(() => (document.activeElement as HTMLElement)?.blur()); } }} />;
}

function Closed({ error, id, retry, box }: { error: Problem; id: string; retry: () => void; box: React.RefObject<HTMLDivElement | null> }) {
  const { me } = useApp(), [pw, setPw] = useState(""), [busy, run] = useDo();
  const ref = error.data?.id ?? id;
  return <div className="closed"><div ref={box} hidden /><div className="door">
    <Icon name={error.code === "password_needed" ? "key" : error.code === "offline" ? "warn" : "lock"} size={34} />
    {error.code === "password_needed" ? <form onSubmit={(e) => { e.preventDefault(); run(async () => { await api(`/pages/${ref}/unlock`, { password: pw }); ref === id ? retry() : go(`/a/${ref}`, true); }); }}><h1>This page has a password</h1><input type="password" aria-label="Password" autoFocus autoComplete="off" value={pw} onChange={(e) => setPw(e.target.value)} /><Button look="solid" type="submit" busy={busy} disabled={!pw}>Open</Button></form>
      : error.code === "offline" ? <><h1>Can't reach the server</h1><p>{error.message}</p><Button look="solid" onClick={retry}>Try again</Button></>
      : <><h1>Nothing to see here</h1><p>{me?.email ? `This page doesn't exist, or it isn't shared with ${me.email}.` : "This page doesn't exist, or it's private. If someone shared it with you by email, sign in with that address."}</p>{me?.email ? <Link className="btn solid" to="/">Your pages</Link> : <Link className="btn solid" to={`/signin?next=/a/${id}`}>Sign in</Link>}</>}
  </div></div>;
}
