import { logger } from './logger.js';

/**
 * One Slack message that changes as an answer is worked out: what PERBot is checking, then the answer
 * as it is written, then the finished version. Edits are spaced out (Slack limits them) and sent one at
 * a time, so an old edit can never land on top of the final answer.
 */
export interface LiveReplyIo {
  post(text: string, blocks?: any[]): Promise<{ ts?: string }>;
  update(ts: string, text: string, blocks?: any[]): Promise<unknown>;
}

const PREFIX = ':mag: ';

/** A message still being worked on; thread readers skip it. */
export const isProgressMessage = (text: string): boolean => text.startsWith(PREFIX) || text.endsWith(' :writing_hand:');

export class LiveReply {
  private ts: string | undefined;
  private shown = '';
  private next: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private sending: Promise<void> = Promise.resolve();
  private done = false;

  constructor(private readonly io: LiveReplyIo, private readonly gapMs = 1300) {}

  /** What PERBot is doing. The first call posts the message. */
  status(text: string): void {
    this.queue(`${PREFIX}_${text}_`);
  }

  /** The answer so far. */
  partial(text: string): void {
    // A half-written *bold* or `code` span would flicker, so show whole lines or sentences.
    const cut = Math.max(text.lastIndexOf('\n'), text.lastIndexOf('. ') + 1);
    if (cut >= 40) this.queue(`${text.slice(0, Math.min(cut, 2800)).trim()} :writing_hand:`);
  }

  /** Returns the message's ts. */
  async finish(text: string, blocks?: any[]): Promise<string | undefined> {
    this.done = true;
    if (this.timer) clearTimeout(this.timer);
    await this.sending;
    if (this.ts) {
      try {
        await this.io.update(this.ts, text, blocks);
        return this.ts;
      } catch (err) {
        logger.warn('Could not edit the progress message; posting the answer instead.', err);
      }
    }
    return (await this.io.post(text, blocks)).ts;
  }

  private queue(text: string): void {
    if (this.done) return;
    this.next = text;
    if (!this.timer) this.send();
  }

  private send(): void {
    const text = this.next;
    this.next = null;
    if (text === null || text === this.shown || this.done) {
      this.timer = null;
      return;
    }
    this.shown = text;
    this.sending = this.sending.then(async () => {
      try {
        if (this.ts) await this.io.update(this.ts, text);
        else this.ts = (await this.io.post(text)).ts;
      } catch (err) {
        logger.warn('Could not show progress.', err);
      }
    });
    this.timer = setTimeout(() => this.send(), this.gapMs);
  }
}
