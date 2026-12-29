/* Trasso – funcție doar pentru admin: „Dă PRO+ unui cont” (din admin.html).
   E într-un codebase separat („admin”), ca să nu atingă funcțiile existente la deploy.
   Scrie în bonusEnt, la fel ca recompensele din invitații, deci se păstrează când
   abonamentele pornesc și când Google Play trimite notificări. */
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const admin = require('firebase-admin');

admin.initializeApp();
const db = admin.firestore();
const { Timestamp, FieldValue } = admin.firestore;

const ADMINS = ['asahixu02@gmail.com'];
const DAY = 24 * 60 * 60 * 1000;
const FOREVER = Date.UTC(2100, 0, 1); // „permanent”

const ms = (t) => (t && typeof t.toMillis === 'function' ? t.toMillis() : 0);
const ts = (n) => (n > 0 ? Timestamp.fromMillis(n) : null);
function computeEnt(playEnt = {}, bonusEnt = {}) {
  const proplus = Math.max(ms(playEnt.proplus), ms(bonusEnt.proplus));
  const pro = Math.max(ms(playEnt.pro), ms(bonusEnt.pro), proplus);
  return { pro: ts(pro), proplus: ts(proplus) };
}

exports.adminGrant = onCall({ region: 'europe-west1', maxInstances: 2 }, async (req) => {
  const t = req.auth && req.auth.token;
  if (!t || t.email_verified !== true || !ADMINS.includes(t.email)) throw new HttpsError('permission-denied', 'not-admin');
  const email = String((req.data && req.data.email) || '').trim().toLowerCase();
  const tier = req.data && req.data.tier === 'pro' ? 'pro' : 'proplus';
  const mode = req.data && req.data.mode; // 'days' | 'forever' | 'revoke'
  const days = Math.floor(+((req.data && req.data.days) || 0));
  if (!/^[^@\s]+@[^@\s]+$/.test(email) || email.length > 200) throw new HttpsError('invalid-argument', 'bad-email');
  if (mode === 'days' && (days < 1 || days > 3650)) throw new HttpsError('invalid-argument', 'bad-days');
  if (!['days', 'forever', 'revoke'].includes(mode)) throw new HttpsError('invalid-argument', 'bad-mode');

  let user;
  try { user = await admin.auth().getUserByEmail(email); }
  catch (e) { throw new HttpsError('not-found', 'no-user'); }
  const ref = db.doc(`users/${user.uid}`);

  return db.runTransaction(async (tx) => {
    const u = await tx.get(ref);
    if (!u.exists) throw new HttpsError('not-found', 'no-profile');
    const bonusEnt = { ...(u.get('bonusEnt') || {}) };
    if (mode === 'revoke') {
      bonusEnt[tier] = null;
    } else {
      const until = mode === 'forever' ? FOREVER : Math.max(Date.now(), ms(bonusEnt[tier])) + days * DAY;
      bonusEnt[tier] = Timestamp.fromMillis(until);
    }
    const ent = computeEnt(u.get('playEnt') || {}, bonusEnt);
    tx.update(ref, { bonusEnt, ent, grantedBy: { email: t.email, at: FieldValue.serverTimestamp(), mode, tier } });
    return { ok: true, uid: user.uid, until: ms(bonusEnt[tier]) || 0 };
  });
});

/* „Șterge contul” din admin.html: același rezultat ca butonul din aplicație,
   pentru cererile primite pe email sau conturile de test.
   Ordinea: întâi loginul (ca omul să nu se mai poată conecta între timp), apoi
   desenele din Storage, apoi datele din Firestore (aceleași ca deleteMyAccount). Dacă un pas cade, se poate
   apăsa din nou: pașii deja făcuți sunt săriți. */
const BUCKET = 'trasso-sub.firebasestorage.app';

