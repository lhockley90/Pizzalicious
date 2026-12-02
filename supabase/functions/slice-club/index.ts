// Pizza-Liciouss Slice Club: one edge function, five routes.
//   POST /slice-club/join              sign-up from the website; sends the welcome email
//   GET  /slice-club/go?m=&src=        logs an "Order" tap, then redirects to the ordering page
//   POST /slice-club/unsubscribe?t=    unsubscribes (used by unsubscribe.html and one-click unsubscribe in Gmail/Apple Mail)
//   POST /slice-club/daily             run once a day by pg_cron (header x-cron-secret): birthday, win-back and regulars emails
//   POST /slice-club/broadcast         one-off offer to every member (header x-admin-secret)
// Deploy with JWT verification OFF: each route checks its own input or secret.

import { createClient } from "npm:@supabase/supabase-js@2";

const env = (k: string, d = "") => Deno.env.get(k) ?? d;

const SUPABASE_URL = env("SUPABASE_URL");
const db = createClient(SUPABASE_URL, env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });

const FN_URL = `${SUPABASE_URL}/functions/v1/slice-club`;
const SITE_URL = env("SITE_URL", "https://pizza-liciouss.aiengineered.co.uk").replace(/\/+$/, "");
const ORDER_URL = env("ORDER_URL", "https://pizza-liciousspwllheli.co.uk/order-now");
const ORIGINS = env("SITE_ORIGINS", "*").split(",").map((s) => s.trim()).filter(Boolean);
const RESEND_KEY = env("RESEND_API_KEY");
const FROM = env("FROM_EMAIL", "Pizza-Liciouss <slice-club@mail.aiengineered.co.uk>");
const REPLY_TO = env("REPLY_TO");
const CRON_SECRET = env("CRON_SECRET");
const ADMIN_SECRET = env("ADMIN_SECRET");
const MAX_PER_RUN = Number(env("MAX_PER_RUN", "90")); // Resend free plan allows 100 emails a day
const QUIET_DAYS = 5; // nobody gets more than one email in this many days (birthdays excepted)
const DAY = 86_400_000;

const SHOP = { name: "Pizza-Liciouss", legal: "Pizza-Liciouss Ltd", address: "4 Lower Cardiff Road, Pwllheli LL53 5BY", phone: "01758 646332" };
const TERMS = env("OFFER_TERMS", "Valid for 14 days, one use per member. Enter or quote the code when you order.");
const FAVS = ["Pizza", "Burgers", "Sides", "Desserts"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Tpl = { subject: string; title: string; body: string; offer: string };
type Member = {
  id: string; token: string; first_name: string; email: string;
  birthday_day: number | null; birthday_month: number | null;
  created_at: string; last_order_click_at: string | null; unsubscribed_at: string | null;
};

// Offers are set per shop in the function's secrets, so they can change without a redeploy.
const T: Record<string, Tpl> = {
  welcome: {
    subject: "Welcome to the Slice Club, {name}",
    title: "You're in, {name}",
    body: "Thanks for joining the Pizza-Liciouss Slice Club. Here's your welcome treat:",
    offer: env("OFFER_WELCOME", "10% off your next order with code SLICE10"),
  },
  winback: {
    subject: "We miss you, {name}",
    title: "It's been a while, {name}",
    body: "Your favourites are still on the menu. Here's something to tempt you back:",
    offer: env("OFFER_WINBACK", "15% off your next order with code MISSYOU15"),
  },
  winback2: {
    subject: "{name}, this one's on us",
    title: "Come back for a treat",
    body: "We'd love to cook for you again. This offer is just for you:",
    offer: env("OFFER_WINBACK2", "Free garlic bread with any pizza, code COMEBACK"),
  },
  regulars: {
    subject: "A thank-you for our regulars",
    title: "You're one of our regulars, {name}",
    body: "Thanks for ordering with us so often. Here's a members-only thank-you:",
    offer: env("OFFER_REGULARS", "Free dessert with any order over £20, code REGULAR"),
  },
  birthday: {
    subject: "Happy birthday, {name}!",
    title: "Happy birthday, {name}",
    body: "Have a brilliant day from all of us at Pizza-Liciouss. Your birthday treat:",
    offer: env("OFFER_BIRTHDAY", "A free dessert with any order this week, code BDAY"),
  },
};

// ---------- helpers ----------

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const int = (v: unknown, min: number, max: number) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
};

function cors(req: Request): Record<string, string> {
  const o = req.headers.get("origin") ?? "";
  const allow = ORIGINS.includes("*") ? "*" : ORIGINS.includes(o) ? o : ORIGINS[0] ?? "";
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type",
    Vary: "Origin",
  };
}

