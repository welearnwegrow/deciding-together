/* Cloudflare Worker for the field guide.
   1. Feedback (POST /): Example feedback and Guide me feedback.
   2. Guide me (POST /guide): passes the page's prompt to the Claude API and returns the answer text.
   3. Transcript (POST /transcript): records a Guide me conversation and its cost; the text only if the reader left "save a copy" ticked.
   4. Visit (POST /visit): "visit" once per visitor per day, "open" once per structure per day, "scroll" once per page per day.
   5. Download sign-up (POST /signup): the email a reader gives to download the PDF.
   ONE ROW PER VISITOR: everything above is written into a single Notion row per Visitor ID, found by a lookup and
   then updated, so Notion's block count grows by one per visitor rather than one per event (Notion counts each new
   row as a block; updating a row's properties does not add page content). Events with no Visitor ID go to one shared
   "anonymous" row. Rows without "First seen" (left over from the old one-row-per-event log) are ignored.
   The Log column keeps one line per event, oldest first, in a fixed format the readers dashboard parses:
     YYYY-MM-DD HH:MM Visit <page> from <source> | Opened <what> | Scrolled <page> <n>% <n>s <n> cards, reached "<heading>"
     Feedback <example>: <reaction> | <note> | Download <file> (wants updates) | Guide me conversation $<cost> (saved)
   Secrets (set in the Cloudflare dashboard, never in this file): NOTION_TOKEN, NOTION_DB_ID, ANTHROPIC_API_KEY.
   Variables: ALLOWED_ORIGIN, e.g. https://welearnwegrow.github.io
              GUIDE_MODEL (optional), default claude-sonnet-5-5
              GUIDE_DAILY_LIMIT (optional), default 200 answers a day; needs a KV namespace bound as GUIDE_KV to count.
                GUIDE_KV, when bound, also remembers which Notion row belongs to which visitor, which saves a lookup.
              GUIDE_MAX_TOKENS (optional), default 16000. The model may think before it writes, and that thinking counts toward this limit.
              PRICE_IN, PRICE_OUT (optional): US dollars per million input / output tokens, used for the cost estimate.
                Defaults 3 and 15. Check them against current Claude API pricing for the model you use.
   Notion database columns: Visitor (title), Visitor ID, First seen, Last seen, Visits, Events, Came from, Country, Device,
     Pages (multi-select), Opened, Opened count, Max scroll %, Seconds, Cards seen, Furthest heading, Email, Updates,
     Downloads, Feedback, Feedback count, Guide me, Est. cost (USD), Transcripts, Log.
   Nothing identifying is stored unless a reader types an email: no IP address, no cookies, no account id. Visitor ID is a
   random string made in the reader's browser. Visits also record the site the reader came from (site name only),
   phone/tablet/desktop, and the two-letter country Cloudflare adds.
   Guide me descriptions are sent to the Claude API to produce the answer. A transcript is kept in Notion only when the reader agrees. */
const MAX_NOTE = 280;
const REACTIONS = ["yes", "no"];
const MAX_PROMPT = 60000;

function cors(origin, allowed){
  return {
    "Access-Control-Allow-Origin": origin === allowed ? allowed : "null",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin"
  };
}
const json = (obj, status, headers) => new Response(JSON.stringify(obj), {status, headers: {...headers, "Content-Type": "application/json"}});

async function guide(body, env, headers){
  const prompt = String(body.prompt || "");
  /* only the guide's own prompt is accepted, so the key can't be used as a general chatbot */
  if (!prompt.startsWith('You are "Guide me", the decision guide inside') || !prompt.includes("\nCATALOGUE\n") || prompt.length > MAX_PROMPT)
    return json({error: "bad request"}, 400, headers);
  if (env.GUIDE_KV){
    const day = new Date().toISOString().slice(0, 10), key = "n:" + day;
    const n = parseInt(await env.GUIDE_KV.get(key) || "0", 10);
    if (n >= parseInt(env.GUIDE_DAILY_LIMIT || "200", 10)) return json({error: "busy"}, 429, headers);
    await env.GUIDE_KV.put(key, String(n + 1), {expirationTtl: 172800});
  }
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {"x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json"},
    body: JSON.stringify({model: env.GUIDE_MODEL || "claude-sonnet-5-5", max_tokens: parseInt(env.GUIDE_MAX_TOKENS || "16000", 10), messages: [{role: "user", content: prompt}]})
  });
  if (res.status === 429) return json({error: "busy"}, 429, headers);
  if (!res.ok) return json({error: "upstream"}, 502, headers);
  const d = await res.json();
  const text = (d.content || []).filter(c => c.type === "text").map(c => c.text).join("");
  const u = d.usage || {}, pin = parseFloat(env.PRICE_IN || "3"), pout = parseFloat(env.PRICE_OUT || "15");
  const cost = Math.round(((u.input_tokens || 0)*pin + (u.output_tokens || 0)*pout) / 1e6 * 10000) / 10000;
  return json({text, cost, stop: d.stop_reason || ""}, 200, headers);
}

