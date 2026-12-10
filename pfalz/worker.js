/* pfalz-flights: flight alerts server for the "שגיא בפאלץ" app.
   Runs as a Cloudflare Worker on the free plan.

   What it does:
   - Pulls live flight status from one central flight-data service that covers all airlines.
     Whichever secret is set picks the service:
       FA_KEY       = FlightAware AeroAPI (recommended)
       ADB_KEY      = AeroDataBox through API.market
       RAPIDAPI_KEY = AeroDataBox through RapidAPI
   - Sends Web Push notifications to the phones that turned alerts on: gate, terminal, delay,
     boarding, departure, landing, baggage belt, cancellation. It also sends the trip's own
     ground reminders (check-in, leaving, returning the car).
   - Generic: each phone tells the server which flights and reminders it wants, so the same
     server works for any trip and any flight.

   Setup (Cloudflare dashboard):
     KV namespace bound as variable KV
     one secret from the list above
     a Cron Trigger every 5 minutes (star-slash-5 then four stars)
   Check it at /health

   It polls the service sparingly: about 40 lookups per flight. There is a hard monthly cap
   (MONTHLY_CAP), so it never goes past the service's free allowance. */

const APP_URL = "https://avshisagi.github.io/avatar-selector-demo/pfalz/";
const H = 3600e3, M = 60e3, D = 24 * H;
const CAP = { fa: 500, adb: 180, rapid: 280 };          // lookups per month (FlightAware: 500 x $0.005 = $2.50, under the $5 free credit)
const PROV_NAME = { fa: "FlightAware AeroAPI", adb: "AeroDataBox (API.market)", rapid: "AeroDataBox (RapidAPI)" };
const MAX_SUBS = 40, MAX_FLIGHTS = 6, MAX_REM = 12;
const PUSH_HOSTS = ["fcm.googleapis.com", "push.services.mozilla.com", "push.apple.com", "notify.windows.com"];
const DEFAULT_TEST = [{ f: "LH694", date: "2026-12-13" }, { f: "LH695", date: "2026-12-10" }];

/* ---------------- small helpers ---------------- */
const enc = new TextEncoder();
const ms = (iso) => (iso ? Date.parse(iso) : NaN) || 0;
const clean = (v) => (v === undefined || v === null || String(v).trim() === "" ? null : String(v).trim());
const sleep = (t) => new Promise((r) => setTimeout(r, t));
const monthOf = (t) => new Date(t).toISOString().slice(0, 7);
const dateMid = (date) => Date.parse(date + "T12:00:00Z");