exports.adminDeleteUser = onCall({ region: 'europe-west1', maxInstances: 2, timeoutSeconds: 120 }, async (req) => {
  const t = req.auth && req.auth.token;
  if (!t || t.email_verified !== true || !ADMINS.includes(t.email)) throw new HttpsError('permission-denied', 'not-admin');
  const email = String((req.data && req.data.email) || '').trim().toLowerCase();
  let uid = String((req.data && req.data.uid) || '').trim();
  if (uid && !/^[A-Za-z0-9_-]{1,128}$/.test(uid)) throw new HttpsError('invalid-argument', 'bad-uid');
  if (!uid) {
    if (!/^[^@\s]+@[^@\s]+$/.test(email) || email.length > 200) throw new HttpsError('invalid-argument', 'bad-email');
    try { uid = (await admin.auth().getUserByEmail(email)).uid; }
    catch (e) { throw new HttpsError('not-found', 'no-user'); }
  }
  if (uid === req.auth.uid) throw new HttpsError('failed-precondition', 'self');

  const done = { auth: false, files: 0, profile: false };

  // 1. loginul
  try { await admin.auth().deleteUser(uid); done.auth = true; }
  catch (e) { if (e.code !== 'auth/user-not-found') throw new HttpsError('internal', 'auth-failed'); }

  // 2. desenele din cloud
  try {
    const bucket = admin.storage().bucket(BUCKET);
    const [files] = await bucket.getFiles({ prefix: `users/${uid}/` });
    await Promise.all(files.map((f) => f.delete({ ignoreNotFound: true })));
    done.files = files.length;
  } catch (e) { throw new HttpsError('internal', 'storage-failed'); }

  // 3. la fel ca deleteMyAccount din aplicație: codul de invitație, tokenurile de
  //    cumpărare, invitațiile (rămân, fără identificator), apoi profilul cu tot ce e sub el
  const ref = db.doc(`users/${uid}`);
  const snap = await ref.get();
  done.profile = snap.exists;
  const code = snap.exists ? snap.get('referralCode') : null;
  if (code) await db.doc(`codes/${code}`).delete();
  const tokens = await db.collection('purchaseTokens').where('uid', '==', uid).get();
  const asReferrer = await db.collection('referrals').where('referrer', '==', uid).get();
  const batch = db.batch();
  tokens.docs.forEach((d) => batch.delete(d.ref));
  asReferrer.docs.forEach((d) => batch.update(d.ref, { referrer: 'deleted', code: null }));
  batch.delete(db.doc(`referrals/${uid}`));
  await batch.commit();
  await db.recursiveDelete(ref);
  const n = asReferrer.size;

  await db.collection('adminLog').add({ action: 'delete-user', uid, by: t.email, at: FieldValue.serverTimestamp(), done });
  return { ok: true, uid, ...done, referrals: n };
});

/* „Recenzii Google Play” din admin.html.
   Pagina admin e statică, deci cheia Play NU stă în pagină: funcția asta (doar admin,
   plus o rulare zilnică programată) cheamă Google Play Developer API cu un cont de
   serviciu ținut în Secret Manager (PLAY_SERVICE_ACCOUNT_JSON = JSON-ul cheii contului
   de serviciu, creat de George) și scrie cache-ul Firestore admin/playReviews, pe care
   panoul îl citește (citire doar admin, prin reguli).
   Limita API-ului: reviews.list dă doar recenziile CU TEXT din ultimele ~7 zile, deci
   rularea zilnică le adună în cache fără să piardă din ele; notele fără text nu vin
   prin API. Păstrăm ultimele 200 de recenzii cu text. */
const crypto = require('crypto');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { defineSecret } = require('firebase-functions/params');