/* ---------- one row per visitor ---------- */
const NOTION = "https://api.notion.com/v1";
const CHUNK = 1900;                 /* Notion allows 2000 characters per piece of text */
const LOG_MAX = 20 * CHUNK;         /* the Log keeps the most recent ~38,000 characters (several hundred events) */
const LIST_MAX = 4 * CHUNK;         /* Opened, Downloads, Feedback */
const TRANSCRIPT_MAX = 10 * CHUNK;  /* Transcripts: the most recent ~19,000 characters */

const nHeaders = env => ({"Authorization": `Bearer ${env.NOTION_TOKEN}`, "Notion-Version": "2022-06-28", "Content-Type": "application/json"});
async function notion(env, path, method, body){
  const res = await fetch(NOTION + path, {method, headers: nHeaders(env), body: body ? JSON.stringify(body) : undefined});
  let data = null; try { data = await res.json(); } catch (e){}
  if (!res.ok) console.log("notion", method, path, res.status, data && data.code, data && data.message);
  return {ok: res.ok, status: res.status, data};
}
const plain = p => p ? ((p.title || p.rich_text || []).map(t => t.plain_text || (t.text && t.text.content) || "").join("")) : "";
const rich = (s, max) => { s = String(s || "").slice(0, max || CHUNK); const out = []; for (let i = 0; i < s.length; i += CHUNK) out.push({text: {content: s.slice(i, i + CHUNK)}}); return out; };
const keepTail = (s, max) => { if (s.length <= max) return s; s = s.slice(s.length - max); const i = s.indexOf("\n"); return i >= 0 ? s.slice(i + 1) : s; };   /* newest lines at the end; drop whole old lines */
const keepHead = (s, max) => s.length > max ? s.slice(0, max) : s;           /* newest lines are at the top */
const stamp = () => new Date().toISOString().slice(0, 16).replace("T", " ");  /* YYYY-MM-DD HH:MM, UTC */

function readRow(page){
  const p = page.properties || {}, num = k => (p[k] && p[k].number) || 0;
  return {
    firstSeen: p["First seen"] && p["First seen"].date ? p["First seen"].date.start : "",
    visits: num("Visits"), events: num("Events"), openedCount: num("Opened count"), maxScroll: num("Max scroll %"),
    seconds: num("Seconds"), cards: num("Cards seen"), feedbackCount: num("Feedback count"), guide: num("Guide me"), cost: num("Est. cost (USD)"),
    from: plain(p["Came from"]), country: plain(p["Country"]), device: p["Device"] && p["Device"].select ? p["Device"].select.name : "",
    pages: p["Pages"] && p["Pages"].multi_select ? p["Pages"].multi_select.map(o => o.name) : [],
    opened: plain(p["Opened"]), heading: plain(p["Furthest heading"]), email: p["Email"] ? p["Email"].email || "" : "",
    updates: !!(p["Updates"] && p["Updates"].checkbox), downloads: plain(p["Downloads"]), feedback: plain(p["Feedback"]),
    transcripts: plain(p["Transcripts"]), log: plain(p["Log"])
  };
}
const blankRow = () => ({firstSeen: "", visits: 0, events: 0, openedCount: 0, maxScroll: 0, seconds: 0, cards: 0, feedbackCount: 0, guide: 0, cost: 0,
  from: "", country: "", device: "", pages: [], opened: "", heading: "", email: "", updates: false, downloads: "", feedback: "", transcripts: "", log: ""});

