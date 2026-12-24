# What a page can do here

A page is HTML you publish, with any other files beside it. It runs on its own address, apart from everything else. Inline scripts and styles are fine. Libraries load from cdnjs, jsDelivr, unpkg, esm.sh, or Google Fonts; other hosts are blocked unless the page declares them.

Declare abilities in one block inside the page. Leave out what you don't use:

```html
<script type="application/json" id="artifactor">
{
  "db": { "guests": { "write": "own" }, "settings": { "write": "editor" } },
  "connect": ["api.open-meteo.com"],
  "tweaks": [{ "var": "--accent", "label": "Accent", "type": "color", "value": "#0a7a5a" }]
}
</script>
```

`window.artifactor` is already there. Nothing to import.

<!--live-->
**Shared data.** Records are plain objects; everyone sees changes at once, and the page sees its own writes immediately.
```js
const guests = artifactor.db("guests");
const stop = guests.live(rows => draw(rows), { where: { coming: true }, orderBy: "-_made", limit: 200 });
await guests.add({ name, dish });            // → { id, name, dish, _by, _at, _made }
await guests.update(id, { dish, seats: { $inc: 1 }, tags: { $push: "vegan" } });
await guests.remove(id);
```
Rules per collection: `read` and `write` are `viewer`, `contributor`, `editor` or `owner`; `write: "own"` lets people change only what they added (editors can tidy up), `"author"` is stricter; `"read": "own"` keeps records private to each person (editors and the owner read them all, which is what a private reply needs); `"perPerson": true` allows one record each, for votes and RSVPs. Default: viewers read, contributors write. Without `live`: `await guests.list({ where, orderBy, limit })`, `await guests.get(id)`; `await guests.set(id, record)` writes one under an id you choose. The owner chooses in Share whether people with the link are viewers or contributors; contributors need no account. So check `artifactor.me.can.write` and say so kindly when it's false. Never write when the page loads. Testing with `look` never touches the real records.

**People.** `await artifactor.ready`, then `artifactor.me` is `{id, name, guest, color, can: {write, edit, comment}}`. `await artifactor.people(ids)` gives names and colours for `_by`. Someone without an account has `guest: true` and a made-up name ("Golden Heron"). Where a real name matters, as in a sign-up or a vote, ask for it once with a field, keep it in `localStorage` and store it in the record.

**Right now.** `const r = artifactor.room("table")`; `r.set({x, y})` shares your state, `r.onPeers(peers => …)` gives everyone's (`peer.user.name`, `peer.state`, `peer.me`), `r.send("cheer", data)` and `r.on("cheer", (data, from) => …)` for passing messages. Nothing here is stored.

**Files.** `const f = await artifactor.files.upload(file)`, then use `f.url` in `src`. `artifactor.download("plan.csv", text)` saves to the viewer's device.

**APIs with a key.** Declare a route and keep the key on the server: `"api": {"weather": {"url": "https://api.example.com/v1", "headers": {"authorization": "Bearer ${WEATHER_KEY}"}, "cache": 300}}`, then `artifactor.api("weather/today?city=Oslo")`. The owner saves WEATHER_KEY in Settings. Only `GET` works unless you list `"methods": ["GET", "POST"]`. Viewers may `GET`, contributors the rest; `"role": "editor"`, or `"role": {"GET": "viewer", "POST": "owner"}`, sets it otherwise (`viewer`, `contributor`, `editor`, `owner`). When someone other than the owner adds or changes a route with a key, it answers 403 until the owner allows it on the page. The check and `look` only send `GET`, so handle an error answer kindly.

<!--/live-->
**Tweaks** are controls the owner gets beside the page: `color`, `range` (min, max, step, unit), `select` (options), `toggle`, each bound to a CSS variable (`var`) or a `data-` attribute on the root (`attr`). Give each the `value` your CSS already has; it only takes over once the owner changes it, so dark mode keeps its own colours. Offer three to six that are really worth changing.

**Its address.** `artifactor.url` is this page's address for other people; `location.href` is a private one that stops working. To get phones onto it: `<af-qr label="Join on your phone" address></af-qr>` with `/_kit/qr.js` draws a code that opens the page.

**Other screens.** The check after publishing sees only what shows first. Name up to six more, each with the steps or the JavaScript that lead there, and they are measured and photographed too: `"screens": {"Adding": [{"click": "Add a quote"}], "Over budget": "setGuests(120)", "Empty": [{"click": "Clear"}]}`. Steps are those of `look`: click, type, press, drag, hold, scroll, wait; JavaScript can stand among them. To see a page that holds records, `look` with `data`: `{"jobs": [{"name": "Bins", "done": true}]}` pretends it already does. When people with less access see a different page than its owner (`me.can`), that one is checked and photographed as well.

**New versions** replace the page in open windows without losing form input or scroll. To carry more across: `artifactor.keep(() => state, old => state = old)`.

**Kits**, for things that are hard to get right. Load the ones you need in the head: `/_kit/ui.js` controls, forms, dialogs, tabs; `/_kit/chart.js` charts and figures; `/_kit/art.js` drawings; `/_kit/deck.js` slides; `/_kit/doc.js` documents; `/_kit/board.js` diagrams and whiteboards; `/_kit/sheet.js` spreadsheets; `/_kit/canvas.js` screens side by side. The guide for one: `guide` with its name (`ui`, `chart`, `art`, `deck`, `doc`, `board`, `sheet`, `design`). They exist only where pages are published, so a file opened from disk looks bare: publish to see it.

Pages written for Claude artifacts (`window.claude.use("db")` and friends) run here as they are.
