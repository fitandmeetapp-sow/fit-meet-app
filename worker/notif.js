// Fit&Meet : robot des notifications (Cloudflare Worker, gratuit).
// Reçoit « j'ai liké / matché / écrit à X » depuis l'app, vérifie que c'est vrai
// dans Firestore, puis envoie la notification au téléphone de X (Firebase Cloud Messaging).
// Secret à ajouter dans Cloudflare : SA_KEY = contenu du fichier JSON du compte de service Firebase.
const PROJECT = "fitandmeet-2da26";
const ORIGINS = ["https://fitandmeetapp-sow.github.io"];
const FS = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
const RECENT = 5 * 60 * 1000;
const ADMINS = ["SK8b4HfEJEaFgwE8PDQgTs1sqvD3"];

let jwkCache = null, jwkUntil = 0, gTok = null, gUntil = 0;

function cors(origin) {
  const o = ORIGINS.includes(origin) || /^http:\/\/localhost(:\d+)?$/.test(origin || "") ? origin : ORIGINS[0];
  return { "Access-Control-Allow-Origin": o, "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Max-Age": "86400", "Vary": "Origin" };
}
const json = (o, s, h) => new Response(JSON.stringify(o), { status: s || 200, headers: { "Content-Type": "application/json", ...h } });
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

// 1. Vérifier qui appelle (jeton de connexion Firebase de l'utilisateur)
async function verifyIdToken(tok) {
  const [h, p, s] = (tok || "").split(".");
  if (!s) throw new Error("token");
  const head = JSON.parse(new TextDecoder().decode(unb64u(h))), pay = JSON.parse(new TextDecoder().decode(unb64u(p)));
  if (Date.now() > jwkUntil) {
    const r = await fetch("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com");
    jwkCache = (await r.json()).keys; jwkUntil = Date.now() + 3600e3;
  }
  const jwk = jwkCache.find((k) => k.kid === head.kid);
  if (!jwk || head.alg !== "RS256") throw new Error("kid");
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, unb64u(s), new TextEncoder().encode(h + "." + p));
  const now = Date.now() / 1000;
  if (!ok || pay.aud !== PROJECT || pay.iss !== "https://securetoken.google.com/" + PROJECT || pay.exp < now || !pay.sub) throw new Error("bad");
  return pay.sub;
}

// 2. Jeton Google du robot (compte de service)
async function googleToken(env) {
  if (gTok && Date.now() < gUntil) return gTok;
  const sa = JSON.parse(env.SA_KEY);
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => b64u(new TextEncoder().encode(JSON.stringify(o)));
  const unsigned = enc({ alg: "RS256", typ: "JWT" }) + "." + enc({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 });
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s/g, "");
  const key = await crypto.subtle.importKey("pkcs8", Uint8Array.from(atob(pem), (c) => c.charCodeAt(0)), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=" + unsigned + "." + b64u(sig) });
  const d = await r.json(); if (!d.access_token) throw new Error("google");
  gTok = d.access_token; gUntil = Date.now() + 50 * 60e3; return gTok;
}

// Lecture Firestore (valeurs simplifiées)
function val(v) {
  if (!v) return undefined;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(val);
  if ("mapValue" in v) { const o = {}; for (const k in v.mapValue.fields || {}) o[k] = val(v.mapValue.fields[k]); return o; }
  return undefined;
}
async function getDoc(tok, path) {
  const r = await fetch(FS + "/" + path, { headers: { Authorization: "Bearer " + tok } });
  if (r.status !== 200) return null;
  const d = await r.json(), o = {}; for (const k in d.fields || {}) o[k] = val(d.fields[k]); return o;
}
async function removeTokens(tok, uid, bad) {
  const body = { writes: [{ transform: { document: `projects/${PROJECT}/databases/(default)/documents/private/${uid}`, fieldTransforms: [{ fieldPath: "pushTokens", removeAllFromArray: { values: bad.map((t) => ({ stringValue: t })) } }] } }] };
  await fetch(FS.replace("/documents", "/documents:commit"), { method: "POST", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify(body) });
}
const pid = (a, b) => [a, b].sort().join("_");
const recent = (ts) => typeof ts === "number" && Math.abs(Date.now() - ts) < RECENT;

// 3. Vérifier que l'événement est réel, et préparer le texte
async function build(tok, from, b) {
  const to = String(b.to || ""), type = b.type;
  if (!/^[A-Za-z0-9]{10,40}$/.test(to) || to === from) return null;
  if (type === "like") {
    const l = await getDoc(tok, `likes/${from}_${to}`);
    if (!l || !recent(l.ts)) return null;
    if (l.shake) return { to, title: "Fit&Meet", body: "Quelqu'un vous a envoyé un Shaker ⚡ Découvrez qui dans l'app.", tag: "like", url: "./?tab=likes" };
    return { to, title: "Fit&Meet", body: "Quelqu'un vous a liké ❤️ Découvrez qui dans l'app.", tag: "like", url: "./?tab=likes" };
  }
  const m = await getDoc(tok, `matches/${pid(from, to)}`);
  if (!m || !(m.users || []).includes(from) || !(m.users || []).includes(to) || m.blockedBy) return null;
  if (type === "match") {
    if (!recent(m.created || m.ts)) return null;
    return { to, title: "C'est un match ! 🎉", body: "Vous avez un nouveau match sur Fit&Meet. Ouvrez la discussion avant 7 jours.", tag: "match-" + pid(from, to), url: "./?chat=" + from };
  }
  if (type === "msg") {
    if (!m.last || m.last.from !== from || !recent(m.last.ts) || !m.opened) return null;
    const u = await getDoc(tok, `users/${from}`);
    return { to, title: (u && u.prenom ? u.prenom : "Fit&Meet"), body: "Vous a envoyé un message 💬", tag: "msg-" + pid(from, to), url: "./?chat=" + from };
  }
  return null;
}
async function buildNotif(tok, from, b) {
  const id = String(b.id || "");
  if (!/^[A-Za-z0-9]{10,40}$/.test(id)) return null;
  const n = await getDoc(tok, `notifications/${id}`);
  if (!n || n.from !== from || !n.to || !recent(n.ts)) return null;
  return { to: n.to, title: "Fit&Meet", body: String(n.t || "").slice(0, 180), tag: "n-" + id, url: "./" };
}

async function sendTo(tok, uid, n, tokens) {
  let sent = 0; const bad = [];
  for (const t of tokens.slice(-5)) {
    const r = await fetch(`https://fcm.googleapis.com/v1/projects/${PROJECT}/messages:send`, {
      method: "POST", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" },
      body: JSON.stringify({ message: { token: t, data: { title: n.title, body: n.body, tag: n.tag, url: n.url }, webpush: { headers: { Urgency: "high", TTL: "86400" } } } }),
    });
    if (r.ok) sent++; else if (r.status === 404 || r.status === 400) bad.push(t);
  }
  if (bad.length) await removeTokens(tok, uid, bad);
  return sent;
}

