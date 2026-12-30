import { createHash, randomUUID } from 'node:crypto';
import { FieldValue, Transaction } from 'firebase-admin/firestore';
import { db } from '../config/firebaseAdmin';

const validId = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-zA-Z0-9_-]{6,100}$/.test(id) && !id.startsWith('__');

export function validTurn(id: unknown, thread: unknown, anonymous: boolean) {
  return validId(id) && !id.startsWith('reply-') && (anonymous ? thread === undefined : validId(thread));
}

// Private metadata under the account. Only normal conversations have a saved
// answer, in the existing transcript. No second copy of the chat is kept.
export class ChatTurn {
  private readonly owner = randomUUID();
  private readonly ref;
  private readonly thread;
  private readonly question;
  private readonly answer;
  private readonly fingerprint;
  private held = false;
  constructor(uid: string, id: string, thread: string | undefined, private personality: string,
    private path: string | undefined, input: unknown, private message: string) {
    const user = db.collection('users').doc(uid);
    this.ref = user.collection('chatTurns').doc(id);
    this.thread = thread ? user.collection('conversations').doc(thread) : undefined;
    this.question = this.thread?.collection('messages').doc(id);
    this.answer = this.thread?.collection('messages').doc('reply-' + id);
    this.fingerprint = createHash('sha256').update(JSON.stringify([uid, id, thread, personality, path, input])).digest('hex');
  }

  async claim(atLimit: boolean) {
    const result = await db.runTransaction(async tx => {
      const snapshot = await tx.get(this.ref);
      const data = snapshot.exists ? snapshot.data() : undefined;
      if (data && data.fingerprint !== this.fingerprint) return { code: 'turn_conflict' };
      if (data && data.until > Date.now()) return { code: 'turn_pending' };
      if (data?.complete && this.answer) {
        const reply = (await tx.get(this.answer)).data()?.text;
        return typeof reply === 'string' ? { code: 'replay', reply } : { code: 'turn_removed' };
      }
      // Stranger cannot replay stored content. Permit one recovery generation
      // for the identical request, without spending another quota unit.
      if (data?.recovered || data?.stopped) return { code: 'turn_removed' };
      if (atLimit && !data?.charged) return { code: 'limit' };
      tx.set(this.ref, { fingerprint: this.fingerprint, owner: this.owner, threadId: this.thread?.id ?? null, until: Date.now() + 40000 },
        { merge: true });
      return { code: 'claimed' };
    });
    this.held = result.code === 'claimed';
    return result;
  }

  async read(tx: Transaction) {
    const data = (await tx.get(this.ref)).data();
    if (data?.owner !== this.owner) throw new Error('Turn ownership expired');
    return data;
  }

  async write(tx: Transaction, reply: string | undefined, recovered: boolean) {
    if (reply && this.thread && this.answer && this.question) {
      // A local Firestore event can precede a rejected or delayed client batch.
      const missing = !(await tx.get(this.question)).exists;
      const newThread = missing && !(await tx.get(this.thread)).exists;
      const now = new Date();
      const createdAt = new Date(now.getTime() - 1);
      const personality = this.personality === 'Guide' && this.path ? 'Guide_' + this.path : this.personality;
      if (missing) {
        tx.set(this.question, { text: this.message, content: this.message, sender: 'user', role: 'user',
          personality, ...(this.path ? { religionSubType: this.path } : {}), createdAt });
      }
      tx.set(this.answer, { text: reply, content: reply, sender: 'ai', role: 'assistant',
        personality: this.personality, ...(this.path ? { religionSubType: this.path } : {}), createdAt: now });
      const title = this.message.replace(/\s+/g, ' ').trim();
      tx.set(this.thread, {
        ...(newThread ? { title: title.length > 48 ? title.slice(0, 48) + '...' : title, personality, createdAt } : {}),
        lastMessage: reply, updatedAt: now, messageCount: FieldValue.increment(missing ? 2 : 1),
      }, { merge: true });
    }
    tx.set(this.ref, { owner: null, until: 0, charged: true, complete: Boolean(reply), recovered }, { merge: true });
  }

  committed() { this.held = false; }

  async release() {
    if (!this.held) return;
    await db.runTransaction(async tx => {
      const data = (await tx.get(this.ref)).data();
      if (data?.owner !== this.owner) return;
      if (data.charged) tx.set(this.ref, { owner: null, until: 0 }, { merge: true });
      else tx.delete(this.ref);
    });
  }
}
