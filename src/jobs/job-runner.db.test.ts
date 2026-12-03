import { afterAll, describe, expect, it } from "vitest";

const { pool, execute, query, queryOne } = await import("../database/connection.js");
const { JobRunner } = await import("./job-runner.js");
const repo = await import("./job.repository.js");

/**
 * The job table against a real database: two workers never run the same job, a job left by a crashed worker is
 * taken over, a live job keeps its lease, a late finish from a worker that lost its lease is ignored, and one-off
 * jobs retry with backoff. Each test uses its own job kinds, so the dev server's runner never touches them.
 * Run with RUN_DB_TESTS=1.
 */
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("job runner (real DB)", () => {
  const tag = `zz-job-${Date.now()}`;
  const kind = (name: string) => `${tag}-${name}`;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const row = (key: string) => queryOne<{ status: string; attempts: number; consecutive_failures: number; last_error: string | null; locked_by: string | null; run_at: string; secs_to_run: number }>(
    `SELECT status, attempts, consecutive_failures, last_error, locked_by, run_at, TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(3), run_at) AS secs_to_run FROM jobs WHERE job_key = ?`,
    [key],
  );
  const makeDue = (key: string) => execute(`UPDATE jobs SET run_at = UTC_TIMESTAMP(3) - INTERVAL 1 SECOND WHERE job_key = ?`, [key]);

  afterAll(async () => {
    await execute(`DELETE FROM jobs WHERE kind LIKE ?`, [`${tag}%`]);
    await pool.end();
  });

  it("two workers claiming at the same moment never run the same job twice", async () => {
    const k = kind("many");
    const runs = new Map<string, number>();
    const define = (r: InstanceType<typeof JobRunner>) =>
      r.oneOff(k, { run: async (ctx) => { runs.set(ctx.jobKey, (runs.get(ctx.jobKey) ?? 0) + 1); await sleep(5); } });
    const a = define(new JobRunner({ workerId: `${tag}-A`, concurrency: 6 }));
    const b = define(new JobRunner({ workerId: `${tag}-B`, concurrency: 6 }));
    for (let i = 0; i < 40; i++) await repo.enqueue(`${k}/${i}`, k, { i });

    for (let round = 0; round < 20 && runs.size < 40; round++) await Promise.all([a.runOnce(), b.runOnce(), a.runOnce(), b.runOnce()]);

    expect(runs.size).toBe(40);
    expect([...runs.values()].every((n) => n === 1)).toBe(true);
    const done = await query<{ n: number }>(`SELECT COUNT(*) AS n FROM jobs WHERE kind = ? AND status = 'succeeded'`, [k]);
    expect(done[0].n).toBe(40);
  });

  it("a recurring job runs once per interval however many workers poll", async () => {
    const k = kind("recurring");
    let runs = 0;
    const workers = [1, 2, 3].map((i) => new JobRunner({ workerId: `${tag}-R${i}` }).recurring(k, { everySeconds: 3600, run: async () => { runs++; await sleep(50); } }));
    for (const w of workers) await w.start().then(() => w.stop());
    await Promise.all(workers.flatMap((w) => [w.runOnce(), w.runOnce()]));
    expect(runs).toBe(1);
    const r = await row(k);
    expect(r).toMatchObject({ status: "pending", consecutive_failures: 0 });
    expect(r!.secs_to_run).toBeGreaterThan(3500); // next run one interval after this one started
    await Promise.all(workers.map((w) => w.runOnce()));
    expect(runs).toBe(1); // not due again
  });

  it("takes over a job whose worker crashed mid-run, and ignores that worker's late finish", async () => {
    const k = kind("crash");
    await repo.enqueue(k, k, null, { leaseSeconds: 1 });
    // A worker claims it and dies: no heartbeat, never finishes.
    const [dead] = await repo.claimDue(`${tag}-dead`, [k], 1);
    expect(dead).toMatchObject({ job_key: k, recovered: false, attempts: 1 });

    let ran = 0;
    const survivor = new JobRunner({ workerId: `${tag}-survivor` }).oneOff(k, { leaseSeconds: 1, run: async (ctx) => { ran++; expect(ctx.recovered).toBe(true); } });
    await survivor.runOnce();
    expect(ran).toBe(0); // the lease hasn't run out yet: it's still the dead worker's
    await sleep(1300);
    await survivor.runOnce();
    expect(ran).toBe(1);

    let r = await row(k);
    expect(r).toMatchObject({ status: "succeeded", attempts: 2, locked_by: null });
    expect(r!.last_error).toContain(`Stopped without finishing on ${tag}-dead`);

    // The crashed worker comes back and reports: it no longer holds the job, so nothing changes.
    expect(await repo.finish(dead!.id, `${tag}-dead`, { ok: false, error: "late" }, 1)).toBe(false);
    r = await row(k);
    expect(r).toMatchObject({ status: "succeeded", attempts: 2 });
  });

  it("a live job keeps its lease, so nobody takes it over while it runs", async () => {
    const k = kind("long");
    let runs = 0;
    const a = new JobRunner({ workerId: `${tag}-slow` }).recurring(k, { everySeconds: 3600, leaseSeconds: 2, run: async () => { runs++; await sleep(3500); } });
    const b = new JobRunner({ workerId: `${tag}-eager` }).recurring(k, { everySeconds: 3600, leaseSeconds: 2, run: async () => { runs++; } });
    await a.start().then(() => a.stop());
    await a.poll(); // claims and starts running
    await sleep(2600); // longer than the lease: only the heartbeat keeps it
    await b.runOnce();
    await a.drain();
    expect(runs).toBe(1);
    expect(await row(k)).toMatchObject({ status: "pending", consecutive_failures: 0 });
  });

  it("one-off jobs retry after 1, 5 and 30 minutes, then become dead; the same key is one job", async () => {
    const k = kind("flaky");
    expect(await repo.enqueue(k, k, { x: 1 })).toBe(true);
    expect(await repo.enqueue(k, k, { x: 2 })).toBe(false);
    const w = new JobRunner({ workerId: `${tag}-retry` }).oneOff(k, { run: async () => { throw new Error("provider down"); } });

    const waits: number[] = [];
    for (let i = 0; i < 4; i++) {
      await w.runOnce();
      const r = await row(k);
      if (r!.status === "pending") waits.push(r!.secs_to_run);
      await makeDue(k);
    }
    expect(waits.map((s) => Math.round(s / 60))).toEqual([1, 5, 30]);
    expect(await row(k)).toMatchObject({ status: "dead", attempts: 4, consecutive_failures: 4, last_error: "provider down" });
  });

  it("a failing recurring job waits for its next interval, shows the error, and recovers", async () => {
    const k = kind("recurring-fail");
    let fail = true;
    const w = new JobRunner({ workerId: `${tag}-rf` }).recurring(k, { everySeconds: 600, run: async () => { if (fail) throw new Error("smtp down"); } });
    await w.start().then(() => w.stop());
    await w.runOnce();
    let r = await row(k);
    expect(r).toMatchObject({ status: "pending", consecutive_failures: 1, last_error: "smtp down" });
    expect(r!.secs_to_run).toBeGreaterThan(590);
    fail = false;
    await makeDue(k);
    await w.runOnce();
    r = await row(k);
    expect(r).toMatchObject({ status: "pending", consecutive_failures: 0 });
  });

  it("only claims kinds the server can run", async () => {
    const k = kind("foreign");
    await repo.enqueue(k, k, null);
    const w = new JobRunner({ workerId: `${tag}-other` }).oneOff(kind("unrelated"), { run: async () => undefined });
    await w.runOnce();
    expect(await row(k)).toMatchObject({ status: "pending", attempts: 0 });
  });
});
