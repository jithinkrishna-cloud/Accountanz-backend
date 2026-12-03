import { execute, query, queryOne, withTransaction } from "../../database/connection.js";
import type { JobRunner } from "../../jobs/job-runner.js";
import { enqueue, RETRY_BACKOFF_SECONDS } from "../../jobs/job.repository.js";
import { logger } from "../../utils/logger.js";
import { runAction, type ActionOutcome } from "./workflow.actions.js";
import type { Module } from "./workflow.catalog.js";
import { firstFailing, istToday, loadRecord } from "./workflow.context.js";
import { EVENTS_JOB } from "./workflow.events.js";
import type { RunEvent } from "./workflow.recipients.js";
import type { RuleDefinition } from "./workflow.validation.js";

export const DATES_JOB = "workflow-dates";
export const RUN_JOB = "workflow-run";
const MAX_ATTEMPTS = RETRY_BACKOFF_SECONDS.length + 1;
/** Date rules run once a day from this India time; a day not checked within 24 hours of it is "missed". */
export const DAILY_CHECK_HOUR_IST = 8;
const CATCH_UP_DAYS = 7;

const json = <T>(v: unknown): T => (typeof v === "string" ? (JSON.parse(v) as T) : (v as T));
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

interface ActiveRule {
  id: number;
  version: number;
  module: Module;
  trigger_event: string;
  definition: RuleDefinition;
}

async function activeRules(triggerType: "event" | "date"): Promise<ActiveRule[]> {
  const rows = await query<{ id: number; version: number; module: Module; trigger_event: string; definition: unknown }>(
    `SELECT w.id, w.version, w.module, w.trigger_event, v.definition
       FROM workflow_rules w JOIN workflow_rule_versions v ON v.rule_id = w.id AND v.version = w.version
      WHERE w.enabled = 1 AND w.deleted_at IS NULL AND w.trigger_type = ?
      ORDER BY w.id`,
    [triggerType],
  );
  return rows.map((r) => ({ ...r, definition: json<RuleDefinition>(r.definition) }));
}

/** Not-matched runs are counted per rule per India day, not stored. */
const countNotMatched = (ruleId: number, conn?: Parameters<typeof execute>[2]) =>
  execute(`INSERT INTO workflow_rule_daily (rule_id, day, not_matched) VALUES (?, ?, 1) ON DUPLICATE KEY UPDATE not_matched = not_matched + 1`, [ruleId, istToday()], conn);

const queueRun = (runId: number) => enqueue(`wf-run/${runId}`, RUN_JOB, { runId });

// ── Events → runs ──

interface EventRow {
  id: number;
  module: Module;
  event_type: string;
  record_id: number;
  data: unknown;
}

/**
 * Turns outbox events into runs of the enabled rules they trigger (conditions checked now). One transaction per event
 * creates its runs and marks it processed, and a run is unique per rule and event, so a repeat creates nothing twice.
 */
