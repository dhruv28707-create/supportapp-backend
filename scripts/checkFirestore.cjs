// Run from the backend with both repositories installed side by side:
// npm run build
// firebase emulators:exec --only firestore --project demo-safespace "node scripts/checkFirestore.cjs --chat-history"
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const path = require('node:path');
const fs = require('node:fs');
const client = createRequire(path.resolve('../supportapp/package.json'));
const { initializeApp } = client('firebase/app');
const { getFirestore, connectFirestoreEmulator, doc, setDoc, getDoc, updateDoc,
  writeBatch, setLogLevel, serverTimestamp, collection, query, orderBy, getDocsFromServer,
  disableNetwork, enableNetwork, increment } = client('firebase/firestore');
const admin = require('firebase-admin');

const projectId = 'demo-safespace';
const host = process.env.FIRESTORE_EMULATOR_HOST || '';
assert.match(host, /^(127\.0\.0\.1|localhost):\d+$/);
assert.equal(process.env.GCLOUD_PROJECT, projectId);
const rules = file => fs.readFileSync(file, 'utf8').replace(/\r/g, '');
assert.equal(rules('firestore.rules'), rules('../supportapp/firestore.rules'));
setLogLevel('silent');
const server = admin.initializeApp({ projectId }).firestore();
function user(uid, name = uid) {
  const db = getFirestore(initializeApp({ projectId }, name));
  connectFirestoreEmulator(db, host.split(':')[0], Number(host.split(':')[1]), {
    mockUserToken: { sub: uid, auth_time: 123, email: uid + '@example.org',
      firebase: { sign_in_provider: 'password', identities: {} } },
  });
  return db;
}
const denied = action => assert.rejects(action, { code: 'permission-denied' });

async function checkChatHistory(owner) {
  const { ChatTurn } = require('../dist/services/chatTurn');
  const reopened = user('alice', 'fresh-session');
  const names = ['Father', 'Mother', 'Brother', 'Sister', 'Best Friend', 'Mentor', 'Guide_spiritual', 'Guide_humanity'];
  for (const name of names) {
    const [persona, guide] = name.split('_');
    const thread = 'thread-' + name.replace(' ', '-');
    const parent = doc(owner, 'users/alice/conversations/' + thread);
    const expected = [];
    for (const n of [1, 2]) {
      const id = thread + '-' + n;
      const text = 'Same question';
      const reply = 'Answer ' + n;
      const turn = () => new ChatTurn('alice', id, thread, persona, guide, [{ role: 'user', content: text }], text);
      const batch = writeBatch(owner);
      batch.set(doc(parent, 'messages/' + id), { text, content: text, role: 'user', sender: 'user',
        personality: name, ...(guide ? { religionSubType: guide } : {}), createdAt: serverTimestamp() });
      batch.set(parent, { personality: name, updatedAt: serverTimestamp(), lastMessage: text,
        messageCount: increment(1) }, { merge: true });
      // The first device write arrives after the server commit. The second wins the race.
      if (n === 1) await disableNetwork(owner);
      const deviceWrite = n === 1 ? denied(batch.commit()) : batch.commit();
      if (n === 2) await deviceWrite;
      const attempt = turn();
      assert.equal((await attempt.claim(false)).code, 'claimed');
      await server.runTransaction(async tx => {
        await attempt.read(tx);
        await attempt.write(tx, reply, false);
      });
      attempt.committed();
      if (n === 1) {
        await enableNetwork(owner);
        await deviceWrite;
      }
      assert.deepEqual(await turn().claim(false), { code: 'replay', reply });
      expected.push([id, 'user', text], ['reply-' + id, 'ai', reply]);
    }
    const rows = await getDocsFromServer(query(collection(reopened, parent.path + '/messages'), orderBy('createdAt')));
    assert.deepEqual(rows.docs.map(d => [d.id, d.data().sender, d.data().text]), expected, name);
    assert.equal((await getDoc(doc(reopened, parent.path))).data().messageCount, 4);
    console.log(name + ': two ordered pairs, two retries, no duplicates');
  }
  const before = await server.collection('users/alice/conversations').get();
  const stranger = new ChatTurn('alice', 'anonymous-turn', undefined, 'Stranger', undefined, [], 'Private user text');
  assert.equal((await stranger.claim(false)).code, 'claimed');
  await server.runTransaction(async tx => {
    await stranger.read(tx);
    await stranger.write(tx, 'Private reply', false);
  });
  assert.equal((await server.collection('users/alice/conversations').get()).size, before.size);
  const receipt = await server.doc('users/alice/chatTurns/anonymous-turn').get();
  assert.doesNotMatch(JSON.stringify(receipt.data()), /Private user text|Private reply/);
  console.log('Stranger: no saved transcript or text in receipt');
}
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
  const fixture = { text: 'fixture', content: 'fixture', sender: 'user', role: 'user',
    personality: 'Brother', createdAt: serverTimestamp() };
  batch.set(conversation, { messageCount: 1, personality: 'Brother', title: 'Chat',
    lastMessage: 'fixture', createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
  batch.set(message, fixture);
  await batch.commit();
  await updateDoc(conversation, { messageCount: 2, lastMessage: 'Hi', updatedAt: serverTimestamp() });
  await denied(updateDoc(conversation, { title: '<SCRIPT>test</SCRIPT>' }));
  await denied(updateDoc(conversation, { lastMessage: { text: 'bad' } }));
  await denied(updateDoc(message, { role: 'system' }));
  const legacy = { ...fixture, sender: 'ai', role: 'assistant' };
  await setDoc(doc(conversation, 'messages/legacy'), legacy);
  await denied(setDoc(doc(conversation, 'messages/reply-turn-001'), legacy));
  for (const patch of [{ role: 'system' }, { content: 'different' }, { extra: true },
    { text: {}, content: {} }, { text: '<script>', content: '<script>' }]) {
    await denied(setDoc(doc(conversation, 'messages/invalid'), { ...fixture, ...patch }));
  }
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
  if (process.argv.includes('--chat-history')) await checkChatHistory(owner);
  assert.equal((await getDoc(message)).data().text, 'fixture');
  await denied(getDoc(doc(other, message.path)));
  await policy.delete();
  await getDoc(profile);
  console.log('Local OTP, profile, eligibility, chat and subscription rule checks passed.');
}
check().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
