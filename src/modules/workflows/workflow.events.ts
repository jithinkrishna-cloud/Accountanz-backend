import type { PoolConnection } from "mysql2/promise";
import { execute } from "../../database/connection.js";
import { runSoon } from "../../jobs/job.repository.js";
import { logger } from "../../utils/logger.js";
import type { Module } from "./workflow.catalog.js";

export interface WorkflowEvent {
  module: Module;
  type: string;
  recordId: number;
  clientId: number | null;
  actorId?: number | null;
  data?: Record<string, unknown> | null;
}

/** The job that turns events into rule runs. */
export const EVENTS_JOB = "workflow-events";

/**
 * Records an event in the outbox, inside the caller's transaction: a change that rolls back records nothing, and a
 * saved change is never missed. Field updates made by rules don't call this, so rules never trigger other rules.
 */
export async function emitWorkflowEvent(conn: PoolConnection, e: WorkflowEvent) {
  await execute(
    `INSERT INTO workflow_events (module, event_type, record_id, client_id, actor_id, data) VALUES (?, ?, ?, ?, ?, ?)`,
    [e.module, e.type, e.recordId, e.clientId, e.actorId ?? null, e.data ? JSON.stringify(e.data) : null],
    conn,
  );
  // Ask for the events job to run now rather than at its next turn (after the commit; harmless if it rolled back).
  setTimeout(() => void runSoon(EVENTS_JOB).catch((err: unknown) => logger.warn({ err }, "Couldn't wake the workflow events job")), 250).unref();
}

/** A task's status changed: the generic event, plus the specific one (submitted / returned / approved). */
export async function emitTaskStatus(conn: PoolConnection, t: { id: number; clientId: number; actorId: number | null; from: string; to: string }) {
  if (t.from === t.to) return;
  await emitWorkflowEvent(conn, { module: "task", type: "status_changed", recordId: t.id, clientId: t.clientId, actorId: t.actorId, data: { from_status: t.from, to_status: t.to } });
  if (t.to === "submitted" || t.to === "returned" || t.to === "approved") {
    await emitWorkflowEvent(conn, { module: "task", type: t.to, recordId: t.id, clientId: t.clientId, actorId: t.actorId, data: { from_status: t.from, to_status: t.to } });
  }
}