export async function processEvents(batch = 200) {
  let total = 0;
  for (let round = 0; round < 10; round++) {
    const events = await query<EventRow>(`SELECT id, module, event_type, record_id, data FROM workflow_events WHERE processed_at IS NULL ORDER BY id LIMIT ${batch}`);
    if (!events.length) break;
    const rules = await activeRules("event");
    const idle: number[] = [];
    for (const ev of events) {
      const data = json<Record<string, unknown> | null>(ev.data);
      const matching = rules.filter(
        (r) =>
          r.module === ev.module &&
          r.trigger_event === ev.event_type &&
          (ev.event_type !== "status_changed" || r.definition.trigger.type !== "event" || !r.definition.trigger.to_status || r.definition.trigger.to_status === data?.to_status),
      );
      if (!matching.length) {
        idle.push(ev.id);
        continue;
      }
      const ctx = await loadRecord(ev.module, ev.record_id);
      const created = await withTransaction(async (conn) => {
        const ids: number[] = [];
        for (const r of ctx ? matching : []) {
          if (firstFailing(r.definition.conditions, ctx!) >= 0) {
            await countNotMatched(r.id, conn);
            continue;
          }
          const res = await execute(
            `INSERT IGNORE INTO workflow_runs (rule_id, rule_version, module, record_id, client_id, occurrence, event_id, snapshot) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [r.id, r.version, ev.module, ev.record_id, ctx!.clientId, `event:${ev.id}`, ev.id, JSON.stringify(ctx!.snapshot)],
            conn,
          );
          if (res.affectedRows === 1) ids.push(res.insertId);
        }
        await execute(`UPDATE workflow_events SET processed_at = UTC_TIMESTAMP(3) WHERE id = ?`, [ev.id], conn);
        return ids;
      });
      for (const id of created) await queueRun(id);
      total += created.length;
    }
    if (idle.length) await execute(`UPDATE workflow_events SET processed_at = UTC_TIMESTAMP(3) WHERE id IN (${idle.map(() => "?").join(", ")})`, idle);
    if (events.length < batch) break;
  }
  return total;
}

/**
 * Runs that never got their job (a crash between commit and queueing) are queued; runs whose job ran out of
 * attempts while stopped mid-run are marked failed.
 */
export async function sweepRuns() {
  const orphans = await query<{ id: number }>(
    `SELECT r.id FROM workflow_runs r LEFT JOIN jobs j ON j.job_key = CONCAT('wf-run/', r.id)
      WHERE r.status = 'pending' AND j.id IS NULL AND r.created_at < UTC_TIMESTAMP(3) - INTERVAL 1 MINUTE LIMIT 200`,
  );
  for (const r of orphans) await queueRun(r.id);
  await execute(
    `UPDATE workflow_runs r JOIN jobs j ON j.job_key = CONCAT('wf-run/', r.id)
        SET r.status = 'failed', r.finished_at = UTC_TIMESTAMP(3), r.summary = LEFT(CONCAT('Stopped: ', COALESCE(j.last_error, 'out of retries')), 500)
      WHERE r.status IN ('pending', 'running') AND j.status = 'dead'`,
  );
}

// ── Daily date check ──

/** Records due on a date that are still open. */
function openRecordsDue(module: Module, due: string) {
  const sql: Record<Module, string> = {
    task: `SELECT id FROM tasks WHERE due_date = ? AND status <> 'approved'`,
    request: `SELECT id FROM document_requests WHERE due_date = ? AND status = 'open'`,
    filing: `SELECT id FROM compliance_filings WHERE due_date = ? AND status NOT IN ('filed', 'not_applicable')`,
    invoice: `SELECT id FROM service_invoices WHERE due_date = ? AND status IN ('issued', 'overdue')`,
  };
  return query<{ id: number }>(`${sql[module]} ORDER BY id`, [due]);
}

/** The due date a date rule looks for on a given day. */
export function targetDueDate(trigger: RuleDefinition["trigger"], day: string) {
  if (trigger.type !== "date") return null;
  return trigger.when === "before" ? addDays(day, trigger.days) : trigger.when === "after" ? addDays(day, -trigger.days) : day;
}

/** One India day's date rules: a run per rule per open record due on its target date (or "missed" ones). */
export async function runDateRules(day: string, missed: boolean, onlyRuleIds?: number[]) {
  let runs = 0;
  for (const r of (await activeRules("date")).filter((x) => !onlyRuleIds || onlyRuleIds.includes(x.id))) {
    const due = targetDueDate(r.definition.trigger, day)!;
    for (const { id } of await openRecordsDue(r.module, due)) {
      const ctx = await loadRecord(r.module, id);
      if (!ctx) continue;
      if (firstFailing(r.definition.conditions, ctx) >= 0) {
        await countNotMatched(r.id);
        continue;
      }
      const res = await execute(
        `INSERT IGNORE INTO workflow_runs (rule_id, rule_version, module, record_id, client_id, occurrence, snapshot, status, summary, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${missed ? "UTC_TIMESTAMP(3)" : "NULL"})`,
        [r.id, r.version, r.module, id, ctx.clientId, `due:${due}`, JSON.stringify(ctx.snapshot), missed ? "missed" : "pending", missed ? `The daily check for ${day} didn't run within 24 hours` : null],
      );
      if (res.affectedRows === 1) {
        runs++;
        if (!missed) await queueRun(res.insertId);
      }
    }
  }
  return runs;
}

/**
 * The daily check at 08:00 India time (spec D4). Checked every few minutes; each day is done once. A day the server
 * missed is caught up within 24 hours of its 08:00; after that its runs are recorded as missed, not sent late.
 */
export async function checkDates(now = new Date()) {
  const last = (await queryOne<{ day: string | null }>(`SELECT MAX(day) AS day FROM workflow_date_checks WHERE status IN ('done', 'missed')`))?.day ?? null;
  const done: string[] = [];
  for (const { day, missed } of daysToCheck(last, now)) {
    await execute(`INSERT INTO workflow_date_checks (day, status) VALUES (?, 'running') ON DUPLICATE KEY UPDATE status = 'running', started_at = UTC_TIMESTAMP(3)`, [day]);
    const runs = await runDateRules(day, missed);
    await execute(`UPDATE workflow_date_checks SET status = ?, runs = ?, finished_at = UTC_TIMESTAMP(3) WHERE day = ?`, [missed ? "missed" : "done", runs, day]);
    if (missed) logger.warn({ day, runs }, "Workflow date check missed its 24-hour window; runs recorded as missed");
    done.push(day);
  }
  return done;
}

/**
 * The India days the check should handle now, after the last day it finished: each day from its 08:00 on; a day
 * more than 24 hours past its 08:00 is missed. Before the first check ever, only today counts.
 */
export function daysToCheck(lastDone: string | null, now: Date) {
  const today = istToday(now);
  let day = lastDone ? addDays(lastDone, 1) : today;
  if (day < addDays(today, -CATCH_UP_DAYS)) day = addDays(today, -CATCH_UP_DAYS);
  const days: { day: string; missed: boolean }[] = [];
  for (; day <= today; day = addDays(day, 1)) {
    const opens = new Date(`${day}T${String(DAILY_CHECK_HOUR_IST).padStart(2, "0")}:00:00+05:30`).getTime();
    if (now.getTime() < opens) break;
    days.push({ day, missed: now.getTime() >= opens + 86_400_000 });
  }
  return days;
}

// ── Running a run ──

interface RunRow {
  id: number;
  rule_id: number;
  rule_version: number;
  module: Module;
  record_id: number;
  event_id: number | null;
  snapshot: unknown;
  status: string;
  rule_name: string;
  definition: unknown;
}

/**
 * Runs a run's actions in order, each on its own; actions already done (a retry, or a repeat after a crash) are
 * not repeated. A temporary failure leaves the run pending and throws, so its job retries (1, 5, 30 minutes);
 * on the last attempt, or when only permanent failures are left, the run finishes as failed or partly done.
 */
export async function executeRun(runId: number, opts: { final: boolean }) {
  const run = await queryOne<RunRow>(
    `SELECT r.id, r.rule_id, r.rule_version, r.module, r.record_id, r.event_id, r.snapshot, r.status, w.name AS rule_name, v.definition
       FROM workflow_runs r JOIN workflow_rules w ON w.id = r.rule_id JOIN workflow_rule_versions v ON v.rule_id = r.rule_id AND v.version = r.rule_version
      WHERE r.id = ?`,
    [runId],
  );
  if (!run || (run.status !== "pending" && run.status !== "running")) return;
  await execute(`UPDATE workflow_runs SET status = 'running', attempts = attempts + 1, started_at = COALESCE(started_at, UTC_TIMESTAMP(3)) WHERE id = ?`, [runId]);

  const finish = (status: string, summary: string | null) =>
    execute(`UPDATE workflow_runs SET status = ?, summary = ?, finished_at = UTC_TIMESTAMP(3) WHERE id = ?`, [status, summary?.slice(0, 500) ?? null, runId]);

  const def = json<RuleDefinition>(run.definition);
  const ctx = await loadRecord(run.module, run.record_id);
  if (!ctx) return finish("skipped", "The record no longer exists");

  const ev = run.event_id ? await queryOne<{ event_type: string; actor_id: number | null; data: unknown }>(`SELECT event_type, actor_id, data FROM workflow_events WHERE id = ?`, [run.event_id]) : null;
  const event: RunEvent | null = ev ? { type: ev.event_type, actorId: ev.actor_id, data: json(ev.data) } : null;
  const previous = new Map(
    (await query<{ idx: number; status: ActionOutcome["status"]; detail: string | null }>(`SELECT idx, status, detail FROM workflow_run_actions WHERE run_id = ?`, [runId])).map((a) => [a.idx, a]),
  );

  const outcomes: ActionOutcome[] = [];
  for (const [idx, action] of def.actions.entries()) {
    const before = previous.get(idx);
    if (before && before.status !== "failed") {
      outcomes.push({ status: before.status });
      continue;
    }
    const o = await runAction(action, ctx, { runId, idx, ruleName: run.rule_name, event, snapshot: json(run.snapshot) ?? {} });
    outcomes.push(o);
    await execute(
      `INSERT INTO workflow_run_actions (run_id, idx, type, status, recipients, skipped, detail, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE status = VALUES(status), recipients = VALUES(recipients), skipped = VALUES(skipped), detail = VALUES(detail), error = VALUES(error)`,
      [runId, idx, action.type, o.status, JSON.stringify(o.recipients ?? []), JSON.stringify(o.skipped ?? []), o.detail?.slice(0, 500) ?? null, o.error?.slice(0, 1000) ?? null],
    );
  }

  const failed = outcomes.filter((o) => o.status === "failed");
  const doneCount = outcomes.filter((o) => o.status === "done").length;
  if (failed.some((o) => o.transient) && !opts.final) {
    await execute(`UPDATE workflow_runs SET status = 'pending', summary = ? WHERE id = ?`, [`Retrying: ${failed[0]!.error ?? "failed"}`.slice(0, 500), runId]);
    throw new Error(failed.map((o) => o.error).join(" · "));
  }
  const status = failed.length ? (doneCount ? "partly_done" : "failed") : doneCount ? "done" : "skipped";
  const summary = failed.length
    ? failed.map((o) => o.error).join(" · ")
    : outcomes.every((o) => o.status === "skipped")
      ? "Nothing to do (nobody to notify, or the field was left alone)"
      : `${doneCount} of ${outcomes.length} action${outcomes.length === 1 ? "" : "s"} done`;
  await finish(status, summary);
}

/** Housekeeping: runs (and their actions) after 12 months (decision D5), processed events after 30 days, counts and checks after 13 months. */
export async function purgeWorkflowHistory() {
  const runs = (await execute(`DELETE FROM workflow_runs WHERE created_at < UTC_TIMESTAMP() - INTERVAL 12 MONTH LIMIT 10000`)).affectedRows;
  const events = (await execute(`DELETE FROM workflow_events WHERE processed_at < UTC_TIMESTAMP() - INTERVAL 30 DAY LIMIT 10000`)).affectedRows;
  await execute(`DELETE FROM workflow_rule_daily WHERE day < CURDATE() - INTERVAL 13 MONTH`);
  await execute(`DELETE FROM workflow_date_checks WHERE day < CURDATE() - INTERVAL 13 MONTH`);
  return runs + events;
}

export function registerWorkflowJobs(runner: JobRunner) {
  runner.recurring(EVENTS_JOB, {
    everySeconds: 10,
    firstDelaySeconds: 5,
    leaseSeconds: 120,
    run: async () => {
      await processEvents();
      await sweepRuns();
    },
  });
  runner.recurring(DATES_JOB, { everySeconds: 300, firstDelaySeconds: 30, leaseSeconds: 900, run: () => checkDates() });
  runner.oneOff(RUN_JOB, {
    leaseSeconds: 300,
    run: (ctx) => executeRun((ctx.payload as { runId: number }).runId, { final: ctx.attempt >= MAX_ATTEMPTS }),
  });
}