function rowProps(vid, r){
  const now = new Date().toISOString();
  const props = {
    "Visitor": {title: [{text: {content: vid === "anonymous" ? "Anonymous" : "Visitor " + vid.slice(0, 8)}}]},
    "Visitor ID": {rich_text: rich(vid)},
    "First seen": {date: {start: r.firstSeen || now}},
    "Last seen": {date: {start: now}},
    "Visits": {number: r.visits}, "Events": {number: r.events},
    "Came from": {rich_text: rich(r.from)}, "Country": {rich_text: rich(r.country)},
    "Pages": {multi_select: r.pages.slice(0, 50).map(name => ({name: name.replace(/,/g, " ").slice(0, 100)}))},
    "Opened": {rich_text: rich(r.opened, LIST_MAX)}, "Opened count": {number: r.openedCount},
    "Max scroll %": {number: r.maxScroll}, "Seconds": {number: r.seconds}, "Cards seen": {number: r.cards},
    "Furthest heading": {rich_text: rich(r.heading)},
    "Updates": {checkbox: r.updates}, "Downloads": {rich_text: rich(r.downloads, LIST_MAX)},
    "Feedback": {rich_text: rich(r.feedback, LIST_MAX)}, "Feedback count": {number: r.feedbackCount},
    "Guide me": {number: r.guide}, "Est. cost (USD)": {number: Math.round(r.cost * 10000) / 10000},
    "Transcripts": {rich_text: rich(r.transcripts, TRANSCRIPT_MAX)},
    "Log": {rich_text: rich(r.log, LOG_MAX)}
  };
  props["Device"] = {select: r.device ? {name: r.device} : null};
  props["Email"] = {email: r.email || null};
  return props;
}

async function findRow(env, vid){
  const kvKey = "row:" + vid;
  if (env.GUIDE_KV){
    const id = await env.GUIDE_KV.get(kvKey);
    if (id){ const g = await notion(env, "/pages/" + id, "GET"); if (g.ok && !g.data.archived && !g.data.in_trash) return g.data; }
  }
  const q = await notion(env, `/databases/${env.NOTION_DB_ID}/query`, "POST", {
    page_size: 1,
    filter: {and: [{property: "Visitor ID", rich_text: {equals: vid}}, {property: "First seen", date: {is_not_empty: true}}]},
    sorts: [{timestamp: "created_time", direction: "ascending"}]
  });
  if (!q.ok) throw new Error("query " + q.status);
  const page = (q.data.results || [])[0] || null;
  if (page && env.GUIDE_KV) await env.GUIDE_KV.put(kvKey, page.id);
  return page;
}

/* Find this visitor's row, let apply() change it, then write it back (or create it). */
async function upsert(env, visitor, apply){
  const vid = /^[a-f0-9]{32}$/.test(String(visitor || "")) ? String(visitor) : "anonymous";
  let page;
  try { page = await findRow(env, vid); } catch (e){ return false; }
  const r = page ? readRow(page) : blankRow();
  r.events += 1;
  const line = apply(r);
  if (line) r.log = keepTail((r.log ? r.log + "\n" : "") + stamp() + " " + line, LOG_MAX);
  const properties = rowProps(vid, r);
  if (page){
    const u = await notion(env, "/pages/" + page.id, "PATCH", {properties});
    return u.ok;
  }
  const c = await notion(env, "/pages", "POST", {parent: {database_id: env.NOTION_DB_ID}, properties});
  if (c.ok && env.GUIDE_KV && vid !== "anonymous") await env.GUIDE_KV.put("row:" + vid, c.data.id);
  return c.ok;
}
const addLine = (list, item, max) => keepHead(item + (list ? "\n" + list : ""), max);   /* newest first */
const done = (ok, headers) => new Response(ok ? "ok" : "error", {status: ok ? 200 : 502, headers});

async function transcript(body, env, headers){
  /* one Guide me conversation, with its estimated cost; the text is kept only if the reader agreed */
  const consent = body.consent === true;
  const text = consent ? String(body.text || "").slice(0, 20000) : "";
  const page = String(body.page || "").slice(0, 120);
  const cost = Math.max(0, Math.min(5, Number(body.cost) || 0));
  if (consent && !text.startsWith("DESCRIPTION\n")) return new Response("Bad request", {status: 400, headers});
  const ok = await upsert(env, consent ? body.visitor : "", r => {
    r.guide += 1; r.cost += cost;
    if (page && !r.pages.includes(page)) r.pages.push(page);
    if (consent) r.transcripts = keepHead("=== " + stamp() + " UTC ===\n" + text + (r.transcripts ? "\n\n" + r.transcripts : ""), TRANSCRIPT_MAX);
    return `Guide me conversation $${cost}${consent ? " (saved)" : ""}`;
  });
  return done(ok, headers);
}