// 4. Rappel automatique : chaque jour, aux membres qui n'ont pas noté de séance depuis 5 jours
//    (seulement si le rappel est activé, au plus une fois tous les 5 jours, et pas après 30 jours d'absence).
const DAY = 86400000;
const REMS = [
  "Ça fait {d} jours sans salle. Une petite séance aujourd'hui ? 💪",
  "Vos baskets s'ennuient : {d} jours sans séance. On y retourne ?",
  "{d} jours sans séance : le meilleur moment pour reprendre, c'est aujourd'hui.",
  "Même 20 minutes comptent. Une séance aujourd'hui ?",
  "Votre objectif de la semaine vous attend. Une séance et c'est reparti !",
  "Le défi du jour vous attend à la salle 🔥",
  "Chaque séance compte. Aujourd'hui, c'est la vôtre ? 💪",
  "La motivation vient en commençant : 10 minutes et c'est lancé !",
  "Les membres de votre salle s'entraînent aujourd'hui. Et vous ?",
  "Pas besoin d'être parfait, juste d'y aller. On se voit à la salle ?",
  "{d} jours de repos : parfait pour revenir plus fort 🔥",
  "Une séance aujourd'hui et votre série repart. Go !",
  "Votre corps vous remerciera ce soir. On y retourne ?",
];
async function remind(env, only) {
  const tok = await googleToken(env), now = Date.now();
  const q = { structuredQuery: { from: [{ collectionId: "private" }], where: { compositeFilter: { op: "AND", filters: [
    { fieldFilter: { field: { fieldPath: "sLast" }, op: "LESS_THAN_OR_EQUAL", value: { integerValue: String(now - 5 * DAY) } } },
    { fieldFilter: { field: { fieldPath: "sLast" }, op: "GREATER_THAN", value: { integerValue: String(now - 31 * DAY) } } } ] } }, limit: 500 } };
  const r = await fetch(FS + ":runQuery", { method: "POST", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify(q) });
  const rows = await r.json(); let n = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row.document) continue;
    const f = {}; for (const k in row.document.fields || {}) f[k] = val(row.document.fields[k]);
    const uid = row.document.name.split("/").pop();
    if (only && uid !== only) continue;
    if (f.sRem === false || !(f.pushTokens || []).length) continue;
    if (now - Math.max(f.sLast || 0, f.sRemAt || 0) < 5 * DAY - 3600e3) continue;
    const d = Math.floor((now - f.sLast) / DAY);
    const body = REMS[Math.floor(Math.random() * REMS.length)].replace("{d}", d);
    await sendTo(tok, uid, { title: "Fit&Meet", body, tag: "rappel", url: "./?tab=seances" }, f.pushTokens);
    await fetch(FS + `/private/${uid}?updateMask.fieldPaths=sRemAt`, { method: "PATCH", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify({ fields: { sRemAt: { integerValue: String(now) } } }) });
    n++;
  }
  return n;
}

// 5. Rappels de la rencontre : likes sans réponse (au plus 1 fois tous les 3 jours) et match qui expire demain.
async function query(tok, q) {
  const r = await fetch(FS + ":runQuery", { method: "POST", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify({ structuredQuery: q }) });
  const rows = await r.json(); const out = [];
  for (const row of Array.isArray(rows) ? rows : []) { if (!row.document) continue; const f = {}; for (const k in row.document.fields || {}) f[k] = val(row.document.fields[k]); f._id = row.document.name.split("/").pop(); out.push(f); }
  return out;
}
// Alerte administrateur : nouvelles demandes à traiter (toutes les 2 minutes)
async function adminWatch(env, now) {
  const tok = await googleToken(env);
  const st = await getDoc(tok, "robot/adminWatch");
  const last = st && st.last ? st.last : now - 10 * 60e3;
  const W = [["verifications", "inscription à vérifier", "inscriptions à vérifier", "verif", (x) => x.status === "pending"],
    ["selfies", "selfie à vérifier", "selfies à vérifier", "selfies", (x) => x.status === "pending"],
    ["reports", "signalement", "signalements", "reports", () => true],
    ["preinscriptions", "préinscription", "préinscriptions", "pres", () => true],
    ["departs", "départ", "départs", "deps", () => true],
    ["interets", "vote « Bientôt »", "votes « Bientôt »", "soon", () => true]];
  const parts = []; let first = "";
  for (const [c, one, many, tab, ok] of W) {
    const rows = await query(tok, { from: [{ collectionId: c }], where: { fieldFilter: { field: { fieldPath: "ts" }, op: "GREATER_THAN", value: { integerValue: String(last) } } }, limit: 50 });
    const n = rows.filter((x) => x.ts <= now && ok(x)).length;
    if (n) { parts.push(n + " " + (n > 1 ? many : one)); if (!first) first = tab; }
  }
  await fetch(FS + "/robot/adminWatch?updateMask.fieldPaths=last", { method: "PATCH", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify({ fields: { last: { integerValue: String(now) } } }) });
  if (!parts.length) return { sent: 0 };
  for (const ad of ADMINS) { const p = await getDoc(tok, "private/" + ad); if (p && (p.pushTokens || []).length) await sendTo(tok, ad, { title: "Fit&Meet : à traiter", body: "Nouveau : " + parts.join(", ") + ".", tag: "admin-" + first, url: "./?tab=admin&ad=" + first }, p.pushTokens); }
  return { sent: 1, parts };
}
async function patchPriv(tok, uid, field, v) {
  await fetch(FS + `/private/${uid}?updateMask.fieldPaths=${field}`, { method: "PATCH", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify({ fields: { [field]: { integerValue: String(v) } } }) });
}
async function remindLove(env, only) {
  const tok = await googleToken(env), now = Date.now(); let n = 0;
  // a) likes reçus ces 3 derniers jours, sans like en retour
  const likes = await query(tok, { from: [{ collectionId: "likes" }], where: { fieldFilter: { field: { fieldPath: "ts" }, op: "GREATER_THAN", value: { integerValue: String(now - 3 * DAY) } } }, limit: 1000 });
  const per = {};
  for (const l of likes) { if (!l.to || !l.from || (only && l.to !== only)) continue; (per[l.to] = per[l.to] || []).push(l.from); }
  for (const to of Object.keys(per).slice(0, 200)) {
    const priv = await getDoc(tok, `private/${to}`); if (!priv || !(priv.pushTokens || []).length) continue;
    if (now - (priv.lRemAt || 0) < 3 * DAY - 3600e3) continue;
    let k = 0; for (const fr of [...new Set(per[to])]) { if (!(await getDoc(tok, `likes/${to}_${fr}`))) k++; }
    if (!k) continue;
    await sendTo(tok, to, { title: "Fit&Meet", body: k > 1 ? `${k} personnes vous ont liké. Découvrez qui !` : "Quelqu'un vous a liké. Découvrez qui !", tag: "rappel-likes", url: "./?tab=likes" }, priv.pushTokens);
    await patchPriv(tok, to, "lRemAt", now); n++;
  }
  // b) matchs créés il y a 6 à 7 jours, jamais ouverts : ils expirent demain
  const ms = await query(tok, { from: [{ collectionId: "matches" }], where: { compositeFilter: { op: "AND", filters: [
    { fieldFilter: { field: { fieldPath: "created" }, op: "GREATER_THAN", value: { integerValue: String(now - 7 * DAY) } } },
    { fieldFilter: { field: { fieldPath: "created" }, op: "LESS_THAN_OR_EQUAL", value: { integerValue: String(now - 6 * DAY) } } } ] } }, limit: 500 });
  for (const m of ms) {
    if (m.opened || m.blockedBy || (m.users || []).length !== 2) continue;
    for (const u of m.users) {
      if (only && u !== only) continue;
      const priv = await getDoc(tok, `private/${u}`); if (!priv || !(priv.pushTokens || []).length) continue;
      await sendTo(tok, u, { title: "Fit&Meet", body: "Votre match expire demain ⏳ Ouvrez la discussion avant qu'il disparaisse.", tag: "rappel-match-" + m._id, url: "./?tab=messages" }, priv.pushTokens); n++;
    }
  }
  return n;
}

// 6. Ange gardien : 2 heures après le début du 1er rendez-vous, « Tout va bien ? » (vérifié toutes les heures).
async function angel(env, only) {
  const tok = await googleToken(env), now = Date.now(); let n = 0;
  const rows = await query(tok, { from: [{ collectionId: "private" }], where: { compositeFilter: { op: "AND", filters: [
    { fieldFilter: { field: { fieldPath: "agAt" }, op: "GREATER_THAN", value: { integerValue: String(now - 6 * 3600e3) } } },
    { fieldFilter: { field: { fieldPath: "agAt" }, op: "LESS_THAN_OR_EQUAL", value: { integerValue: String(now - 2 * 3600e3) } } } ] } }, limit: 500 });
  for (const f of rows) {
    if (only && f._id !== only) continue;
    if (f.agOk || f.agSent === f.agAt || !(f.pushTokens || []).length) continue;
    await sendTo(tok, f._id, { title: "Fit&Meet", body: "Tout va bien ? Votre rendez-vous a commencé il y a 2 heures. Touchez pour répondre.", tag: "ange", url: "./?tab=ag" }, f.pushTokens);
    await patchPriv(tok, f._id, "agSent", f.agAt); n++;
  }
  return n;
}

