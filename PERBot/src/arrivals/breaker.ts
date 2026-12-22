import { isQuietHoursET } from '../utils/schedule.js';

/** Consecutive failures that may post the public "couldn't process that photo" line. */
const MAX_PUBLIC_REPLIES = 2;
/** The failure that tells the maintainer something is down, rather than one bad photo. */
const ALERT_AT = 2;

/**
 * Counts consecutive photo failures so an outage is reported once, to the one person who can
 * fix it, instead of on every photo in the channel (2026-12-21: 16 public warnings in a day).
 * In memory: a restart starts the count again. The maintainer alert respects quiet hours, so an
 * overnight one is held until `takeHeld` is polled in the morning, and dropped if photos recover first.
 */
export class FailureBreaker {
  private failures = 0;
  private held: string | null = null;

  /** Record a failure. `reply`: the public line is still allowed. `alert`: DM this to the maintainer now. */
  failed(err: unknown, now: Date = new Date()): { reply: boolean; alert: string | null } {
    this.failures++;
    if (this.failures === ALERT_AT) this.held = err instanceof Error ? err.message : String(err);
    return { reply: this.failures <= MAX_PUBLIC_REPLIES, alert: this.takeHeld(now) };
  }

  succeeded(): void {
    this.failures = 0;
    this.held = null;
  }

  /** The unsent alert, once, when it's not quiet hours. */
  takeHeld(now: Date = new Date()): string | null {
    if (this.held === null || isQuietHoursET(now)) return null;
    const message = this.held;
    this.held = null;
    return message;
  }
}