const json = (body: unknown, status: number, req: Request) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...cors(req) } });

const hasSecret = (req: Request, header: string, secret: string) => !!secret && req.headers.get(header) === secret;

function london(d: Date) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "numeric", day: "numeric" })
      .formatToParts(d).map((x) => [x.type, x.value]),
  );
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day) };
}

async function fetchAll<R>(table: string, cols: string, filter: (q: any) => any): Promise<R[]> {
  const out: R[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await filter(db.from(table).select(cols)).range(from, from + 999);
    if (error) throw error;
    out.push(...(data as R[]));
    if (!data || data.length < 1000) return out;
  }
}

// ---------- email ----------

function render(m: Member, kind: string, t: Tpl) {
  const fill = (s: string) => s.replaceAll("{name}", m.first_name);
  const go = `${FN_URL}/go?m=${m.token}&src=${encodeURIComponent(kind)}`;
  const unsubPage = `${SITE_URL}/unsubscribe.html?t=${m.token}`;
  const oneClick = `${FN_URL}/unsubscribe?t=${m.token}`;
  const body = esc(fill(t.body)).replace(/\n/g, "<br>");
  const html = `<!doctype html><html lang="en-GB"><body style="margin:0;background:#f6efe9;font-family:Arial,Helvetica,sans-serif;color:#1d1210">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6efe9;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:18px;overflow:hidden">
<tr><td style="background:#d4251c;padding:22px 28px;color:#ffffff;font-size:20px;font-weight:bold">Pizza-Liciouss <span style="font-weight:normal">Slice Club</span></td></tr>
<tr><td style="padding:28px">
<h1 style="margin:0 0 12px;font-size:28px;line-height:1.15;color:#1d1210">${esc(fill(t.title))}</h1>
<p style="margin:0 0 18px;font-size:16px;line-height:1.5">${body}</p>
<div style="background:#ffc94d;border-radius:14px;padding:18px 20px;font-size:20px;font-weight:bold;color:#1d110e">${esc(t.offer)}</div>
<p style="margin:10px 0 24px;font-size:13px;color:#6e5952">${esc(TERMS)}</p>
<a href="${go}" style="display:inline-block;background:#d4251c;color:#ffffff;text-decoration:none;font-weight:bold;font-size:16px;padding:14px 26px;border-radius:999px">Order now</a>
<p style="margin:22px 0 0;font-size:14px;color:#6e5952">Prefer the phone? Call ${SHOP.phone}.</p>
</td></tr>
<tr><td style="padding:18px 28px;background:#1d110e;color:#c4ada3;font-size:12px;line-height:1.6">${SHOP.legal}, ${SHOP.address}<br>You're getting this because you joined the Slice Club. <a href="${unsubPage}" style="color:#ffc94d">Unsubscribe</a></td></tr>
</table></td></tr></table></body></html>`;
  const text = `${fill(t.title)}\n\n${fill(t.body)}\n\n${t.offer}\n${TERMS}\n\nOrder now: ${go}\nOr call ${SHOP.phone}.\n\n${SHOP.legal}, ${SHOP.address}\nUnsubscribe: ${unsubPage}`;
  return { subject: fill(t.subject), html, text, oneClick };
}