// Vérification Instagram (lecture seule, ne publie rien, ne montre jamais le token)
async function igCheck(env, ig) {
  if (!env.IG_TOKEN) return { token: "absent" };
  const g = async (p) => { const r = await fetch("https://graph.facebook.com/v21.0/" + p + (p.includes("?") ? "&" : "?") + "access_token=" + encodeURIComponent(env.IG_TOKEN)); const j = await r.json(); if (j.error) return { erreur: j.error.message, code: j.error.code }; return j; };
  const out = { token: "present", moi: await g("me?fields=id,name"), perms: await g("me/permissions") };
  if (ig && /^[0-9]+$/.test(ig)) out.instagram = await g(ig + "?fields=id,username,media_count,followers_count");
  return out;
}

// 7. Salles partenaires : liste publique + proposition d'un défi / événement (sans compte).
function fsVal(v) {
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  return { stringValue: String(v) };
}
let pCache = null, pUntil = 0;
async function partners(env) {
  if (pCache && Date.now() < pUntil) return pCache;
  const tok = await googleToken(env);
  const L = await query(tok, { from: [{ collectionId: "gyms" }], where: { fieldFilter: { field: { fieldPath: "partner" }, op: "EQUAL", value: { booleanValue: true } } }, limit: 500 });
  pCache = L.map((g) => ({ key: g._id, name: g.name, city: g.city || "" })).sort((a, b) => String(a.name).localeCompare(String(b.name), "fr"));
  pUntil = Date.now() + 60e3;
  return pCache;
}
async function propose(env, b) {
  const s = (x, n) => String(x == null ? "" : x).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);
  const gym = s(b.gym, 120), t = s(b.t, 80), d = s(b.d, 400), k = b.k === "defi" ? "defi" : "event", at = Number(b.at), img = String(b.img || "");
  if (!/^[a-z0-9-]{3,120}$/.test(gym)) return { error: "salle" };
  if (t.length < 3) return { error: "titre" };
  if (!(at > Date.now() && at < Date.now() + 366 * DAY)) return { error: "date" };
  if (img && (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(img) || img.length > 400000)) return { error: "photo" };
  const tok = await googleToken(env);
  const g = await getDoc(tok, "gyms/" + gym);
  if (!g || g.partner !== true) return { error: "salle" };
  const pend = await query(tok, { from: [{ collectionId: "propositions" }], where: { fieldFilter: { field: { fieldPath: "gym" }, op: "EQUAL", value: { stringValue: gym } } }, limit: 10 });
  if (pend.length >= 3) return { error: "trop" };
  const doc = { gym, gymName: g.name, t, d, k, at, img, ts: Date.now() }, fields = {};
  for (const x in doc) fields[x] = fsVal(doc[x]);
  const r = await fetch(FS + "/propositions", { method: "POST", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify({ fields }) });
  if (!r.ok) return { error: "enregistrement" };
  for (const a of ADMINS) {
    const p = await getDoc(tok, "private/" + a);
    if (p && (p.pushTokens || []).length) await sendTo(tok, a, { title: "Fit&Meet : proposition d'une salle", body: g.name + " propose : " + t, tag: "prop", url: "./?tab=propositions" }, p.pushTokens);
  }
  return { ok: true };
}

/* Publications Instagram programmées : reseaux/queue.json (GitHub Pages), publiées à 18 h 30 heure de Paris, seulement si ok:true. */
async function igQueue(env, ts) {
  if (!env.IG_TOKEN) return;
  const paris = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hour12: false }).formatToParts(new Date(ts));
  const v = (t) => paris.find((x) => x.type === t).value, day = v("year") + "-" + v("month") + "-" + v("day");
  if (v("hour") !== "18") return;
  let q = []; try { q = await (await fetch("https://fitandmeetapp-sow.github.io/fit-meet-app/reseaux/queue.json?t=" + ts, { cf: { cacheTtl: 0 } })).json(); } catch (e) { return; }
  const IG = "17841472021790334", G = "https://graph.facebook.com/v21.0/";
  const post = async (path, params) => { const f = new URLSearchParams(params); f.set("access_token", env.IG_TOKEN); return (await fetch(G + path, { method: "POST", body: f })).json(); };
  let valid = {}; try { if (env.SA_KEY) valid = await getValid(env); } catch (e) {}
  const recent = await (await fetch(G + IG + "/media?limit=10&fields=caption,timestamp&access_token=" + encodeURIComponent(env.IG_TOKEN))).json();
  for (const it of q) {
    if (it.date !== day || (it.ok !== true && !valid[it.date + "|" + it.url])) continue;
    if ((recent.data || []).some((m) => m.caption === it.caption && Date.now() - Date.parse(m.timestamp) < 36e5 * 20)) continue;
    const pr = { caption: it.caption };
    if (it.type === "REELS") { pr.media_type = "REELS"; pr.video_url = it.url; pr.share_to_feed = "true"; if (it.cover) pr.cover_url = it.cover; } else pr.image_url = it.url;
    const c = await post(IG + "/media", pr); if (!c.id) continue;
    for (let i = 0; i < 24; i++) { const st = await (await fetch(G + c.id + "?fields=status_code&access_token=" + encodeURIComponent(env.IG_TOKEN))).json(); if (st.status_code === "FINISHED") { await post(IG + "/media_publish", { creation_id: c.id }); break; } if (st.status_code === "ERROR") break; await new Promise((r) => setTimeout(r, 5000)); }
  }
}

/* TikTok : connexion du compte Fit&Meet (une seule fois) puis publications programmées.
   Secrets Cloudflare : TIKTOK_KEY (Client key) et TIKTOK_SECRET (Client secret). Jetons gardés dans Firestore robot/tiktok (fermé aux utilisateurs). */
