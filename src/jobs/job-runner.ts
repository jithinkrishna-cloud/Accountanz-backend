import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { logger } from "../utils/logger.js";
import * as repo from "./job.repository.js";

export interface JobContext {
  jobId: number;
  jobKey: string;
  attempt: number;
  payload: unknown;
  /** True when this run took over from a worker that stopped mid-run. */
  recovered: boolean;
}

interface Handler {
  run: (ctx: JobContext) => Promise<unknown>;
  recurring?: { everySeconds: number; firstDelaySeconds: number };
  leaseSeconds: number;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)) || "Failed";

/**
 * Runs background jobs from the `jobs` table. Every server runs one; the database decides who runs what, so a job
 * runs on one server at a time, and a job left behind by a crashed server is picked up again once its lease runs out.
 *
 * A job can still run twice (a crash after it did its work, before it recorded that), so job code must be safe to
 * repeat: in-app notices are unique per person and event, and emails a job sends use sendMail({ once: true }).
 */
export class JobRunner {
  readonly workerId: string;
  private readonly handlers = new Map<string, Handler>();
  private readonly running = new Set<Promise<void>>();
  private timer: NodeJS.Timeout | null = null;
  private polling = false;

  constructor(private readonly opts: { workerId?: string; pollMs?: number; concurrency?: number } = {}) {
    this.workerId = opts.workerId ?? `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  }

  /** A job that runs every `everySeconds` (counted from when the last run started, like setInterval). */
  recurring(kind: string, def: { everySeconds: number; firstDelaySeconds?: number; leaseSeconds?: number; run: (ctx: JobContext) => Promise<unknown> }) {
    this.handlers.set(kind, {
      run: def.run,
      recurring: { everySeconds: def.everySeconds, firstDelaySeconds: def.firstDelaySeconds ?? 0 },
      leaseSeconds: def.leaseSeconds ?? Math.max(60, Math.min(def.everySeconds, 600)),
    });
    return this;
  }

  /** The handler for one-off jobs of this kind (queued with repo.enqueue). */
  oneOff(kind: string, def: { leaseSeconds?: number; run: (ctx: JobContext) => Promise<unknown> }) {
    this.handlers.set(kind, { run: def.run, leaseSeconds: def.leaseSeconds ?? 300 });
    return this;
  }

  kinds() {
    return [...this.handlers.keys()];
  }

  /** The recurring jobs and their timing (the Background jobs page and tests). */
  schedule() {
    return [...this.handlers].flatMap(([kind, h]) => (h.recurring ? [{ kind, ...h.recurring, leaseSeconds: h.leaseSeconds }] : []));
  }

  /** Writes the recurring jobs' rows and starts polling. */
  async start() {
    for (const [kind, h] of this.handlers) {
      if (h.recurring) await repo.upsertRecurring(kind, h.recurring.everySeconds, h.recurring.firstDelaySeconds, h.leaseSeconds);
    }
    if (this.timer) return;
    this.timer = setInterval(() => void this.poll(), this.opts.pollMs ?? 1000);
    this.timer.unref();
    logger.info({ worker: this.workerId, jobs: this.kinds() }, "Job runner started");
  }

  /** Stops taking new jobs. Runs in progress finish (or, if the process exits first, are taken over after their lease). */
  async stop(waitMs = 0) {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (waitMs > 0) await Promise.race([this.drain(), new Promise((r) => setTimeout(r, waitMs))]);
  }

  /** One claim pass; runs what it claimed in the background. */
  async poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      const free = (this.opts.concurrency ?? 4) - this.running.size;
      const claimed = await repo.claimDue(this.workerId, this.kinds(), free);
      for (const job of claimed) {
        const p: Promise<void> = this.execute(job).finally(() => this.running.delete(p));
        this.running.add(p);
      }
    } catch (err) {
      logger.error({ err, worker: this.workerId }, "Job claim failed");
    } finally {
      this.polling = false;
    }
  }

  async drain() {
    while (this.running.size) await Promise.all([...this.running]);
  }

  /** Claim once and wait for everything claimed to finish (tests, and scripts). */
  async runOnce() {
    await this.poll();
    await this.drain();
  }

  private async execute(job: repo.ClaimedJob) {
    const h = this.handlers.get(job.kind);
    if (!h) return; // not claimable: claimDue only takes our kinds
    if (job.recovered) logger.warn({ job: job.job_key, worker: this.workerId }, "Job taken over after its previous run stopped without finishing");
    const started = Date.now();
    // Renew the lease while running; a third of it leaves room for a slow database.
    const beat = setInterval(
      () =>
        void repo.heartbeat(job.id, this.workerId).then(
          (held) => !held && logger.warn({ job: job.job_key, worker: this.workerId }, "Job lease lost while running"),
          (err: unknown) => logger.error({ err, job: job.job_key }, "Job heartbeat failed"),
        ),
      Math.max(1000, (job.lease_seconds * 1000) / 3),
    );
    beat.unref();
    let outcome: { ok: true } | { ok: false; error: string };
    try {
      await h.run({ jobId: job.id, jobKey: job.job_key, attempt: job.attempts, payload: job.payload, recovered: job.recovered });
      outcome = { ok: true };
    } catch (err) {
      logger.error({ err, job: job.job_key }, "Job failed");
      outcome = { ok: false, error: errorText(err) };
    } finally {
      clearInterval(beat);
    }
    try {
      const counted = await repo.finish(job.id, this.workerId, outcome, Date.now() - started);
      if (!counted) logger.warn({ job: job.job_key, worker: this.workerId }, "Job finished after losing its lease; result not recorded");
    } catch (err) {
      // The lease runs out and another worker takes the job over; the work itself is safe to repeat.
      logger.error({ err, job: job.job_key }, "Couldn't record job result");
    }
  }
}

/**
 * Runs steps in order; a failing step doesn't stop the ones after it (as the old timer chains did), but the job
 * still fails afterwards so the failure shows on the Background jobs page.
 */
export async function runSteps(steps: [name: string, fn: () => Promise<unknown>][]) {
  const failed: string[] = [];
  for (const [name, fn] of steps) {
    try {
      await fn();
    } catch (err) {
      logger.error({ err, step: name }, `${name} failed`);
      failed.push(`${name}: ${errorText(err)}`);
    }
  }
  if (failed.length) throw new Error(failed.join(" · "));
}

/** This server's runner. */
export const jobRunner = new JobRunner();