async function deliver(m: Member, kind: string, t: Tpl): Promise<string | null> {
  if (!RESEND_KEY) throw new Error("RESEND_API_KEY is not set");
  const e = render(m, kind, t);
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${RESEND_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: FROM,
      to: [m.email],
      subject: e.subject,
      html: e.html,
      text: e.text,
      ...(REPLY_TO ? { reply_to: REPLY_TO } : {}),
      headers: { "List-Unsubscribe": `<${e.oneClick}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Resend ${res.status}: ${j?.message ?? "send failed"}`);
  return j?.id ?? null;
}

// Claims the (member, kind, period) slot first, so two runs can never send the same email twice.
async function sendOnce(m: Member, kind: string, period: string, t: Tpl): Promise<boolean> {
  const { data: row, error } = await db.from("pl_emails").insert({ member_id: m.id, kind, period }).select("id").single();
  if (error) {
    if (error.code === "23505") return false;
    throw error;
  }
  try {
    const id = await deliver(m, kind, t);
    await db.from("pl_emails").update({ resend_id: id }).eq("id", row.id);
    return true;
  } catch (e) {
    await db.from("pl_emails").delete().eq("id", row.id);
    throw e;
  }
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- routes ----------

async function join(req: Request) {
  const b = await req.json().catch(() => null);
  if (!b || typeof b !== "object") return json({ error: "Bad request" }, 400, req);
  if (b.company) return json({ ok: true }, 200, req); // honeypot: bots get a fake success

  const first_name = String(b.first_name ?? "").trim().slice(0, 60);
  const email = String(b.email ?? "").trim().toLowerCase();
  if (!first_name) return json({ error: "Please add your first name." }, 400, req);
  if (email.length > 160 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json({ error: "Please check your email address." }, 400, req);
  if (b.consent !== true) return json({ error: "Tick the box so we can email you your offers." }, 400, req);

  const fields = {
    first_name,
    phone: b.phone ? String(b.phone).replace(/[^\d+ ]/g, "").slice(0, 20) || null : null,
    birthday_day: int(b.birthday_day, 1, 31),
    birthday_month: int(b.birthday_month, 1, 12),
    favourites: Array.isArray(b.favourites) ? b.favourites.map(String).filter((f: string) => FAVS.includes(f)) : [],
    consent_text: String(b.consent_text ?? "").slice(0, 300) || "Yes, email me Pizza-Liciouss offers and news.",
    consent_at: new Date().toISOString(),
  };

  const { data: existing, error: findErr } = await db.from("pl_members").select("id, unsubscribed_at").eq("email", email).maybeSingle();
  if (findErr) throw findErr;
  if (existing) {
    // Already a member: never hand out their token. If they'd unsubscribed, this fresh tick re-subscribes them.
    if (existing.unsubscribed_at) {
      const { error } = await db.from("pl_members").update({ ...fields, unsubscribed_at: null }).eq("id", existing.id);
      if (error) throw error;
    }
    return json({ ok: true, existing: true }, 200, req);
  }

  const { data: m, error } = await db.from("pl_members").insert({ ...fields, email, source: "website" }).select().single();
  if (error) {
    if (error.code === "23505") return json({ ok: true, existing: true }, 200, req);
    throw error;
  }
  try {
    await sendOnce(m as Member, "welcome", "once", T.welcome);
  } catch (e) {
    console.error("welcome email failed", e);
  }
  return json({ ok: true, token: m.token }, 200, req);
}

async function go(url: URL) {
  const token = url.searchParams.get("m") ?? "";
  const src = (url.searchParams.get("src") ?? "").slice(0, 30) || null;
  if (UUID.test(token)) {
    const { error } = await db.rpc("pl_log_click", { p_token: token, p_source: src });
    if (error) console.error("click log failed", error);
  }
  return new Response(null, { status: 302, headers: { Location: ORDER_URL, "Cache-Control": "no-store" } });
}

async function unsubscribe(url: URL, req: Request) {
  const token = url.searchParams.get("t") ?? "";
  if (!UUID.test(token)) return json({ error: "That unsubscribe link isn't complete." }, 400, req);
  const { error } = await db.from("pl_members").update({ unsubscribed_at: new Date().toISOString() }).eq("token", token).is("unsubscribed_at", null);
  if (error) throw error;
  return json({ ok: true }, 200, req);
}

async function daily() {
  const now = new Date();
  const { y, m: mo, d } = london(now);
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

  const members = await fetchAll<Member>(
    "pl_members",
    "id, token, first_name, email, birthday_day, birthday_month, created_at, last_order_click_at, unsubscribed_at",
    (q) => q.is("unsubscribed_at", null).order("created_at"),
  );
  if (!members.length) return { members: 0, sent: 0 };

  const emails = await fetchAll<{ member_id: string; kind: string; period: string; sent_at: string }>(
    "pl_emails", "member_id, kind, period, sent_at", (q) => q.gte("sent_at", new Date(now.getTime() - 400 * DAY).toISOString()),
  );
  const clicks = await fetchAll<{ member_id: string }>(
    "pl_clicks", "member_id", (q) => q.gte("created_at", new Date(now.getTime() - 30 * DAY).toISOString()),
  );

  const sent = new Set(emails.map((e) => `${e.member_id}|${e.kind}|${e.period}`));
  const lastSent = new Map<string, number>();
  for (const e of emails) lastSent.set(e.member_id, Math.max(lastSent.get(e.member_id) ?? 0, Date.parse(e.sent_at)));
  const recentClicks = new Map<string, number>();
  for (const c of clicks) recentClicks.set(c.member_id, (recentClicks.get(c.member_id) ?? 0) + 1);

  const rank: Record<string, number> = { birthday: 0, winback2: 1, winback: 2, regulars: 3 };
  const queue: { m: Member; kind: string; period: string }[] = [];

  for (const m of members) {
    const isBirthday = m.birthday_month === mo &&
      (m.birthday_day === d || (mo === 2 && m.birthday_day === 29 && !leap && d === 28));
    const lastActive = Math.max(Date.parse(m.created_at), m.last_order_click_at ? Date.parse(m.last_order_click_at) : 0);
    const quietDays = Math.floor((now.getTime() - lastActive) / DAY);
    const lapseKey = new Date(lastActive).toISOString().slice(0, 10); // one win-back series per quiet spell
    const recentlyEmailed = now.getTime() - (lastSent.get(m.id) ?? 0) < QUIET_DAYS * DAY;

    let pick: { kind: string; period: string } | null = null;
    if (isBirthday) pick = { kind: "birthday", period: String(y) };
    else if (recentlyEmailed) pick = null;
    else if (quietDays >= 60) pick = { kind: "winback2", period: lapseKey };
    else if (quietDays >= 30) pick = { kind: "winback", period: lapseKey };
    else if ((recentClicks.get(m.id) ?? 0) >= 3) pick = { kind: "regulars", period: `${y}-${String(mo).padStart(2, "0")}` };

    if (pick && !sent.has(`${m.id}|${pick.kind}|${pick.period}`)) queue.push({ m, ...pick });
  }

  queue.sort((a, b) => rank[a.kind] - rank[b.kind]);
  const result = { members: members.length, due: queue.length, sent: 0, skipped: 0, failed: 0, byKind: {} as Record<string, number>, heldOver: 0 };
  for (const job of queue.slice(0, MAX_PER_RUN)) {
    try {
      if (await sendOnce(job.m, job.kind, job.period, T[job.kind])) {
        result.sent++;
        result.byKind[job.kind] = (result.byKind[job.kind] ?? 0) + 1;
      } else result.skipped++;
    } catch (e) {
      result.failed++;
      console.error(`send failed: ${job.kind} to member ${job.m.id}`, e);
    }
    await pause(550); // stay under Resend's 2 requests a second
  }
  result.heldOver = Math.max(0, queue.length - MAX_PER_RUN); // these go out tomorrow
  return result;
}

async function broadcast(req: Request) {
  const b = await req.json().catch(() => null);
  const subject = String(b?.subject ?? "").trim().slice(0, 120);
  const offer = String(b?.offer ?? "").trim().slice(0, 200);
  if (!subject || !offer) return json({ error: "subject and offer are required" }, 400, req);
  const tpl: Tpl = {
    subject,
    title: String(b?.title ?? subject).slice(0, 120),
    body: String(b?.body ?? "A members-only offer, just for the Slice Club:").slice(0, 1000),
    offer,
  };
  const members = await fetchAll<Member>(
    "pl_members",
    "id, token, first_name, email, birthday_day, birthday_month, created_at, last_order_click_at, unsubscribed_at",
    (q) => q.is("unsubscribed_at", null).order("created_at"),
  );
  if (b?.dry_run) return json({ wouldSend: Math.min(members.length, MAX_PER_RUN), members: members.length }, 200, req);

  const { y, m, d } = london(new Date());
  const slug = subject.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40);
  const period = `${y}-${m}-${d}-${slug}`;
  let sentCount = 0, failed = 0;
  for (const mem of members.slice(0, MAX_PER_RUN)) {
    try {
      if (await sendOnce(mem, "broadcast", period, tpl)) sentCount++;
    } catch (e) {
      failed++;
      console.error("broadcast send failed", mem.id, e);
    }
    await pause(550);
  }
  return json({ sent: sentCount, failed, members: members.length, notSentToday: Math.max(0, members.length - MAX_PER_RUN) }, 200, req);
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const route = url.pathname.replace(/\/+$/, "").split("/").pop();
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
  try {
    if (route === "join" && req.method === "POST") return await join(req);
    if (route === "go" && req.method === "GET") return await go(url);
    if (route === "unsubscribe" && req.method === "POST") return await unsubscribe(url, req);
    if (route === "daily" && req.method === "POST") {
      if (!hasSecret(req, "x-cron-secret", CRON_SECRET)) return json({ error: "Unauthorised" }, 401, req);
      return json(await daily(), 200, req);
    }
    if (route === "broadcast" && req.method === "POST") {
      if (!hasSecret(req, "x-admin-secret", ADMIN_SECRET)) return json({ error: "Unauthorised" }, 401, req);
      return await broadcast(req);
    }
    return json({ error: "Not found" }, 404, req);
  } catch (e) {
    console.error(e);
    return json({ error: "Something went wrong. Please try again." }, 500, req);
  }
});