const TT = "https://open.tiktokapis.com/v2/", TT_REDIRECT = "https://fitandmeetapp-sow.github.io/fit-meet-app/tiktok.html";
async function hmac(secret, msg) { const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]); return b64u(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg))); }
async function ttState(env) { const t = String(Date.now()); return t + "." + (await hmac(env.TIKTOK_SECRET, t)); }
async function ttStateOk(env, st) { const [t, s] = String(st || "").split("."); return !!s && Date.now() - Number(t) < 15 * 60e3 && s === (await hmac(env.TIKTOK_SECRET, t)); }
async function ttSave(env, o) {
  const tok = await googleToken(env), f = {};
  for (const k in o) f[k] = typeof o[k] === "number" ? { integerValue: String(Math.round(o[k])) } : { stringValue: String(o[k]) };
  const r = await fetch(FS + "/robot/tiktok?" + Object.keys(o).map((k) => "updateMask.fieldPaths=" + k).join("&"), { method: "PATCH", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify({ fields: f }) });
  if (!r.ok) throw new Error("save " + r.status);
}
async function ttTokenCall(env, params) {
  const f = new URLSearchParams({ client_key: env.TIKTOK_KEY, client_secret: env.TIKTOK_SECRET, ...params });
  return (await fetch(TT + "oauth/token/", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: f })).json();
}
async function ttConnect(env, code, state) {
  if (!(await ttStateOk(env, state))) return { error: "lien expiré, recommencez" };
  const d = await ttTokenCall(env, { code, grant_type: "authorization_code", redirect_uri: TT_REDIRECT });
  if (!d.access_token) return { error: "TikTok a refusé : " + (d.error_description || d.error || "inconnu") };
  const old = await getDoc(await googleToken(env), "robot/tiktok");
  if (old && old.open_id && old.open_id !== d.open_id) return { error: "ce n'est pas le compte Fit&Meet déjà relié" };
  const u = await (await fetch(TT + "user/info/?fields=open_id,display_name", { headers: { Authorization: "Bearer " + d.access_token } })).json();
  const name = (u.data && u.data.user && u.data.user.display_name) || "";
  await ttSave(env, { open_id: d.open_id, name, access: d.access_token, access_until: Date.now() + d.expires_in * 1000, refresh: d.refresh_token, refresh_until: Date.now() + d.refresh_expires_in * 1000 });
  return { ok: true, name };
}
async function ttAccess(env) {
  const t = await getDoc(await googleToken(env), "robot/tiktok");
  if (!t || !t.refresh) throw new Error("TikTok pas relié");
  if (t.access && t.access_until > Date.now() + 10 * 60e3) return t.access;
  const d = await ttTokenCall(env, { grant_type: "refresh_token", refresh_token: t.refresh });
  if (!d.access_token) throw new Error("refresh " + (d.error || ""));
  await ttSave(env, { access: d.access_token, access_until: Date.now() + d.expires_in * 1000, refresh: d.refresh_token, refresh_until: Date.now() + d.refresh_expires_in * 1000 });
  return d.access_token;
}
/* Validations de la semaine (bouton de la page tiktok-valider.html) : Firestore robot/validations, champ v = JSON { "date|url": réglages }. */
async function getValid(env) { const d = await getDoc(await googleToken(env), "robot/validations"); try { return JSON.parse((d && d.v) || "{}"); } catch (e) { return {}; } }
async function setValid(env, v) { const tok = await googleToken(env); const r = await fetch(FS + "/robot/validations", { method: "PATCH", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify({ fields: { v: { stringValue: JSON.stringify(v) } } }) }); if (!r.ok) throw new Error("save " + r.status); }
const parisDay = (ts) => { const p = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hour12: false }).formatToParts(new Date(ts)); const v = (t) => p.find((x) => x.type === t).value; return { day: v("year") + "-" + v("month") + "-" + v("day"), hour: v("hour") }; };
async function loadQueue(ts) { return (await fetch("https://fitandmeetapp-sow.github.io/fit-meet-app/reseaux/queue.json?t=" + ts, { cf: { cacheTtl: 0 } })).json(); }
async function ttWeek(env) {
  const at = await ttAccess(env);
  const ci = await (await fetch(TT + "post/publish/creator_info/query/", { method: "POST", headers: { Authorization: "Bearer " + at, "Content-Type": "application/json; charset=UTF-8" } })).json();
  const today = parisDay(Date.now()).day, valid = await getValid(env);
  const items = (await loadQueue(Date.now())).filter((it) => it.date >= today).map((it) => ({ date: it.date, type: it.type, url: it.url, cover: it.cover || "", tiktok: it.tiktok || "", caption: it.caption, valid: valid[it.date + "|" + it.url] || null }));
  return { creator: ci.data || null, creator_error: ci.data ? null : ci.error, items };
}
async function ttValidate(env, b) {
  const today = parisDay(Date.now()).day, q = await loadQueue(Date.now()), valid = await getValid(env);
  for (const k in valid) if (k.slice(0, 10) < today) delete valid[k];
  let n = 0;
  for (const x of b.items || []) {
    const it = q.find((e) => e.date === x.date && e.url === x.url);
    if (!it || it.date < today || !["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "FOLLOWER_OF_CREATOR", "SELF_ONLY"].includes(x.privacy)) continue;
    valid[it.date + "|" + it.url] = { privacy: x.privacy, comment: !!x.comment, duet: !!x.duet, stitch: !!x.stitch, brand: !!x.brand, at: Date.now() }; n++;
  }
  await setValid(env, valid);
  return { ok: true, n };
}

/* Publie une vidéo (envoyée par le robot lui-même). Retourne l'identifiant de publication et l'état. */
async function ttPost(env, url, title, set) {
  set = set || {};
  const at = await ttAccess(env), H = { Authorization: "Bearer " + at, "Content-Type": "application/json; charset=UTF-8" };
  const ci = await (await fetch(TT + "post/publish/creator_info/query/", { method: "POST", headers: H })).json();
  if (!ci.data || !ci.data.privacy_level_options) return { step: "creator_info", res: ci };
  const opts = ci.data.privacy_level_options, privacy = set.privacy && opts.includes(set.privacy) ? set.privacy : opts.includes("SELF_ONLY") ? "SELF_ONLY" : opts[0];
  const vid = await (await fetch(url)).arrayBuffer(), n = vid.byteLength;
  const body = { post_info: { title: String(title || "").slice(0, 2200), privacy_level: privacy, disable_duet: !set.duet || !!ci.data.duet_disabled, disable_comment: !set.comment || !!ci.data.comment_disabled, disable_stitch: !set.stitch || !!ci.data.stitch_disabled, brand_organic_toggle: !!set.brand, brand_content_toggle: false, video_cover_timestamp_ms: 8900 }, source_info: { source: "FILE_UPLOAD", video_size: n, chunk_size: n, total_chunk_count: 1 } };
  let init = await (await fetch(TT + "post/publish/video/init/", { method: "POST", headers: H, body: JSON.stringify(body) })).json();
  if (!init.data || !init.data.upload_url) { if (!set.privacy && privacy !== "SELF_ONLY" && opts.includes("SELF_ONLY")) { body.post_info.privacy_level = "SELF_ONLY"; init = await (await fetch(TT + "post/publish/video/init/", { method: "POST", headers: H, body: JSON.stringify(body) })).json(); } if (!init.data || !init.data.upload_url) return { step: "init", privacy, res: init }; }
  const up = await fetch(init.data.upload_url, { method: "PUT", headers: { "Content-Type": "video/mp4", "Content-Length": String(n), "Content-Range": `bytes 0-${n - 1}/${n}` }, body: vid });
  if (!up.ok) return { step: "upload", status: up.status, txt: (await up.text()).slice(0, 300) };
  const id = init.data.publish_id; let st = null;
  for (let i = 0; i < 12; i++) { await new Promise((r) => setTimeout(r, 5000)); st = await (await fetch(TT + "post/publish/status/fetch/", { method: "POST", headers: H, body: JSON.stringify({ publish_id: id }) })).json(); const s = st.data && st.data.status; if (s === "PUBLISH_COMPLETE" || s === "FAILED") break; }
  return { publish_id: id, privacy: body.post_info.privacy_level, status: st };
}
/* Même file que pour Instagram : chaque entrée validée (ok:true) qui a une vidéo TikTok (champ tiktok) part à 18 h 30. */
async function ttQueue(env, ts) {
  if (!env.TIKTOK_KEY || !env.SA_KEY) return;
  const paris = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hour12: false }).formatToParts(new Date(ts));
  const v = (t) => paris.find((x) => x.type === t).value, day = v("year") + "-" + v("month") + "-" + v("day");
  if (v("hour") !== "18") return;
  let q = []; try { q = await (await fetch("https://fitandmeetapp-sow.github.io/fit-meet-app/reseaux/queue.json?t=" + ts, { cf: { cacheTtl: 0 } })).json(); } catch (e) { return; }
  const t = await getDoc(await googleToken(env), "robot/tiktok"), valid = await getValid(env);
  for (const it of q) {
    const set = valid[it.date + "|" + it.url];
    if (it.date !== day || !set || !it.tiktok) continue;
    if (t && t.last_day === day + "|" + it.tiktok) continue;
    try { const r = await ttPost(env, it.tiktok, it.caption, set); await ttSave(env, { last_day: day + "|" + it.tiktok, last_result: JSON.stringify(r).slice(0, 900) }); } catch (e) { await ttSave(env, { last_result: "erreur " + String(e.message || e) }); }
  }
}

/* Robot Instagram : répond à TOUS les commentaires (sans lien, sans préinscription), 20 à 60 min après, puis au passage horaire suivant.
   Questions sans réponse sûre, critiques et spam : réponse polie + notification à l'admin. Déjà traités : Firestore robot/igcomments. */
