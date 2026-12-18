// Squad – „Jedno zdanie”: zamienia zdanie użytkownika na dane dropa.
// Używa tego samego klucza ANTHROPIC_API_KEY co EduSkan. Wpuszcza tylko zalogowanych użytkowników Squada
// (token Firebase sprawdzany tutaj) i niczego nie zapisuje.
import { createVerify, X509Certificate } from "node:crypto";

const PID = "squad-64cd5";
const ORIGINS = ["https://squad-64cd5.web.app", "https://squad-64cd5.firebaseapp.com", "https://localhost", "capacitor://localhost"];
const MODEL = process.env.SQUAD_MODEL || process.env.MODEL_FAST || "claude-haiku-5-5";
const LIMIT = 20; // zapytań na godzinę na osobę (w obrębie jednej instancji serwera)
const hits = new Map();
let certs = { at: 0, v: {} };

const b64 = (s) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");

async function getCerts() {
  if (Date.now() - certs.at < 36e5 && Object.keys(certs.v).length) return certs.v;
  const r = await fetch("https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com");
  if (!r.ok) throw new Error("certs");
  certs = { at: Date.now(), v: await r.json() };
  return certs.v;
}

async function verifyToken(tok) {
  const p = String(tok || "").split(".");
  if (p.length !== 3) throw new Error("fmt");
  const head = JSON.parse(b64(p[0]).toString()), pay = JSON.parse(b64(p[1]).toString());
  if (head.alg !== "RS256" || !head.kid) throw new Error("alg");
  const pem = (await getCerts())[head.kid];
  if (!pem) throw new Error("kid");
  const key = new X509Certificate(pem).publicKey;
  const ok = createVerify("RSA-SHA256").update(p[0] + "." + p[1]).verify(key, b64(p[2]));
  const now = Date.now() / 1000;
  if (!ok || pay.aud !== PID || pay.iss !== "https://securetoken.google.com/" + PID || !pay.sub || pay.exp < now || pay.iat > now + 300) throw new Error("claims");
  return pay.sub;
}

const DAYS = ["niedziela", "poniedziałek", "wtorek", "środa", "czwartek", "piątek", "sobota"];

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const origin = req.headers.origin || "";
  if (ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "content-type, authorization");
    res.setHeader("Access-Control-Max-Age", "86400");
  }
  if (req.method === "OPTIONS") return res.status(204).end();
  const key = process.env.ANTHROPIC_API_KEY;
  if (req.method === "GET") return res.status(200).json({ ok: !!key });
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "method" });
  if (!key) return res.status(503).json({ ok: false, error: "off" });

  let uid;
  try { uid = await verifyToken((req.headers.authorization || "").replace(/^Bearer\s+/i, "")); }
  catch (e) { return res.status(401).json({ ok: false, error: "auth" }); }

  const now = Date.now(), h = (hits.get(uid) || []).filter((x) => now - x < 36e5);
  if (h.length >= LIMIT) return res.status(429).json({ ok: false, error: "limit" });
  h.push(now); hits.set(uid, h); if (hits.size > 5000) hits.clear();

  const b = req.body || {};
  const text = String(b.text || "").trim().slice(0, 300);
  if (!text) return res.status(400).json({ ok: false, error: "empty" });
  const names = (Array.isArray(b.names) ? b.names : []).slice(0, 80).map((x) => String(x).slice(0, 30)).filter(Boolean);
  const today = /^\d{4}-\d{2}-\d{2}$/.test(b.today) ? b.today : new Date().toISOString().slice(0, 10);
  const dow = DAYS[new Date(today + "T12:00:00Z").getUTCDay()];

  const system = `Zamieniasz jedno zdanie użytkownika (w dowolnym języku) na dane towarzyskiego spotkania. Zwróć WYŁĄCZNIE obiekt JSON, bez komentarza:
{"title":string,"date":"YYYY-MM-DD"|null,"time":"HH:MM"|null,"place":string|null,"people":string[]}
Dziś jest ${today} (${dow}).
- title: krótka nazwa wydarzenia w języku użytkownika, 1–3 słowa, wielka litera na początku, bez osób, daty i miejsca (np. "Kino", "Grill", "Bieganie").
- date: nazwa dnia = najbliższy nadchodzący taki dzień (jeśli to ten sam dzień tygodnia co dziś, to dziś); "jutro", "pojutrze", "w weekend" = najbliższa sobota. Brak dnia: null.
- time: 24h. "rano"=09:00, "w południe"=12:00, "po południu"=16:00, "wieczorem"=19:00. Brak godziny: null.
- place: miejsce tylko jeśli zostało podane, inaczej null. Nie wymyślaj.
- people: imiona osób ze zdania dopasowane do listy kontaktów poniżej (odmienione imię sprowadź do formy z listy, np. "z Kasią" → "Kasia"). Tylko wartości z listy, inne pomijaj.`;
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model: MODEL, max_tokens: 300, system,
        messages: [{ role: "user", content: "Kontakty: " + JSON.stringify(names) + "\nZdanie: " + text }],
      }),
    });
    if (!r.ok) {
      let em = ""; try { const e = await r.json(); em = (e.error && e.error.message) || ""; } catch (_) {}
      return res.status(r.status === 429 || r.status === 529 ? 429 : 502).json({ ok: false, error: ("upstream " + r.status + " " + em).slice(0, 110) });
    }
    const d = await r.json();
    const raw = (d.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) return res.status(502).json({ ok: false, error: "parse" });
    const j = JSON.parse(m[0]);
    const low = new Map(names.map((n) => [n.toLowerCase(), n]));
    const out = {
      ok: true,
      title: String(j.title || "").trim().slice(0, 40).replace(/^./, (c) => c.toUpperCase()),
      date: /^\d{4}-\d{2}-\d{2}$/.test(j.date) ? j.date : null,
      time: /^([01]\d|2[0-3]):[0-5]\d$/.test(j.time) ? j.time : null,
      place: j.place ? String(j.place).trim().slice(0, 80) : null,
      people: [...new Set((Array.isArray(j.people) ? j.people : []).map((x) => low.get(String(x).toLowerCase())).filter(Boolean))],
    };
    if (!out.title) return res.status(502).json({ ok: false, error: "parse" });
    return res.status(200).json(out);
  } catch (e) {
    return res.status(502).json({ ok: false, error: "network" });
  }
}
