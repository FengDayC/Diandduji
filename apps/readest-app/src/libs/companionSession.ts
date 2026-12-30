import { newSecret, sha256Hex } from '@/libs/crosspoint';
import type { CompanionCommand, CompanionJob, CompanionResult } from '@/libs/companionTypes';

// One Node process, one short-lived channel per explicitly shared view. Only
// commands in flight are queued. Page replies go directly to their waiting call.
const sessions = new Map<string, CompanionSession>();
const idleMs = 30_000;
const lifetimeMs = 60 * 60_000;
const ended = { error: 'Reader disconnected. Start a new session.' };

interface Pending {
  job: CompanionJob;
  delivered: boolean;
  finish: (result: CompanionResult) => void;
}

export class CompanionSession {
  private readonly expires = Date.now() + lifetimeMs;
  private idleAt = Date.now() + idleMs;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly pending = new Map<string, Pending>();
  private poller: ((job: CompanionJob | null) => void) | undefined;
  private remaining = 120;
  private resetAt = Date.now() + 60_000;

  private constructor(
    private readonly userId: string,
    private readonly readerHash: string,
    private readonly agentHash: string,
  ) {}

  static async open(userId: string) {
    const reader = 'ddj_reader_' + newSecret();
    const agent = 'ddj_agent_' + newSecret();
    const readerHash = await sha256Hex(reader);
    const agentHash = await sha256Hex(agent);
    // Two entries per session. Keep abandoned sessions bounded, including on
    // servers with public sign-up.
    let owned = 0;
    for (const session of new Set(sessions.values())) {
      if (session.active() && session.userId === userId) owned++;
    }
    if (owned >= 4 || sessions.size >= 128) return null;
    const session = new CompanionSession(userId, readerHash, agentHash);
    sessions.set(readerHash, session);
    sessions.set(agentHash, session);
    session.heartbeat();
    return { reader, agent };
  }

  static async from(auth: string, role: 'reader' | 'agent') {
    const token = auth.match(/^Bearer (ddj_(reader|agent)_[a-f0-9]{64})$/i);
    if (!token || token[2] !== role) return null;
    const session = sessions.get(await sha256Hex(token[1]!));
    return session?.active() ? session : null;
  }

  private active() {
    if (Date.now() >= Math.min(this.expires, this.idleAt)) this.close();
    return sessions.get(this.readerHash) === this;
  }

  private heartbeat() {
    this.idleAt = Date.now() + idleMs;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.close(), Math.min(idleMs, this.expires - Date.now()));
  }

  allowRequest() {
    if (Date.now() >= this.resetAt) {
      this.resetAt = Date.now() + 60_000;
      this.remaining = 120;
    }
    return this.remaining-- > 0;
  }

  close() {
    clearTimeout(this.timer);
    sessions.delete(this.readerHash);
    sessions.delete(this.agentHash);
    this.poller?.(null);
    for (const call of this.pending.values()) call.finish(ended);
  }

  // The reader holds one poll open. Replying separately lets a long-running
  // wait_for_change coexist with a mark or a selection request.
  poll(signal: AbortSignal): Promise<CompanionJob | null> | null {
    if (this.poller || signal.aborted || !this.active()) return null;
    this.heartbeat();
    for (const entry of this.pending.values()) {
      if (entry.delivered) continue;
      entry.delivered = true;
      return Promise.resolve(entry.job);
    }
    return new Promise((resolve) => {
      const cancel = () => finish(null);
      const timer = setTimeout(cancel, 15_000);
      const finish = (job: CompanionJob | null) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        this.poller = undefined;
        resolve(job);
      };
      this.poller = finish;
      signal.addEventListener('abort', cancel, { once: true });
    });
  }

  reply(id: string, result: CompanionResult) {
    const call = this.pending.get(id);
    if (!call?.delivered || !this.active()) return false;
    call.finish(result);
    return true;
  }

  async call(command: CompanionCommand, signal: AbortSignal): Promise<CompanionResult> {
    if (signal.aborted || !this.active()) return ended;
    if (this.pending.size >= 4) return { error: 'Too many pending calls.' };
    const id = crypto.randomUUID();
    const job = { id, command };
    return new Promise((resolve) => {
      const cancel = () => finish({ error: 'Reader did not answer in time.' });
      const timer = setTimeout(cancel, command.name === 'wait_for_change' ? 17_000 : 6_000);
      const finish = (result: CompanionResult) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        this.pending.delete(id);
        resolve(result);
      };
      signal.addEventListener('abort', cancel, { once: true });
      this.pending.set(id, { job, delivered: !!this.poller, finish });
      this.poller?.(job);
    });
  }
}