const IG_ME = "17841472021790334", GRAPH = "https://graph.facebook.com/v21.0/";
const FM_FACTS = `Fit&Meet : application de rencontre et de partenaires d'entraînement réservée aux adhérents VÉRIFIÉS de salles de sport (fitness / musculation), partout en France. L'amour d'abord, ou un partenaire d'entraînement.
- Chaque membre prouve son adhésion (photo du contrat ou de la carte, effacée juste après la vérification). Pas de faux profils.
- Discrétion : les membres de sa propre salle restent floutés jusqu'à l'ouverture d'une discussion.
- Like / match. Liker en retour est gratuit. Ouvrir une discussion coûte 1 crédit (pour les deux). 3 crédits offerts à l'inscription, puis 1 crédit offert chaque mois.
- Tout le côté sport est gratuit : fil de la salle, défis du jour/semaine/mois, classement des salles, calendrier des séances, « Qui vient avec moi ? », événements, mode « sport seulement ».
- Sécurité : blocage, signalement, détecteur d'insultes, selfie vérifié, « Ange gardien » pour un premier rendez-vous.
- Options payantes : Boost 2,99 €, Shaker 1,49 €, avatar 3D 1,49 € ou 4,99 € tous les avatars.
- Sortie : bientôt (pas de date annoncée). Abonnez-vous au compte pour être prévenu.
- S'adresse à TOUS les adhérents de salles de sport (fitness / musculation) en France, quelle que soit leur salle : on indique sa salle à l'inscription. La salle n'a PAS besoin d'être partenaire. Des partenariats avec les salles viendront plus tard, seulement pour celles qui le souhaitent (gratuit pour elles). Pour l'instant : France uniquement (pas encore la Belgique, la Suisse, etc.).
- À la sortie, elle marchera sur iPhone et sur Android. Pas encore de date de sortie.
- Réservé aux majeurs.`;
const hashN = (s) => { let h = 7; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; };
function cleanReply(t) {
  t = String(t || "").replace(/^["«\s]+|["»\s]+$/g, "").trim();
  if (!t || t.length > 300 || /https?:|www\.|\.com|\.fr|\.io|pr[ée]-?inscri|lien en bio|link in bio/i.test(t)) return "";
  return t;
}
async function aiReply(env, c, caption, recent) {
  const sys = `Tu gères le compte Instagram officiel de Fit&Meet. Tu réponds à un commentaire comme une vraie personne de l'équipe. Ta réponse doit TOUJOURS avoir un sens par rapport au commentaire et à la publication ; jamais de phrase hors sujet (pas de « bonne séance » si personne ne parle de séance). LANGUE : indique dans "lang" la langue du commentaire (fr, en, es...). Réponds toujours en français. Français impeccable (accords, articles : « à l'entraînement », jamais « au entraînement »). Ne devine JAMAIS si la personne est un homme ou une femme : formulation neutre, aucun adjectif accordé (pas de « motivé », « prête », « content(e) »...). Si le commentaire ne fait qu'identifier des amis (@pseudo), réponds par une courte phrase complice sur le fait de venir à plusieurs, sans citer les pseudos. Réponse : court (1 à 2 phrases, 25 mots maximum), chaleureux, naturel, tutoiement, 0 à 2 émojis, jamais deux fois la même formule. N'écris jamais de lien, n'invite jamais à se préinscrire, ne parle pas de « lien en bio », n'invente rien. Utilise SEULEMENT ces informations vraies :\n${FM_FACTS}\nSi on te pose une question dont la réponse n'est pas dans ces informations, mets "unsure": true (l'équipe répondra elle-même). Critique ou message désagréable : réponds calmement et poliment, sans te justifier longuement, jamais de dispute. Spam, arnaque ou insulte : une réponse neutre très courte. Si le commentaire répond à un sondage (une lettre A, B, C, D... ou le nom d'un choix), réagis à CE choix avec une idée nouvelle et drôle ; ne cite pas la lettre, et ne recopie JAMAIS une phrase ou une parenthèse de la publication. Exemple : sondage « D. Canapé (on ne juge pas 😅) », commentaire « Canapé » → « Soirée récup alors 😄 Les muscles poussent aussi au repos ! ».\nExemples du bon ton (ne les recopie pas mot pour mot) : à « B » sur un sondage crush → « Team concentration 😄 Le crush attendra la fin de la série ! » ; à « Trop hâte » → « Nous aussi ! Ça arrive très bientôt 💪 » ; à « c'est gratuit ? » → « Oui, tout le côté sport est gratuit 🙌 Seule l'ouverture d'une discussion coûte 1 crédit, et tu en as 3 offerts. ». Si la même personne a déjà eu une réponse, varie complètement.\nÉvite de répéter ces réponses déjà envoyées : ${recent.slice(-12).map((r) => "« " + r + " »").join(" ; ") || "aucune"}.\nSi la question est technique ou précise et que la réponse exacte n'est pas dans les informations, mets "unsure": true. Réponds UNIQUEMENT en JSON : {"cat":"simple|question|critique|spam","lang":"fr","reply":"...","unsure":false}`;
  const user = `Publication : « ${String(caption || "").slice(0, 600)} »\nCommentaire de @${c.username} : « ${String(c.text || "").slice(0, 500)} »`;
  const r = await env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", { messages: [{ role: "system", content: sys }, { role: "user", content: user }], max_tokens: 200, temperature: 0.8 });
  const raw = typeof r.response === "string" ? r.response : JSON.stringify(r.response || "");
  let o = {}; try { o = typeof r.response === "object" && r.response ? r.response : JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)); } catch (e) { o = {}; }
  const cat = ["simple", "question", "critique", "spam"].includes(o.cat) ? o.cat : "simple";
  let reply = cleanReply(o.reply);
  let unsure = !!o.unsure;
  if (!reply) {
    const F = { question: ["Bonne question ! On t'en dit plus très bientôt 😉", "On garde encore un peu le suspense, réponse très bientôt 😉"], critique: ["Merci pour ton retour, on en prend note 🙏", "Merci de nous l'avoir dit, on en tient compte 🙏"], spam: ["👋", "Bonne journée 🙂"], simple: ["Merci pour ton message 🙏", "Merci à toi ! 💪", "Merci, ça fait plaisir ❤️", "Trop sympa, merci 🙌"] }[cat];
    reply = F[hashN(c.id) % F.length]; if (cat === "question") unsure = true;
  }
  const lang = String(o.lang || "fr").toLowerCase().slice(0, 2);
  if (reply && !unsure && lang === "fr" && !/^[\p{Extended_Pictographic}\s\u200d\ufe0f]+$/u.test(reply)) {
    try {
      const k = await env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", { messages: [{ role: "system", content: "Tu es correcteur. Corrige UNIQUEMENT l'orthographe, la grammaire, les accords et la ponctuation de la phrase française donnée, sans changer le sens, le ton, ni les émojis. Si un mot s'accorde au masculin ou au féminin pour la personne à qui on parle (ex. « tu t'es donné à fond », « t'es prêt »), reformule pour que ce soit neutre (ex. « tu as tout donné », « tu es dans les starting-blocks »). Réponds seulement avec la phrase corrigée, sans guillemets ni commentaire." }, { role: "user", content: reply }], max_tokens: 120, temperature: 0 });
      const fixed = cleanReply(typeof k.response === "string" ? k.response.split("\n")[0] : "");
      if (fixed && !/[{}"]/.test(fixed) && fixed.length < reply.length * 1.4 + 10 && fixed.length > reply.length * 0.6) reply = fixed;
    } catch (e) {}
  }
  return { cat, reply, unsure, lang };
}
async function igComments(env, ts, dry, all) {
  if (!env.IG_TOKEN || !env.AI || !env.SA_KEY) return { skip: true };
  const tk = encodeURIComponent(env.IG_TOKEN), now = ts || Date.now();
  const me = await (await fetch(GRAPH + IG_ME + "?fields=username&access_token=" + tk)).json();
  const myName = me.username || "fitandmeet.official";
  const d = await (await fetch(GRAPH + IG_ME + "/media?limit=25&fields=id,caption,permalink,timestamp,comments.limit(50){id,text,username,timestamp,replies{id,username,text,timestamp}}&access_token=" + tk)).json();
  if (d.error) return { error: d.error.message || d.error };
  const tok = await googleToken(env), st = (await getDoc(tok, "robot/igcomments")) || {};
  if (!dry && st.on !== "oui") return { off: true };
  let done = []; try { done = JSON.parse(st.ids || "[]"); } catch (e) {}
  let recent = []; try { recent = JSON.parse(st.recent || "[]"); } catch (e) {}
  const out = []; let n = 0;
  /* Chaque commentaire principal, puis chaque réponse d'une autre personne dans la conversation, qui arrive après notre dernière réponse. */
  const todo = [];
  for (const m of d.data || []) for (const top of (m.comments && m.comments.data) || []) {
    const reps = ((top.replies && top.replies.data) || []).slice().sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    const mine = reps.filter((x) => x.username === myName), lastMine = mine.length ? Date.parse(mine[mine.length - 1].timestamp) : 0;
    if (top.username !== myName) { if (mine.length) { if (!done.includes(top.id)) done.push(top.id); } else todo.push({ m, c: top, parent: top.id }); }
    for (const r of reps) if (r.username !== myName && Date.parse(r.timestamp) > lastMine && !done.includes(r.id)) todo.push({ m, c: r, parent: top.id, thread: true });
  }
  for (const { m, c, parent, thread } of todo) {
    if (n >= 8) break;
    if (!c.id || done.includes(c.id)) continue;
    const age = (now - Date.parse(c.timestamp)) / 60e3;
    if (age > 60 * 24 * 30 && !(dry && all)) continue;
    if (!dry && age < 20 + (hashN(c.id) % 41)) continue;
    if (!/\p{L}{2,}/u.test(String(c.text || ""))) { if (!dry) done.push(c.id); out.push({ post: m.permalink, from: c.username, text: c.text, reply: "(pas de réponse : emoji, GIF ou image sans texte)" }); continue; }
    const onlyEmoji = /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Emoji_Component}\u200d\ufe0f\s!.]+$/u.test(String(c.text || "").trim()) && !/[0-9#*]/.test(String(c.text || ""));
    const EMO = ["❤️", "🙏🔥", "💪❤️", "😍🙏", "🔥🙌", "🙌❤️", "😊🔥", "💪🔥", "🥰", "❤️‍🔥", "🙏💪", "😍"];
    let a; try { a = onlyEmoji ? { cat: "simple", reply: EMO.filter((e) => !recent.slice(-6).includes(e))[hashN(c.id) % 6], unsure: false } : await aiReply(env, c, m.caption, recent); } catch (e) { out.push({ from: c.username, text: c.text, err: "IA indisponible, nouvel essai dans 1 h" }); continue; }
    n++;
    const self = a.unsure || (a.lang && a.lang !== "fr");
    if (self) {
      const item = { post: m.permalink, from: c.username, text: c.text, reply: "(pas de réponse : notification à Sofiane)", cat: a.cat, why: a.unsure ? "question précise" : "autre langue : " + a.lang };
      if (!dry) {
        done.push(c.id);
        for (const ad of ADMINS) { const p = await getDoc(tok, "private/" + ad); if (p && (p.pushTokens || []).length) await sendTo(tok, ad, { title: "Instagram : à vous de répondre", body: "@" + c.username + " : " + String(c.text || "").slice(0, 120), tag: "igc", url: m.permalink }, p.pushTokens); }
      }
      out.push(item); continue;
    }
    if (dry) recent.push(a.reply);
    if (thread) a.reply = "@" + c.username + " " + a.reply;
    const item = { post: m.permalink, from: c.username, text: c.text, reply: a.reply, cat: a.cat, unsure: a.unsure };
    if (!dry) {
      const f = new URLSearchParams({ message: a.reply, access_token: env.IG_TOKEN });
      const r = await (await fetch(GRAPH + parent + "/replies", { method: "POST", body: f })).json();
      item.posted = !!r.id; if (!r.id) item.err = r.error && r.error.message;
      if (r.id) { done.push(c.id); recent.push(a.reply); }
      if (r.id && (a.cat !== "simple" || a.unsure)) {
        for (const ad of ADMINS) { const p = await getDoc(tok, "private/" + ad); if (p && (p.pushTokens || []).length) await sendTo(tok, ad, { title: "Instagram : commentaire à regarder", body: "@" + c.username + " : " + String(c.text || "").slice(0, 90) + " → réponse : " + a.reply.slice(0, 60), tag: "igc", url: m.permalink }, p.pushTokens); }
      }
    }
    out.push(item);
  }
  if (!dry) {
    const f = { ids: { stringValue: JSON.stringify(done.slice(-800)) }, recent: { stringValue: JSON.stringify(recent.slice(-30)) }, last_run: { integerValue: String(now) } };
    await fetch(FS + "/robot/igcomments?updateMask.fieldPaths=ids&updateMask.fieldPaths=recent&updateMask.fieldPaths=last_run", { method: "PATCH", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify({ fields: f }) });
  }
  return { me: myName, replies: out };
}