const PLAY_SA = defineSecret('PLAY_SERVICE_ACCOUNT_JSON');
const PLAY_PACKAGE = 'io.github.a4fdel.trasso';
const REVIEWS_DOC = 'admin/playReviews';
const REVIEWS_KEEP = 200;

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function playAccessToken() {
  let sa;
  try { sa = JSON.parse(PLAY_SA.value()); } catch (e) { throw new HttpsError('failed-precondition', 'play-secret-missing'); }
  if (!sa.client_email || !sa.private_key) throw new HttpsError('failed-precondition', 'play-secret-missing');
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/androidpublisher',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now, exp: now + 3600,
  }));
  const sig = crypto.createSign('RSA-SHA256').update(`${head}.${body}`).sign(sa.private_key);
  const jwt = `${head}.${body}.${b64url(sig)}`;
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
  });
  if (!r.ok) throw new HttpsError('internal', 'play-auth-failed');
  const j = await r.json();
  if (!j.access_token) throw new HttpsError('internal', 'play-auth-failed');
  return j.access_token;
}

async function fetchPlayReviews(token) {
  const out = [];
  let pageToken = '';
  for (let page = 0; page < 5; page++) {
    const u = new URL(`https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PLAY_PACKAGE}/reviews`);
    u.searchParams.set('maxResults', '100');
    if (pageToken) u.searchParams.set('token', pageToken);
    const r = await fetch(u, { headers: { authorization: `Bearer ${token}` } });
    if (!r.ok) throw new HttpsError('internal', `play-api-${r.status}`);
    const j = await r.json();
    (j.reviews || []).forEach((rev) => {
      const comments = rev.comments || [];
      const uc = (comments.find((c) => c.userComment) || {}).userComment || {};
      const dc = (comments.find((c) => c.developerComment) || {}).developerComment || null;
      const sec = (t) => (t && t.seconds ? Number(t.seconds) * 1000 : 0);
      out.push({
        id: String(rev.reviewId || ''),
        author: String(rev.authorName || '').slice(0, 200),
        rating: Math.max(0, Math.min(5, Number(uc.starRating) || 0)),
        text: String(uc.text || '').slice(0, 5000),
        date: sec(uc.lastModified),
        version: String(uc.appVersionName || '').slice(0, 50),
        language: String(uc.reviewerLanguage || '').slice(0, 20),
        reply: dc ? { text: String(dc.text || '').slice(0, 5000), date: sec(dc.lastModified) } : null,
      });
    });
    pageToken = (j.tokenPagination && j.tokenPagination.nextPageToken) || '';
    if (!pageToken) break;
  }
  return out.filter((r) => r.id);
}

async function refreshPlayReviews() {
  const token = await playAccessToken();
  const fetched = await fetchPlayReviews(token);
  const ref = db.doc(REVIEWS_DOC);
  const snap = await ref.get();
  const byId = new Map();
  ((snap.exists && snap.get('reviews')) || []).forEach((r) => { if (r && r.id) byId.set(r.id, r); });
  fetched.forEach((r) => byId.set(r.id, r)); // varianta proaspătă câștigă (text/răspuns actualizat)
  const reviews = [...byId.values()].sort((a, b) => (b.date || 0) - (a.date || 0)).slice(0, REVIEWS_KEEP);
  await ref.set({
    reviews,
    total: reviews.length,
    fetched: fetched.length,
    updatedAt: FieldValue.serverTimestamp(),
    source: 'google-play-developer-api',
  });
  return { ok: true, fetched: fetched.length, total: reviews.length };
}

exports.adminRefreshPlayReviews = onCall(
  { region: 'europe-west1', maxInstances: 1, timeoutSeconds: 120, secrets: [PLAY_SA] },
  async (req) => {
    const t = req.auth && req.auth.token;
    if (!t || t.email_verified !== true || !ADMINS.includes(t.email)) throw new HttpsError('permission-denied', 'not-admin');
    return refreshPlayReviews();
  },
);

// zilnic, ca recenziile cu text să nu iasă din fereastra de ~7 zile a API-ului înainte să fie adunate
exports.playReviewsDaily = onSchedule(
  { region: 'europe-west1', schedule: 'every day 06:00', timeZone: 'Europe/Bucharest', maxInstances: 1, timeoutSeconds: 120, secrets: [PLAY_SA] },
  async () => { await refreshPlayReviews(); },
);