function b64uEnc(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64uDec(str) {
  const s = String(str).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(s + "===".slice((s.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function concat(...parts) {
  const n = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
function hhmm(iso, tz) {
  const t = ms(iso);
  if (!t) return "";
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone: tz || "UTC", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(t));
  } catch (e) {
    return new Date(t).toISOString().slice(11, 16);
  }
}
function toISO(s) {
  // AeroDataBox gives "2026-12-13 13:10Z"
  if (!s) return null;
  const t = Date.parse(String(s).replace(" ", "T"));
  return t ? new Date(t).toISOString() : null;
}

/* ---------------- KV ---------------- */
async function getJSON(env, key, def) {
  try {
    const v = await env.KV.get(key, "json");
    return v === null || v === undefined ? def : v;
  } catch (e) {
    return def;
  }
}
const putJSON = (env, key, val) => env.KV.put(key, JSON.stringify(val));
const freshState = () => ({ v: 1, beat: 0, usage: { m: "", n: 0 }, fl: {}, sent: {} });

/* ---------------- flight data providers ---------------- */
function provider(env) {
  if (env.FA_KEY) return "fa";
  if (env.ADB_KEY) return "adb";
  if (env.RAPIDAPI_KEY) return "rapid";
  return null;
}
function capOf(env, p) {
  const c = Number(env.MONTHLY_CAP);
  return c > 0 ? c : CAP[p] || 100;
}
function budgetLeft(st, env, p, now) {
  const m = monthOf(now);
  if (!st.usage || st.usage.m !== m) st.usage = { m, n: 0 };
  return capOf(env, p) - st.usage.n;
}

class SoftError extends Error {}

async function lookup(env, f, date, now) {
  const p = provider(env);
  if (!p) throw new SoftError("no-key");
  if (p === "fa") {
    // AeroAPI only answers from 10 days back to 2 days ahead
    const mid = dateMid(date);
    const start = Math.max(mid - 20 * H, now - 9 * D);
    const end = Math.min(mid + 20 * H, now + 47 * H);
    if (end <= start || end < mid - 2 * H) throw new SoftError("too-early");
    const iso = (t) => new Date(t).toISOString().slice(0, 19) + "Z";
    const url = `https://aeroapi.flightaware.com/aeroapi/flights/${encodeURIComponent(f)}?ident_type=designator&start=${iso(start)}&end=${iso(end)}`;
    const r = await fetch(url, { headers: { "x-apikey": env.FA_KEY, Accept: "application/json" } });
    if (!r.ok) throw new Error("FlightAware HTTP " + r.status + (r.status === 401 ? " (key)" : ""));
    const j = await r.json();
    return pickFA(j.flights || [], date);
  }
  const base = p === "adb" ? "https://prod.api.market/api/v1/aedbx/aerodatabox" : "https://aerodatabox.p.rapidapi.com";
  const headers = p === "adb"
    ? { "x-api-market-key": env.ADB_KEY, Accept: "application/json" }
    : { "X-RapidAPI-Key": env.RAPIDAPI_KEY, "X-RapidAPI-Host": "aerodatabox.p.rapidapi.com", Accept: "application/json" };
  const url = `${base}/flights/number/${encodeURIComponent(f)}/${date}?dateLocalRole=Departure&withAircraftImage=false&withLocation=false`;
  const r = await fetch(url, { headers });
  if (r.status === 204 || r.status === 404) return null;
  if (!r.ok) throw new Error("AeroDataBox HTTP " + r.status + (r.status === 401 || r.status === 403 ? " (key)" : ""));
  const j = await r.json();
  const arr = Array.isArray(j) ? j : j && Array.isArray(j.items) ? j.items : [];
  return pickADB(arr);
}

function pickFA(list, date) {
  if (!list.length) return null;
  const mid = dateMid(date);
  let best = null, bestScore = Infinity;
  for (const x of list) {
    const s = ms(x.scheduled_out || x.scheduled_off);
    if (!s) continue;
    let local = "";
    try {
      local = new Intl.DateTimeFormat("en-CA", { timeZone: (x.origin && x.origin.timezone) || "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(s));
    } catch (e) {}
    const score = (local === date ? 0 : 1e12) + Math.abs(s - mid);
    if (score < bestScore) { bestScore = score; best = x; }
  }
  return best ? normFA(best) : null;
}
function normFA(x) {
  const o = x.origin || {}, d = x.destination || {};
  const departed = !!(x.actual_out || x.actual_off);
  const landed = !!(x.actual_on || x.actual_in);
  return {
    prov: "fa",
    depIata: clean(o.code_iata || o.code), arrIata: clean(d.code_iata || d.code),
    depTz: clean(o.timezone), arrTz: clean(d.timezone),
    sDep: x.scheduled_out || x.scheduled_off || null, eDep: x.estimated_out || x.estimated_off || null, aDep: x.actual_off || x.actual_out || null,
    sArr: x.scheduled_in || x.scheduled_on || null, eArr: x.estimated_in || x.estimated_on || null, aArr: x.actual_on || x.actual_in || null,
    depTerm: clean(x.terminal_origin), depGate: clean(x.gate_origin), checkIn: null,
    arrTerm: clean(x.terminal_destination), arrGate: clean(x.gate_destination), belt: clean(x.baggage_claim),
    status: x.cancelled ? "cancelled" : x.diverted ? "diverted" : landed ? "landed" : departed ? "departed" : "scheduled",
    text: clean(x.status),
  };
}
const ADB_STATUS = {
  Unknown: "scheduled", Expected: "scheduled", CheckIn: "scheduled", Delayed: "scheduled",
  Boarding: "boarding", GateClosed: "boarding",
  Departed: "departed", EnRoute: "departed", Approaching: "departed",
  Arrived: "landed", Canceled: "cancelled", CanceledUncertain: "cancelled", Diverted: "diverted",
};
function pickADB(list) {
  const x = list.find((f) => !f.isCargo && f.codeshareStatus !== "IsCodeshared") || list[0];
  return x ? normADB(x) : null;
}
function normADB(x) {
  const d = x.departure || {}, a = x.arrival || {};
  const t = (o) => (o && o.utc ? toISO(o.utc) : null);
  const status = ADB_STATUS[x.status] || "scheduled";
  const departed = status === "departed" || status === "landed" || status === "diverted";
  const landed = status === "landed";
  return {
    prov: "adb",
    depIata: clean(d.airport && d.airport.iata), arrIata: clean(a.airport && a.airport.iata),
    depTz: clean(d.airport && d.airport.timeZone), arrTz: clean(a.airport && a.airport.timeZone),
    sDep: t(d.scheduledTime), eDep: t(d.revisedTime) || t(d.predictedTime), aDep: departed ? t(d.runwayTime) || t(d.revisedTime) : null,
    sArr: t(a.scheduledTime), eArr: t(a.revisedTime) || t(a.predictedTime), aArr: landed ? t(a.runwayTime) || t(a.revisedTime) : null,
    depTerm: clean(d.terminal), depGate: clean(d.gate), checkIn: clean(d.checkInDesk),
    arrTerm: clean(a.terminal), arrGate: clean(a.gate), belt: clean(a.baggageBelt),
    status, text: clean(x.status),
  };
}

/* ---------------- when to ask the service again ---------------- */
// Returns ms between lookups for this flight right now, or null = do not ask.
function interval(rec, fl, now) {
  const n = rec.n;
  const mid = dateMid(fl.date);
  if (!n) {
    if (now < mid - 40 * H || now > mid + 2 * D) return null;
    return rec.err ? 3 * H : 0;
  }
  if (n.status === "cancelled") return now < (ms(n.sDep) || mid) ? 2 * H : null;
  const S = ms(n.eDep) || ms(n.sDep), A = ms(n.eArr) || ms(n.sArr);
  if (!S) return 3 * H;
  if (n.status === "landed") {
    const land = ms(n.aArr) || A || now;
    return !n.belt && (rec.post || 0) < 2 && now - land < 90 * M ? 10 * M : null;
  }
  if (n.status === "departed" || n.status === "diverted") {
    if (A && now > A + 3 * H) return null;
    return A && now >= A - 45 * M ? 10 * M : 60 * M;
  }
  if (now < S - 30 * H) return 12 * H;
  if (now < S - 4 * H) return 3 * H;
  if (now < S - 90 * M) return 30 * M;
  if (now < S + 6 * H) return 10 * M;
  if (now < S + D) return 60 * M;
  return null;
}
function due(rec, fl, now) {
  const iv = interval(rec, fl, now);
  return iv !== null && (!rec.fetched || now - rec.fetched >= iv - 30e3);
}

/* ---------------- what changed (Hebrew messages) ---------------- */
const isDeparted = (n) => n.status === "departed" || n.status === "landed" || n.status === "diverted";
const tzName = (tz) => (tz === "Asia/Jerusalem" ? "שעון ישראל" : "שעון מקומי");
const AIRPORT_HE = { TLV: "נתב״ג", FRA: "פרנקפורט", MUC: "מינכן", ETM: "רמון" };
const apName = (iata) => (iata ? AIRPORT_HE[iata] || iata : "");
function delayMin(n) {
  const s = ms(n.sDep), e = ms(n.eDep);
  return s && e ? Math.round((e - s) / M) : 0;
}

// A short line about a flight, used in reminders and in the app: "LH694 בזמן: המראה 14:10, טרמינל 1, שער Z25"
function summary(f, n) {
  if (!n) return "";
  if (n.status === "cancelled") return `${f} בוטלה`;
  if (n.status === "landed") return `${f} נחתה ב-${hhmm(n.aArr, n.arrTz)}` + (n.belt ? `, מסוע ${n.belt}` : "");
  if (n.status === "departed") return `${f} בדרך: נחיתה ב-${hhmm(n.eArr || n.sArr, n.arrTz)}`;
  const dm = delayMin(n);
  const st = dm >= 10 ? `באיחור ${dm} דק׳` : dm <= -10 ? "מוקדמת" : "בזמן";
  const dep = hhmm(n.eDep || n.sDep, n.depTz);
  return `${f} ${st}: המראה ${dep}` + (n.depTerm ? `, טרמינל ${n.depTerm}` : "") + (n.depGate ? `, שער ${n.depGate}` : "");
}

// Compares new data with what was already announced (rec.mark) and returns events to send.
function detect(rec, n, fl, now) {
  const f = fl.f;
  const S = ms(n.sDep);
  const est = ms(n.eDep) || S;
  let mk = rec.mark;
  if (!mk) {
    // first look at this flight: remember the current picture, do not announce old news
    mk = rec.mark = {
      est, term: n.depTerm, gate: isDeparted(n) ? n.depGate : null, checkIn: null,
      boarded: n.status === "boarding" || isDeparted(n), dep: isDeparted(n), land: n.status === "landed",
      belt: n.status === "landed" ? n.belt : null, cancel: false, divert: n.status === "diverted",
    };
  }
  const ev = [];
  const depT = hhmm(n.eDep || n.sDep, n.depTz);
  const close = S && S - now < 6 * H;

  if (n.status === "cancelled" && !mk.cancel) {
    mk.cancel = true;
    ev.push({ k: "cancel", p: 0, t: "הטיסה בוטלה", b: `${f} בוטלה. כדאי לבדוק מיד באפליקציה של חברת התעופה מה הטיסה החלופית.` });
  }
  if (n.status === "diverted" && !mk.divert) {
    mk.divert = true;
    ev.push({ k: "divert", p: 1, t: "הטיסה הוסטה", b: `${f} הוסטה לשדה אחר. פרטים באפליקציה של חברת התעופה.` });
  }
  if (!isDeparted(n) && n.status !== "cancelled") {
    if (n.depTerm && mk.term && n.depTerm !== mk.term) {
      ev.push({ k: "term", p: 6, t: `שינוי טרמינל: ${n.depTerm}`, b: `הטרמינל עכשיו ${n.depTerm}, במקום ${mk.term}.` });
    }
    if (n.depTerm) mk.term = n.depTerm;
    if (n.depGate && n.depGate !== mk.gate && close) {
      const was = mk.gate;
      ev.push(was
        ? { k: "gate", p: 4, t: `שינוי שער: ${n.depGate}`, b: `השער עכשיו ${n.depGate}, במקום ${was}. המראה ${depT}.` }
        : { k: "gate", p: 4, t: `שער ${n.depGate}`, b: `השער נקבע: ${n.depGate}` + (n.depTerm ? `, טרמינל ${n.depTerm}` : "") + `. המראה ${depT}.` });
      mk.gate = n.depGate;
    }
    if (est && mk.est && Math.abs(est - mk.est) >= 10 * M) {
      const dm = S ? Math.round((est - S) / M) : 0;
      const sched = hhmm(n.sDep, n.depTz);
      if (dm >= 10) ev.push({ k: "time", p: 5, t: `עיכוב: המראה ב-${depT}`, b: `ההמראה נדחתה ל-${depT}, במקום ${sched} (${dm} דק׳).` });
      else if (dm <= -10) ev.push({ k: "time", p: 5, t: `הקדמה: המראה ב-${depT}`, b: `ההמראה הוקדמה ל-${depT}, במקום ${sched}.` });
      else ev.push({ k: "time", p: 5, t: `חזרה לזמן: המראה ב-${depT}`, b: `ההמראה חזרה לזמן המקורי: ${depT}.` });
      mk.est = est;
    }
    if (n.checkIn && n.checkIn !== mk.checkIn && close) {
      ev.push({ k: "desk", p: 7, t: `דלפקי צ׳ק-אין: ${n.checkIn}`, b: `צ׳ק-אין והפקדת מזוודות: דלפקים ${n.checkIn}.` });
      mk.checkIn = n.checkIn;
    }
    if (n.status === "boarding" && !mk.boarded) {
      mk.boarded = true;
      ev.push({ k: "board", p: 3, t: "עלייה למטוס", b: "העלייה למטוס התחילה" + (n.depGate ? ` בשער ${n.depGate}` : "") + "." });
    }
  }
  if (isDeparted(n) && !mk.dep) {
    mk.dep = true; mk.boarded = true;
    const arr = hhmm(n.eArr || n.sArr, n.arrTz);
    ev.push({ k: "dep", p: 2, t: "יצאנו לדרך ✈️", b: "הטיסה יצאה" + (arr ? `. נחיתה משוערת ב-${arr} (${tzName(n.arrTz)}).` : ".") });
  }
  if (n.status === "landed" && !mk.land) {
    mk.land = true;
    let b = `נחיתה ב-${hhmm(n.aArr, n.arrTz)}` + (n.arrIata ? ` ב${AIRPORT_HE[n.arrIata] ? "" : "-"}${apName(n.arrIata)}` : "") + (n.arrTerm ? `, טרמינל ${n.arrTerm}` : "") + ".";
    if (n.belt) { b += ` מזוודות: מסוע ${n.belt}.`; mk.belt = n.belt; }
    ev.push({ k: "land", p: 1, t: "נחתנו", b });
  }
  if (n.status === "landed" && n.belt && n.belt !== mk.belt) {
    ev.push({ k: "belt", p: 8, t: `מזוודות: מסוע ${n.belt}`, b: `המזוודות יגיעו למסוע ${n.belt}.` });
    mk.belt = n.belt;
  }
  return ev.sort((a, b) => a.p - b.p);
}

// Several changes in one look become one notification.
function eventsToMsg(fl, ev) {
  const first = ev[0];
  const label = fl.label || fl.f;
  return {
    title: `${label} · ${first.t}`,
    body: ev.map((e) => e.b).filter(Boolean).join("\n"),
    tag: `${fl.f}-${first.k}`,
    url: "#today",
    urgent: first.k === "cancel" || first.k === "gate" || first.k === "board" || first.k === "divert",
  };
}

/* ---------------- Web Push (RFC 8291 + VAPID RFC 8292), WebCrypto only ---------------- */
async function getVapid(env) {
  const v = await getJSON(env, "vapid", null);
  if (v && v.jwk && v.pub) return v;
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const j = await crypto.subtle.exportKey("jwk", kp.privateKey);
  const pub = b64uEnc(new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey)));
  const nv = { jwk: { kty: j.kty, crv: j.crv, x: j.x, y: j.y, d: j.d }, pub, at: Date.now() };
  await putJSON(env, "vapid", nv);
  return nv;
}
async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, len * 8));
}
async function encryptPayload(sub, plain) {
  const uaPub = b64uDec(sub.keys.p256dh), auth = b64uDec(sub.keys.auth);
  const as = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", as.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(auth, secret, concat(enc.encode("WebPush: info\0"), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, concat(plain, new Uint8Array([2]))));
  const head = new Uint8Array(21 + asPub.length);
  head.set(salt, 0);
  new DataView(head.buffer).setUint32(16, 4096);
  head[20] = asPub.length;
  head.set(asPub, 21);
  return concat(head, ct);
}
function jwtSigner(vap) {
  let keyP = null;
  const cache = new Map();
  return async (endpoint) => {
    const aud = new URL(endpoint).origin;
    if (cache.has(aud)) return cache.get(aud);
    if (!keyP) keyP = crypto.subtle.importKey("jwk", vap.jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    const head = b64uEnc(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
    const claims = b64uEnc(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: APP_URL })));
    const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, await keyP, enc.encode(head + "." + claims));
    const auth = `vapid t=${head}.${claims}.${b64uEnc(new Uint8Array(sig))}, k=${vap.pub}`;
    cache.set(aud, auth);
    return auth;
  };
}
async function pushOne(sub, msg, sign, ttl) {
  const body = await encryptPayload(sub, enc.encode(JSON.stringify(msg)));
  const r = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      TTL: String(ttl || 3 * 3600),
      Urgency: "high",
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      Authorization: await sign(sub.endpoint),
    },
    body,
  });
  return r.status;
}