/* Supprimer les réponses déjà publiées par le robot (reconnues par leur texte, gardé dans robot/igcomments.recent), pour qu'il réponde à nouveau. */
async function igRedo(env) {
  const tk = encodeURIComponent(env.IG_TOKEN), tok = await googleToken(env), st = (await getDoc(tok, "robot/igcomments")) || {};
  let done = [], recent = []; try { done = JSON.parse(st.ids || "[]"); recent = JSON.parse(st.recent || "[]"); } catch (e) {}
  const me = (await (await fetch(GRAPH + IG_ME + "?fields=username&access_token=" + tk)).json()).username || "fitandmeet.official";
  const d = await (await fetch(GRAPH + IG_ME + "/media?limit=25&fields=permalink,comments.limit(50){id,text,username,replies{id,username,text}}&access_token=" + tk)).json();
  const out = [];
  for (const m of d.data || []) for (const c of (m.comments && m.comments.data) || []) for (const r of (c.replies && c.replies.data) || []) {
    if (r.username !== me || !recent.includes(r.text)) continue;
    const x = await (await fetch(GRAPH + r.id + "?access_token=" + tk, { method: "DELETE" })).json();
    out.push({ post: m.permalink, comment: c.text, deleted: r.text, ok: !!x.success, err: x.error && x.error.message });
    if (x.success) done = done.filter((i) => i !== c.id);
  }
  await fetch(FS + "/robot/igcomments?updateMask.fieldPaths=ids&updateMask.fieldPaths=recent", { method: "PATCH", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify({ fields: { ids: { stringValue: JSON.stringify(done) }, recent: { stringValue: "[]" } } }) });
  return out;
}


