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