/* ---------------- subscriptions ---------------- */
function okEndpoint(u) {
  try {
    const x = new URL(u);
    return x.protocol === "https:" && PUSH_HOSTS.some((h) => x.hostname === h || x.hostname.endsWith("." + h));
  } catch (e) {
    return false;
  }
}
function validSub(s) {
  if (!s || typeof s !== "object" || !okEndpoint(s.endpoint) || !s.keys) return null;
  try {
    const p = b64uDec(s.keys.p256dh), a = b64uDec(s.keys.auth);
    if (p.length !== 65 || p[0] !== 4 || a.length !== 16) return null;
  } catch (e) {
    return null;
  }
  return { endpoint: String(s.endpoint), keys: { p256dh: String(s.keys.p256dh), auth: String(s.keys.auth) } };
}
const str = (v, n) => (v === undefined || v === null ? "" : String(v).slice(0, n));
function cleanFlights(list) {
  const out = [];
  for (const x of Array.isArray(list) ? list : []) {
    const f = str(x && x.f, 8).toUpperCase().replace(/\s+/g, "");
    const date = str(x && x.date, 10);
    if (!/^[A-Z0-9]{2,3}\d{1,4}[A-Z]?$/.test(f) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    out.push({ f, date, label: str(x.label, 40) || null });
    if (out.length >= 4) break;
  }
  return out;
}
function cleanRem(list) {
  const out = [];
  for (const x of Array.isArray(list) ? list : []) {
    const at = ms(x && x.at);
    const id = str(x && x.id, 30).replace(/[^\w-]/g, "");
    if (!at || !id || !x.title) continue;
    const url = str(x.url, 100);
    out.push({ id, at: new Date(at).toISOString(), title: str(x.title, 80), body: str(x.body, 300), url: url.startsWith("#") ? url : "#today" });
    if (out.length >= MAX_REM) break;
  }
  return out;
}

/* ---------------- the 5-minute run ---------------- */
function trackedFlights(subs) {
  const map = new Map();
  for (const s of subs) for (const fl of s.flights || []) {
    const k = fl.f + "|" + fl.date;
    if (!map.has(k)) map.set(k, fl);
  }
  return [...map.entries()].slice(0, MAX_FLIGHTS);
}
function fillPlaceholders(text, st) {
  return String(text || "").replace(/\{([A-Z0-9]{2,8})\}/g, (m, f) => {
    const k = Object.keys(st.fl).find((x) => x.startsWith(f + "|") && st.fl[x].n);
    return k ? summary(f, st.fl[k].n) : "";
  }).replace(/\s+\./g, ".").replace(/[ \t]{2,}/g, " ").trim();
}

async function poll(env, st, k, fl, now) {
  const rec = st.fl[k] || (st.fl[k] = {});
  rec.fetched = now;
  st.usage.n++;
  try {
    const n = await lookup(env, fl.f, fl.date, now);
    if (!n) { rec.err = "no-data"; return []; }
    rec.err = null;
    if (rec.n && rec.n.status === "landed" && n.status === "landed") rec.post = (rec.post || 0) + 1;
    const ev = detect(rec, n, fl, now);
    rec.n = n;
    return ev;
  } catch (e) {
    if (e instanceof SoftError) st.usage.n--;  // nothing was asked from the service
    rec.err = String((e && e.message) || e).slice(0, 120);
    return [];
  }
}

async function tick(env, now = Date.now()) {
  const [subs, st0] = await Promise.all([getJSON(env, "subs", []), getJSON(env, "state", null)]);
  const st = st0 || freshState();
  let dirty = !st0;
  const p = provider(env);
  const out = []; // {msg, to: endpoint[], ttl}

  // 1. flights
  let asked = 0;
  for (const [k, fl] of trackedFlights(subs)) {
    const rec = st.fl[k] || {};
    if (!p || !due(rec, fl, now)) continue;
    if (budgetLeft(st, env, p, now) <= 0) { st.capHit = now; dirty = true; break; }
    if (asked && p !== "fa") await sleep(1100); // AeroDataBox: 1 request per second
    asked++;
    const ev = await poll(env, st, k, fl, now);
    dirty = true;
    if (ev.length) {
      out.push({ msg: eventsToMsg(fl, ev), to: subsOf(subs, k), ttl: 3 * 3600 });
    }
  }

  // 2. the trip's own reminders
  const dueRem = new Map();
  for (const s of subs) for (const r of s.rem || []) {
    const at = ms(r.at), key = r.id + "|" + r.at;
    if (now >= at && now < at + H && !st.sent[key]) {
      if (!dueRem.has(key)) dueRem.set(key, { r, to: [] });
      dueRem.get(key).to.push(s.endpoint);
    }
  }
  for (const [key, { r, to }] of dueRem) {
    st.sent[key] = now;
    dirty = true;
    out.push({ msg: { title: r.title, body: fillPlaceholders(r.body, st), tag: "rem-" + r.id, url: r.url || "#today" }, to, ttl: H });
  }

  // 3. send
  const gone = await deliver(env, st, subs, out, now);
  if (out.length) dirty = true;

  // 4. housekeeping: old reminders, flights nobody follows any more, heartbeat
  for (const key of Object.keys(st.sent)) if (now - st.sent[key] > 4 * D) { delete st.sent[key]; dirty = true; }
  const live = new Set(trackedFlights(subs).map((x) => x[0]));
  for (const k of Object.keys(st.fl)) {
    if (!live.has(k) && now - (st.fl[k].fetched || 0) > 4 * D) { delete st.fl[k]; dirty = true; }
  }
  if (now - (st.beat || 0) > 55 * M) { st.beat = now; dirty = true; }
  if (dirty) await putJSON(env, "state", st);
  await dropGone(env, gone);
  return { out, st, gone: [...gone] };
}

// Sends each message to its phones. Returns the endpoints that no longer exist.
async function deliver(env, st, subs, out, now) {
  const gone = new Set();
  if (!out.length) return gone;
  const sign = jwtSigner(await getVapid(env));
  const byEp = new Map(subs.map((s) => [s.endpoint, s]));
  const jobs = [];
  for (const o of out) for (const ep of o.to) {
    const s = byEp.get(ep);
    if (s) jobs.push(pushOne(s, o.msg, sign, o.ttl).then((code) => { if (code === 404 || code === 410) gone.add(ep); return code; }, () => 0));
  }
  const codes = await Promise.all(jobs);
  st.lastPush = { at: now, n: codes.length, ok: codes.filter((c) => c >= 200 && c < 300).length };
  return gone;
}
async function dropGone(env, gone) {
  if (!gone.size) return;
  const fresh = await getJSON(env, "subs", []);
  await putJSON(env, "subs", fresh.filter((s) => !gone.has(s.endpoint)));
}
const subsOf = (subs, k) => subs.filter((s) => (s.flights || []).some((x) => x.f + "|" + x.date === k)).map((s) => s.endpoint);

/* ---------------- HTTP ---------------- */
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
async function readBody(req) {
  const t = await req.text();
  if (t.length > 20000) throw new Error("too-big");
  return JSON.parse(t || "{}");
}

async function routeSubscribe(env, req) {
  const b = await readBody(req);
  const sub = validSub(b.sub);
  if (!sub) return json({ ok: false, error: "bad-subscription" }, 400);
  const rec = { ...sub, who: str(b.who, 30), flights: cleanFlights(b.flights), rem: cleanRem(b.rem), added: Date.now() };
  let subs = await getJSON(env, "subs", []);
  subs = subs.filter((s) => s.endpoint !== sub.endpoint);
  subs.push(rec);
  if (subs.length > MAX_SUBS) subs = subs.slice(subs.length - MAX_SUBS);
  await putJSON(env, "subs", subs);
  return json({ ok: true, flights: rec.flights.length, reminders: rec.rem.length, devices: subs.length });
}
async function routeUnsubscribe(env, req) {
  const b = await readBody(req);
  const subs = await getJSON(env, "subs", []);
  const left = subs.filter((s) => s.endpoint !== (b.endpoint || (b.sub && b.sub.endpoint)));
  if (left.length !== subs.length) await putJSON(env, "subs", left);
  return json({ ok: true });
}
async function routeTest(env, req) {
  const b = await readBody(req);
  const sub = validSub(b.sub);
  if (!sub) return json({ ok: false, error: "bad-subscription" }, 400);
  const st = (await getJSON(env, "state", null)) || freshState();
  const flights = cleanFlights(b.flights);
  const line = flights.map((fl) => { const r = st.fl[fl.f + "|" + fl.date]; return r && r.n ? summary(fl.f, r.n) : ""; }).filter(Boolean)[0] || "";
  const vap = await getVapid(env);
  const code = await pushOne(sub, {
    title: "ההתראות עובדות ✅",
    body: (b.who ? str(b.who, 30) + ", " : "") + "כך יגיעו עדכוני הטיסה: שער, עיכוב, המראה ונחיתה." + (line ? "\n" + line : ""),
    tag: "test", url: "#tools",
  }, jwtSigner(vap), 600).catch(() => 0);
  return json({ ok: code >= 200 && code < 300, code });
}
async function routeStatus(env, url) {
  const st = (await getJSON(env, "state", null)) || freshState();
  const want = (url.searchParams.get("f") || "").toUpperCase().split(",").filter(Boolean);
  const flights = [];
  for (const [k, rec] of Object.entries(st.fl)) {
    const [f, date] = k.split("|");
    if (want.length && !want.includes(f)) continue;
    flights.push({ f, date, fetched: rec.fetched || null, err: rec.err || null, summary: summary(f, rec.n), delay: rec.n ? delayMin(rec.n) : 0, ...(rec.n || {}) });
  }
  const p = provider(env);
  return json({ now: Date.now(), beat: st.beat || null, src: p === "fa" ? "FlightAware" : p ? "AeroDataBox" : null, flights });
}

async function routeHealth(env, url) {
  const rows = [];
  const row = (ok, text) => rows.push({ ok, text });
  const now = Date.now();
  if (!env.KV) {
    row(false, "לא נמצא חיבור לאחסון. בהגדרות ה-Worker מוסיפים Binding מסוג KV namespace, ושם המשתנה KV (באותיות גדולות).");
    return htmlPage(rows);
  }
  let st, subs;
  try {
    [st, subs] = await Promise.all([getJSON(env, "state", null), getJSON(env, "subs", [])]);
    row(true, "האחסון (KV) מחובר.");
  } catch (e) {
    row(false, "האחסון לא עונה: " + (e.message || e));
    return htmlPage(rows);
  }
  st = st || freshState();
  const p = provider(env);
  if (!p) {
    row(false, "לא הוגדר מפתח לשירות נתוני הטיסות. מוסיפים Secret בשם FA_KEY (FlightAware) או ADB_KEY (AeroDataBox).");
  } else {
    row(true, "שירות נתוני הטיסות: " + PROV_NAME[p] + ".");
    // one live lookup, at most every 10 minutes
    const q = url.searchParams.get("f"), qd = url.searchParams.get("d");
    const cands = q && qd ? cleanFlights([{ f: q, date: qd }]) : trackedFlights(subs).map((x) => x[1]).concat(DEFAULT_TEST);
    const fl = cands.find((c) => now >= dateMid(c.date) - 40 * H && now <= dateMid(c.date) + 9 * D);
    if (fl) {
      const k = fl.f + "|" + fl.date;
      let rec = st.fl[k];
      if ((!rec || !rec.fetched || now - rec.fetched > 10 * M || rec.err) && budgetLeft(st, env, p, now) > 0) {
        const ev = await poll(env, st, k, fl, now);
        // anything new found here goes out to the phones, like in the 5-minute run
        const sent = ev.length ? await deliver(env, st, subs, [{ msg: eventsToMsg(fl, ev), to: subsOf(subs, k), ttl: 3 * 3600 }], now) : new Set();
        await putJSON(env, "state", st);
        await dropGone(env, sent);
        rec = st.fl[k];
      }
      if (rec && rec.n) {
        const n = rec.n;
        row(true, `נתונים חיים מגיעים: ${fl.f} ${n.depIata || ""}→${n.arrIata || ""}, ${fl.date}. ${summary(fl.f, n)}.`);
      } else if (rec && rec.err) {
        const e = rec.err;
        row(false, `בדיקת ${fl.f}: ` + (/\(key\)/.test(e) ? "המפתח לא התקבל. כדאי לבדוק שהעתקת אותו במלואו." : e === "no-data" ? "השירות לא מצא את הטיסה עדיין. ננסה שוב בהמשך." : e));
      }
    }
    const left = budgetLeft(st, env, p, now);
    row(left > 20, `פניות לשירות החודש: ${capOf(env, p) - left} מתוך ${capOf(env, p)} (תקרה קשיחה, כדי לא לעבור את החינמי).`);
  }
  try {
    const v = await getVapid(env);
    row(true, "מפתח ההתראות מוכן" + (v.at && now - v.at < 60e3 ? " (נוצר עכשיו)." : "."));
  } catch (e) {
    row(false, "לא הצלחתי ליצור מפתח התראות: " + (e.message || e));
  }
  if (st.beat) {
    const min = Math.round((now - st.beat) / M);
    row(min < 70, min < 70 ? "הבדיקה האוטומטית רצה (Cron)." : `הבדיקה האוטומטית לא רצה כבר ${min} דקות. כדאי לבדוק את ה-Cron Trigger.`);
  } else {
    row(null, "הבדיקה האוטומטית עוד לא רצה. אם הוספת Cron Trigger, היא תרוץ בתוך 5 דקות. רעננו את הדף אחר כך.");
  }
  row(null, `מכשירים שהפעילו התראות: ${subs.length}.`);
  return htmlPage(rows);
}
function htmlPage(rows) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const allOk = rows.every((r) => r.ok !== false);
  const li = rows.map((r) => `<li><span>${r.ok === true ? "✅" : r.ok === false ? "❌" : "⏳"}</span>${esc(r.text)}</li>`).join("");
  const html = `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>שרת ההתראות · שגיא בפאלץ</title><style>body{font:17px/1.5 system-ui,-apple-system,"Segoe UI",Arial,sans-serif;margin:0;background:#f6f1e7;color:#2b2118}
main{max-width:560px;margin:0 auto;padding:22px 16px 40px}h1{font-size:22px;margin:0 0 4px}p{margin:6px 0 14px;color:#6b5a48}
ul{list-style:none;padding:0;margin:0}li{display:flex;gap:10px;background:#fff;border-radius:14px;padding:12px 14px;margin:0 0 10px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
li span{flex:none}.end{background:${allOk ? "#e3f1e0" : "#f8e3dc"};border-radius:14px;padding:12px 14px;margin-top:16px}</style></head>
<body><main><h1>שרת ההתראות של שגיא בפאלץ</h1><p>בדיקת מצב</p><ul>${li}</ul>
<div class="end">${allOk ? "הכל תקין. שלחו ל-Claude רק את הכתובת של הדף הזה (בלי המפתחות)." : "יש שלב שצריך לתקן. אחרי התיקון מרעננים את הדף."}</div></main></body></html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    try {
      if (path === "/" || path === "/health") return await routeHealth(env, url);
      if (!env.KV) return json({ ok: false, error: "no-kv" }, 500);
      if (path === "/vapid" && req.method === "GET") return json({ key: (await getVapid(env)).pub });
      if (path === "/status" && req.method === "GET") return await routeStatus(env, url);
      if (path === "/subscribe" && req.method === "POST") return await routeSubscribe(env, req);
      if (path === "/unsubscribe" && req.method === "POST") return await routeUnsubscribe(env, req);
      if (path === "/test" && req.method === "POST") return await routeTest(env, req);
      return json({ ok: false, error: "not-found" }, 404);
    } catch (e) {
      return json({ ok: false, error: String((e && e.message) || e).slice(0, 200) }, 500);
    }
  },
  async scheduled(event, env, ctx) {
    if (!env.KV) return;
    ctx.waitUntil(tick(env, event && event.scheduledTime ? Number(event.scheduledTime) : Date.now()).catch((e) => console.log("tick failed", e && e.stack)));
  },
};

