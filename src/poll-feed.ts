import { Feed } from "./feed";
import { Quote } from "./types";

/** Thrown by `PollFeed.poll` when polling again is pointless (e.g. the market doesn't exist). */
export class FatalFeedError extends Error {}

/**
 * A feed that reads a REST endpoint every `pollSeconds()` (never faster than every 10 s), backing off
 * exponentially on errors up to 5 minutes, and giving up on a `FatalFeedError`.
 */
export abstract class PollFeed extends Feed {
  private timer: number | null = null;
  private failures = 0;
  private inFlight = false;
  private fatal = false;

  constructor(private pollSeconds: () => number) {
    super("poll");
  }

  /** One read: the quote fields to publish. Throw to report an error. */
  protected abstract poll(): Promise<Partial<Quote>>;

  start() {
    if (this.running || this.fatal) return;
    this.running = true;
    if (this.quote.status === "paused") this.update({ status: this.quote.updatedAt ? "stale" : "connecting" }, false);
    void this.tick();
  }

  stop() {
    this.running = false;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    if (this.quote.status !== "error") this.update({ status: "paused" }, false);
  }

  private schedule() {
    if (!this.running || this.fatal) return;
    const base = Math.max(10, this.pollSeconds()) * 1000;
    const delay = this.failures ? Math.min(base * 2 ** this.failures, 5 * 60_000) : base;
    this.timer = window.setTimeout(() => void this.tick(), delay);
  }

  private async tick() {
    if (!this.running || this.inFlight || this.fatal) return;
    this.inFlight = true;
    try {
      const patch = await this.poll();
      this.failures = 0;
      this.update({ updatedAt: Date.now(), ...patch });
    } catch (e) {
      this.failures++;
      if (e instanceof FatalFeedError) {
        this.fatal = true;
        this.running = false; // nothing to poll; don't count as a running feed
      }
      this.update({ status: this.quote.updatedAt ? "stale" : "error", error: (e as Error).message }, false);
    } finally {
      this.inFlight = false;
      this.schedule();
    }
  }
}