// Championnat des défis entre salles : score = moyenne des points des 10 meilleurs membres (3 minimum), calculé toutes les heures.
const mkP = (ts) => parisDay(ts).day.slice(0, 7);
const prevMkP = (mk) => { const [y, m] = mk.split("-").map(Number); return m === 1 ? (y - 1) + "-12" : y + "-" + String(m - 1).padStart(2, "0"); };
async function champCalc(tok, mk, now, min) {
  const a = await query(tok, { from: [{ collectionId: "users" }], where: { fieldFilter: { field: { fieldPath: "dm" }, op: "EQUAL", value: { stringValue: mk } } }, limit: 5000 });
  const b = await query(tok, { from: [{ collectionId: "users" }], where: { fieldFilter: { field: { fieldPath: "dPm" }, op: "EQUAL", value: { stringValue: mk } } }, limit: 5000 });
  const G = {}, seen = {};
  for (const [rows, f] of [[a, "dpts"], [b, "dPp"]]) for (const u of rows) {
    if (seen[u._id] || !u.gym || u.banned || u.verified === false || (u.dban || 0) > now) continue;
    const p = Number(u[f] || 0); if (p <= 0) continue; seen[u._id] = 1;
    const g = G[u.gym] || (G[u.gym] = { n: u.gymName || "", c: u.gymCity || "", P: [] }); g.P.push([p, u._id]);
  }
  const L = [];
  for (const k in G) { const P = G[k].P.sort((x, y) => y[0] - x[0]); if (P.length < (min || 3)) continue; const t = P.slice(0, 10);
    L.push({ g: k, n: G[k].n, c: G[k].c, s: Math.round(t.reduce((x, y) => x + y[0], 0) / t.length * 10) / 10, u: P.length, ids: P.map((x) => x[1]) }); }
  return L.sort((x, y) => y.s - x.s);
}
async function champSave(tok, mk, L, fin) {
  const fields = { kind: { stringValue: "champ" }, m: { stringValue: mk }, fin: { booleanValue: !!fin }, ts: { integerValue: String(Date.now()) },
    L: { stringValue: JSON.stringify(L.slice(0, 400).map((x) => [x.g, x.n, x.c, x.s, x.u])) } };
  const r = await fetch(FS + `/events/champ_${mk}?updateMask.fieldPaths=kind&updateMask.fieldPaths=m&updateMask.fieldPaths=fin&updateMask.fieldPaths=ts&updateMask.fieldPaths=L`, { method: "PATCH", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify({ fields }) });
  if (!r.ok) throw new Error("champ save " + r.status);
}
async function champPush(tok, uid, body, weekly, now) {
  const p = await getDoc(tok, `private/${uid}`); if (!p || !(p.pushTokens || []).length) return 0;
  if (weekly && now - (p.cRankAt || 0) < 7 * DAY) return 0;
  await sendTo(tok, uid, { title: "Fit&Meet", body, tag: "champ", url: "./" }, p.pushTokens);
  if (weekly) await patchPriv(tok, uid, "cRankAt", now);
  return 1;
}
const MOISF = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"];
async function champ(env, ts, dry, min) {
  const tok = await googleToken(env), now = Date.now(), mk = mkP(ts || now), pm = prevMkP(mk), out = { mk, sent: 0 };
  const old = await getDoc(tok, `events/champ_${mk}`);
  let oldL = []; try { oldL = JSON.parse((old && old.L) || "[]"); } catch (e) {}
  const L = await champCalc(tok, mk, now, dry ? min : 3); out.L = L.map((x) => [x.n, x.c, x.s, x.u]);
  if (!dry) {
    if (old || L.length) await champSave(tok, mk, L, false);
    // Notification quand la salle gagne des places (au plus 1 fois par semaine par membre).
    if (old && L.length) { const before = {}; oldL.forEach((x, i) => { before[x[0]] = i + 1; });
      for (let i = 0; i < L.length && out.sent < 200; i++) { const was = before[L[i].g]; if (!was || was <= i + 1) continue;
        for (const uid of L[i].ids) out.sent += await champPush(tok, uid, `Votre salle monte à la ${i + 1}${i ? "e" : "re"} place du championnat des défis ! Continuez 💪`, true, now); } }
    // Résultats du mois précédent (une seule fois, seulement si le championnat tournait déjà ce mois-là).
    const prev = await getDoc(tok, `events/champ_${pm}`);
    if (prev && !prev.fin) { const P = await champCalc(tok, pm, now); await champSave(tok, pm, P, true);
      const mois = MOISF[Number(pm.slice(5)) - 1];
      for (let i = 0; i < P.length && out.sent < 400; i++) for (const uid of P[i].ids)
        out.sent += await champPush(tok, uid, i === 0 ? `Votre salle est championne de France de ${mois} ! 🏆 Vous gagnez le badge « Salle championne » pour tout le mois.` : `Résultats du championnat de ${mois} : votre salle termine ${i + 1}e. Nouveau championnat ce mois-ci, à vous de jouer !`, false, now);
      out.fin = pm; }
  }
  return out;
}