async function feedback(body, env, headers){
  const example = String(body.example || "").slice(0, 80);
  const reaction = String(body.reaction || "");
  const note = String(body.note || "").slice(0, MAX_NOTE);
  const page = String(body.page || "").slice(0, 120);
  const isTool = /^tool:(answer|note)$/.test(example);
  if (isTool ? !["yes", "ok", "no"].includes(reaction) : (!/^[a-z_]+:(useful|risky)$/.test(example) || !REACTIONS.includes(reaction))) return new Response("Bad request", {status: 400, headers});
  const reactionName = isTool ? ({yes: "Really helpful", ok: "It was OK", no: "Not helpful"})[reaction] : (reaction === "yes" ? "Rings true" : "Doesn't ring true");
  const what = isTool ? "Guide me" : example;
  const ok = await upsert(env, body.visitor, r => {
    r.feedbackCount += 1;
    if (page && !r.pages.includes(page)) r.pages.push(page);
    r.feedback = addLine(r.feedback, `${stamp()} ${what}: ${reactionName}${note ? " | " + note.replace(/\s+/g, " ") : ""}`, LIST_MAX);
    return `Feedback ${isTool ? example : what}: ${reactionName}${note ? " | " + note.replace(/\s+/g, " ") : ""}`;
  });
  return done(ok, headers);
}

async function visit(body, env, headers, request){
  const kind = body.kind === "visit" ? "Visit" : body.kind === "open" ? "Opened" : body.kind === "scroll" ? "Scrolled" : "";
  if (!kind) return new Response("Bad request", {status: 400, headers});
  const what = String(body.example || "").slice(0, 120).replace(/\s+/g, " ");
  if (kind === "Opened" && !what) return new Response("Bad request", {status: 400, headers});
  const page = String(body.page || "").slice(0, 120);
  const from = String(body.from || "").slice(0, 120);
  const device = ["Phone", "Tablet", "Desktop"].includes(body.device) ? body.device : "";
  const country = String((request.cf && request.cf.country) || "").slice(0, 8);   /* two-letter code from Cloudflare; the IP itself is never stored */
  const num = (v, max) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(Math.max(n, 0), max) : 0; };
  const ok = await upsert(env, body.visitor, r => {
    if (page && !r.pages.includes(page)) r.pages.push(page);
    if (!r.from && from) r.from = from;            /* first source wins */
    if (!r.country && country) r.country = country;
    if (device) r.device = device;
    if (kind === "Visit"){ r.visits += 1; return `Visit ${page || "/"}${from ? " from " + from : ""}`; }
    if (kind === "Opened"){
      r.openedCount += 1;
      if (!r.opened.split("\n").includes(what)) r.opened = keepHead(r.opened ? r.opened + "\n" + what : what, LIST_MAX);
      return `Opened ${what}`;
    }
    const scroll = num(body.scroll, 100), secs = num(body.seconds, 3600), cards = num(body.cards, 500);
    if (scroll >= r.maxScroll){ r.maxScroll = scroll; r.heading = what; }
    r.seconds += secs; r.cards = Math.max(r.cards, cards);
    return `Scrolled ${page || "/"} ${scroll}% ${secs}s ${cards} cards, reached "${what}"`;
  });
  return done(ok, headers);
}

/* Download sign-up (POST /signup): the reader's email, whether they asked for updates, the file and the page.
   Sent only when a reader submits the download form, so it is not subject to the Do Not Track / Global Privacy
   Control checks that the anonymous visit log uses. */
async function signup(body, env, headers, request){
  if (body.website) return new Response("ok", {status: 200, headers});          /* hidden field: filled only by bots */
  const email = String(body.email || "").trim().slice(0, 200);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return new Response("Bad request", {status: 400, headers});
  const file = String(body.file || "").slice(0, 120) || "Download";
  const page = String(body.page || "").slice(0, 120);
  const country = String((request.cf && request.cf.country) || "").slice(0, 8);
  const ok = await upsert(env, body.visitor, r => {
    r.email = email; r.updates = r.updates || body.updates === true;
    if (!r.country && country) r.country = country;
    if (page && !r.pages.includes(page)) r.pages.push(page);
    r.downloads = addLine(r.downloads, `${stamp()} ${file}`, LIST_MAX);
    return `Download ${file}${body.updates === true ? " (wants updates)" : ""}`;
  });
  return done(ok, headers);
}

export default {
  async fetch(request, env){
    const origin = request.headers.get("Origin") || "";
    const headers = cors(origin, env.ALLOWED_ORIGIN);
    if (request.method === "OPTIONS") return new Response(null, {status: 204, headers});
    if (request.method !== "POST" || origin !== env.ALLOWED_ORIGIN) return new Response("Not allowed", {status: 403, headers});
    let body;
    try { body = await request.json(); } catch (e){ return new Response("Bad request", {status: 400, headers}); }
    const path = new URL(request.url).pathname.replace(/\/+$/, "");
    if (path === "/guide") return guide(body, env, headers);
    if (path === "/transcript") return transcript(body, env, headers);
    if (path === "/visit") return visit(body, env, headers, request);
    if (path === "/signup") return signup(body, env, headers, request);
    return feedback(body, env, headers);
  }
};
