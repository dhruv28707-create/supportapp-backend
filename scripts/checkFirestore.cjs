// Run from the backend with both repositories installed side by side:
// firebase emulators:exec --only firestore --project demo-safespace "node scripts/checkFirestore.cjs"
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const path = require('node:path');
const fs = require('node:fs');
const client = createRequire(path.resolve('../supportapp/package.json'));
const { initializeApp } = client('firebase/app');
const { getFirestore, connectFirestoreEmulator, doc, setDoc, getDoc, updateDoc,
  writeBatch, setLogLevel, serverTimestamp } = client('firebase/firestore');
const admin = require('firebase-admin');

const projectId = 'demo-safespace';
const host = process.env.FIRESTORE_EMULATOR_HOST || '';
assert.match(host, /^(127\.0\.0\.1|localhost):\d+$/);
assert.equal(process.env.GCLOUD_PROJECT, projectId);
const rules = file => fs.readFileSync(file, 'utf8').replace(/\r/g, '');
assert.equal(rules('firestore.rules'), rules('../supportapp/firestore.rules'));
setLogLevel('silent');
const server = admin.initializeApp({ projectId }).firestore();
function user(uid) {
  const db = getFirestore(initializeApp({ projectId }, uid));
  connectFirestoreEmulator(db, host.split(':')[0], Number(host.split(':')[1]), {
    mockUserToken: { sub: uid, auth_time: 123, email: uid + '@example.org',
      firebase: { sign_in_provider: 'password', identities: {} } },
  });
  return db;
}
const denied = action => assert.rejects(action, { code: 'permission-denied' });
async function check() {
  const owner = user('alice');
  const other = user('bob');
  const profile = doc(owner, 'users/alice');
  const conversation = doc(profile, 'conversations/test');
  const policy = server.doc('security/emailOtp');
  await policy.delete();
  await denied(setDoc(profile, { tier: 'free' }));
  await policy.set({ mode: 'preview' });
  await denied(setDoc(profile, { tier: 'free', developer: true }));
  const valid = { firstName: 'આશા', lastName: "O'Connor", gender: 'Female', tier: 'free',
    email: 'alice@example.org', emergencyContact: null, createdAt: serverTimestamp(),
    agreedToTermsAt: serverTimestamp() };
  for (const invalid of [{ email: 'other@example.org' }, { createdAt: 'yesterday' },
    { firstName: '<b>name</b>' }, { lastName: { value: 'invalid' } }, { emergencyContact: '1234567extra' }]) {
    await denied(setDoc(profile, { ...valid, ...invalid }));
  }
  await setDoc(profile, valid);
  await updateDoc(profile, { firstName: 'अनुष्का', lastName: 'D’Souza', emergencyContact: '1234567890' });
  for (const invalid of [{ firstName: ['Alice'] }, { firstName: 'A'.repeat(81) }, { lastName: 'a\nb' },
    { gender: 'unrecognized' }, { emergencyContact: 1234567890 }, { firstName: 'A;B' }]) {
    await denied(updateDoc(profile, invalid));
  }
  await updateDoc(profile, { firstName: 'A' });
  await denied(updateDoc(profile, { isDeveloper: true }));
  await denied(updateDoc(profile, { tier: 'ultimate' }));
  await denied(getDoc(doc(other, profile.path)));
  await denied(setDoc(conversation, { messageCount: 1 }));
  await denied(setDoc(doc(owner, 'accountEligibility/alice'), { adult: true }));
  await server.doc('accountEligibility/alice').set({ adult: true });
  const message = doc(conversation, 'messages/first');
  const batch = writeBatch(owner);
  batch.set(conversation, { messageCount: 1 });
  batch.set(message, { text: 'fixture' });
  await batch.commit();
  assert.equal((await getDoc(message)).data().text, 'fixture');
  await denied(getDoc(doc(other, message.path)));
  await denied(setDoc(doc(owner, 'subscriptions/alice'), { plan: 'ultimate' }));
  await getDoc(profile);
  await policy.delete();
  await denied(getDoc(message));
  await policy.set({ mode: 'off' });
  await denied(getDoc(profile));
  await policy.set({ mode: 'required' });
  await denied(getDoc(profile));
  await denied(getDoc(message));
  const approval = { email: 'alice@example.org', provider: 'password', verified: true };
  await denied(setDoc(doc(owner, 'users/alice/otpSessions/123'), approval));
  await server.doc('users/alice/otpSessions/122').set(approval);
  await denied(getDoc(profile));
  await server.doc('users/alice/otpSessions/123').set(approval);
  assert.equal((await getDoc(message)).data().text, 'fixture');
  await denied(getDoc(doc(other, message.path)));
  await policy.delete();
  await getDoc(profile);
  console.log('Local OTP, profile, eligibility, chat and subscription rule checks passed.');
}
check().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