const ttTrim = (env) => (env.TIKTOK_KEY || env.TIKTOK_SECRET ? { ...env, TIKTOK_KEY: (env.TIKTOK_KEY || "").trim(), TIKTOK_SECRET: (env.TIKTOK_SECRET || "").trim() } : env);
export default {
  async scheduled(event, env, ctx) {
    env = ttTrim(env);
    if (event.cron === "*/2 * * * *") { if (env.SA_KEY) ctx.waitUntil(adminWatch(env, event.scheduledTime || Date.now()).catch(() => null)); return; }
    if (event.cron === "30 16,17 * * *") { const ts = event.scheduledTime || Date.now(); ctx.waitUntil(igQueue(env, ts)); return; } // TikTok : publication manuelle par Sofiane (robot refusé par TikTok le 16/12)
    if (!env.SA_KEY) return;
    const jobs = [angel(env), igComments(env, event.scheduledTime || Date.now()).catch(() => null), champ(env, event.scheduledTime || Date.now()).catch(() => null)];
    if (new Date(event.scheduledTime || Date.now()).getUTCHours() === 17) jobs.push(remind(env), remindLove(env));
    ctx.waitUntil(Promise.all(jobs));
  },
  async fetch(req, env) {
    env = ttTrim(env);
    const h = cors(req.headers.get("Origin"));
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
    const P = new URL(req.url).pathname;
    if (req.method === "GET" && P === "/tt-login") {
      if (!env.TIKTOK_KEY || !env.TIKTOK_SECRET) return new Response("TikTok pas encore configuré", { status: 503 });
      const q = new URLSearchParams({ client_key: env.TIKTOK_KEY, scope: "user.info.basic,video.publish,video.upload", response_type: "code", redirect_uri: TT_REDIRECT, state: await ttState(env) });
      return Response.redirect("https://www.tiktok.com/v2/auth/authorize/?" + q.toString(), 302);
    }
    if (req.method === "POST" && P === "/tt-callback") {
      if (!env.TIKTOK_KEY || !env.TIKTOK_SECRET || !env.SA_KEY) return json({ error: "TikTok pas encore configuré" }, 503, h);
      let b; try { b = await req.json(); } catch (e) { return json({ error: "body" }, 400, h); }
      try { const r = await ttConnect(env, String(b.code || ""), String(b.state || "")); return json(r, r.ok ? 200 : 400, h); } catch (e) { return json({ error: String(e.message || e) }, 500, h); }
    }
    if (req.method === "POST" && (P === "/tt-week" || P === "/tt-validate" || P === "/tt-now")) {
      if (!env.SA_KEY || !env.TIKTOK_KEY) return json({ error: "not_configured" }, 503, h);
      let from; try { from = await verifyIdToken((req.headers.get("Authorization") || "").replace(/^Bearer /, "")); } catch (e) { return json({ error: "auth" }, 401, h); }
      if (!ADMINS.includes(from)) return json({ error: "admin" }, 403, h);
      try { if (P === "/tt-week") return json(await ttWeek(env), 200, h);
        if (P === "/tt-now") { const b = await req.json(), q = await loadQueue(Date.now()), it = q.find((e) => e.date === b.date && e.url === b.url && e.tiktok); if (!it) return json({ error: "publication introuvable" }, 400, h); const x = b.set || {}; if (!["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "FOLLOWER_OF_CREATOR", "SELF_ONLY"].includes(x.privacy)) return json({ error: "choisissez qui peut voir" }, 400, h); return json(await ttPost(env, it.tiktok, it.caption, { privacy: x.privacy, comment: !!x.comment, duet: !!x.duet, stitch: !!x.stitch, brand: !!x.brand }), 200, h); } let b; try { b = await req.json(); } catch (e) { return json({ error: "body" }, 400, h); } return json(await ttValidate(env, b), 200, h); } catch (e) { return json({ error: String(e.message || e) }, 500, h); }
    }
    if (P === "/champ") {
      if (!env.GEN_KEY || req.headers.get("X-Gen-Key") !== env.GEN_KEY) return json({ error: "cle" }, 403, h);
      const q = new URL(req.url).searchParams;
      try { return json(await champ(env, q.get("ts") ? Number(q.get("ts")) : Date.now(), q.get("dry") === "1", Number(q.get("min") || 3)), 200, h); } catch (e) { return json({ error: String(e.message || e) }, 500, h); }
    }
    if (P === "/ig-comments") {
      if (!env.GEN_KEY || req.headers.get("X-Gen-Key") !== env.GEN_KEY) return json({ error: "cle" }, 403, h);
      if (req.method === "POST" && new URL(req.url).searchParams.get("test") === "1") { const b = await req.json(), rec = [], res = []; for (const x of b.items || []) { const a = await aiReply(env, { id: String(Math.random()), username: x.user || "test", text: x.text }, x.caption || "", rec); rec.push(a.reply); res.push({ text: x.text, reply: (a.unsure || (a.lang && a.lang !== "fr")) ? "(pas de réponse : notification à Sofiane)" : a.reply, cat: a.cat, unsure: a.unsure, lang: a.lang }); } return json(res, 200, h); }
      if (new URL(req.url).searchParams.get("redo") === "1") { try { return json(await igRedo(env), 200, h); } catch (e) { return json({ error: String(e.message || e) }, 500, h); } }
      const on = new URL(req.url).searchParams.get("on");
      if (on === "oui" || on === "non") { const tok = await googleToken(env); await fetch(FS + "/robot/igcomments?updateMask.fieldPaths=on", { method: "PATCH", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify({ fields: { on: { stringValue: on } } }) }); return json({ on }, 200, h); }
      try { return json(await igComments(env, Date.now(), new URL(req.url).searchParams.get("dry") === "1", new URL(req.url).searchParams.get("all") === "1"), 200, h); } catch (e) { return json({ error: String(e.message || e) }, 500, h); }
    }
    if (P === "/tt-status" || P === "/tt-post") {
      if (!env.GEN_KEY || req.headers.get("X-Gen-Key") !== env.GEN_KEY) return json({ error: "cle" }, 403, h);
      try {
        if (P === "/tt-status") { const t = await getDoc(await googleToken(env), "robot/tiktok"); return json(t ? { name: t.name, open_id: t.open_id, refresh_until: t.refresh_until, last_day: t.last_day, last_result: t.last_result, configured: !!env.TIKTOK_KEY } : { linked: false, configured: !!env.TIKTOK_KEY }, 200, h); }
        const b = await req.json(); return json(await ttPost(env, b.url, b.title), 200, h);
      } catch (e) { return json({ error: String(e.message || e) }, 500, h); }
    }
    if (req.method === "POST" && new URL(req.url).pathname === "/gen-image") {
      if (!env.GEN_KEY || req.headers.get("X-Gen-Key") !== env.GEN_KEY) return json({ error: "cle" }, 403, h);
      const b = await req.json(); const M = { schnell: "@cf/black-forest-labs/flux-1-schnell", lucid: "@cf/leonardo/lucid-origin", phoenix: "@cf/leonardo/phoenix-1.0", flux2: "@cf/black-forest-labs/flux-2-dev" };
      const m = M[b.model] || M.schnell, p = String(b.prompt || "").slice(0, 2000);
      try {
        if (m === M.flux2) { const fd = new FormData(); fd.append("prompt", p); const dim = (v, d, mx) => { v = Number(v) || d; return Math.max(512, Math.min(mx, Math.round(v / 64) * 64)); }; fd.append("width", String(dim(b.width, 1024, 1024))); fd.append("height", String(dim(b.height, 1280, 1280))); const rs = new Response(fd); const r = await env.AI.run(m, { multipart: { body: rs.body, contentType: rs.headers.get("content-type") } }); return json({ image: r.image }, 200, h); }
        const r = await env.AI.run(m, m === M.schnell ? { prompt: p, steps: 8 } : { prompt: p, width: 1024, height: 1280 });
        if (r && r.image) return json({ image: r.image }, 200, h);
        const buf = await new Response(r).arrayBuffer(); let s = ""; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192)); return json({ image: btoa(s) }, 200, h);
      } catch (e) { return json({ error: String(e.message || e) }, 500, h); }
    }
    if (req.method === "GET" && new URL(req.url).pathname === "/ig-media") {
      if (!env.GEN_KEY || req.headers.get("X-Gen-Key") !== env.GEN_KEY) return json({ error: "cle" }, 403, h);
      const r = await fetch("https://graph.facebook.com/v21.0/17841472021790334/media?limit=100&fields=id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count&access_token=" + encodeURIComponent(env.IG_TOKEN));
      return json(await r.json(), 200, h);
    }
    if (req.method === "POST" && new URL(req.url).pathname === "/ig-post") {
      if (!env.GEN_KEY || req.headers.get("X-Gen-Key") !== env.GEN_KEY) return json({ error: "cle" }, 403, h);
      const b = await req.json(), IG = "17841472021790334", G = "https://graph.facebook.com/v21.0/", tk = encodeURIComponent(env.IG_TOKEN);
      const post = async (path, params) => { const f = new URLSearchParams(params); f.set("access_token", env.IG_TOKEN); const r = await fetch(G + path, { method: "POST", body: f }); return r.json(); };
      if (b.action === "create") { const pr = { caption: String(b.caption || "").slice(0, 2200) }; if (b.type === "REELS") { pr.media_type = "REELS"; pr.video_url = b.url; pr.share_to_feed = "true"; if (b.cover) pr.cover_url = b.cover; } else pr.image_url = b.url; return json(await post(IG + "/media", pr), 200, h); }
      if (b.action === "comments") { const r = await fetch(G + IG + "/media?limit=25&fields=permalink,comments.limit(50){id,text,username,timestamp,replies{id,username,text,timestamp}}&access_token=" + tk); return json(await r.json(), 200, h); }
      if (b.action === "delete") { const r = await fetch(G + encodeURIComponent(b.id) + "?access_token=" + tk, { method: "DELETE" }); return json(await r.json(), 200, h); }
      if (b.action === "status") { const r = await fetch(G + encodeURIComponent(b.id) + "?fields=status_code,status&access_token=" + tk); return json(await r.json(), 200, h); }
      if (b.action === "publish") { const j = await post(IG + "/media_publish", { creation_id: b.id }); if (j.id) { const r = await fetch(G + j.id + "?fields=permalink&access_token=" + tk); j.link = (await r.json()).permalink; } return json(j, 200, h); }
      return json({ error: "action" }, 400, h);
    }
    if (req.method === "GET" && new URL(req.url).pathname === "/salles-partenaires") { if (!env.SA_KEY) return json({ error: "not_configured" }, 503, h); return json({ salles: await partners(env) }, 200, h); }
    if (req.method === "POST" && new URL(req.url).pathname === "/proposer") {
      if (!env.SA_KEY) return json({ error: "not_configured" }, 503, h);
      let b; try { b = JSON.parse(await req.text()); } catch (e) { return json({ error: "body" }, 400, h); }
      const r = await propose(env, b || {}); return json(r, r.ok ? 200 : 400, h);
    }
    if (req.method === "GET" && new URL(req.url).pathname === "/ig-check") return json(await igCheck(env, new URL(req.url).searchParams.get("ig")), 200, h);
    if (req.method !== "POST") return json({ ok: true, service: "fitmeet-notif" }, 200, h);
    if (!env.SA_KEY) return json({ error: "not_configured" }, 503, h);
    let from; try { from = await verifyIdToken((req.headers.get("Authorization") || "").replace(/^Bearer /, "")); } catch (e) { return json({ error: "auth" }, 401, h); }
    let b; try { b = await req.json(); } catch (e) { return json({ error: "body" }, 400, h); }
    if (b.type === "rappelTest") { if (!ADMINS.includes(from)) return json({ error: "admin" }, 403, h); return json({ rappels: await remind(env, from), rencontre: await remindLove(env, from), ange: await angel(env, from) }, 200, h); }
    const tok = await googleToken(env);
    const n = b.type === "notif" ? await buildNotif(tok, from, b) : await build(tok, from, b);
    if (!n) return json({ sent: 0, reason: "refused" }, 200, h);
    const priv = await getDoc(tok, `private/${n.to}`);
    const sent = await sendTo(tok, n.to, n, (priv && priv.pushTokens) || []);
    return json({ sent }, 200, h);
  },
};
