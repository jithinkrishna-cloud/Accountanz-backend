import { queryOne } from "../../database/connection.js";
import type { AuthUser } from "../../types/auth.types.js";
import { AppError } from "../../utils/app-error.js";
import { updateFiling } from "../compliance/compliance.service.js";
import { startTask, submitTask, updateTask } from "../tasks/task.service.js";
import type { SpaceContext } from "../projects/project.types.js";
import { FILING_LANE, spaceLanes, TASK_LANE, type Lane } from "./item.sources.js";
import type { ItemDetail } from "./item.types.js";
import type { UpdateItemInput } from "./item.validation.js";

/**
 * The board side of linked items. A change made on the board to something the task or filing owns is carried out by
 * the task or filing service, with its own permission checks and rules, and that service's mirror then moves the item.
 * So moving a card never approves a task or files a return: those still happen only through review and filing.
 */

type Linked = Pick<ItemDetail, "source_task_id" | "source_filing_id" | "status_id">;

export const isLinked = (i: Pick<ItemDetail, "source_task_id" | "source_filing_id">) => i.source_task_id !== null || i.source_filing_id !== null;

const ITEM_TO_TASK_PRIORITY: Record<string, "urgent" | "high" | "medium" | "low"> = { highest: "urgent", high: "high", medium: "medium", low: "low", lowest: "low" };

const refuse = (message: string) => AppError.conflict(message);

/** A new board status for a linked item: the matching action on the task or filing, or a refusal saying where to go. */
export async function applySourceStatus(actor: AuthUser, space: SpaceContext, item: Linked, statusId: number) {
  const { laneOf } = await spaceLanes(space.id);
  const to: Lane = laneOf(statusId);

  if (item.source_task_id) {
    const id = item.source_task_id;
    const t = await queryOne<{ status: string }>(`SELECT status FROM tasks WHERE id = ?`, [id]);
    if (!t) throw AppError.notFound("Task");
    if (TASK_LANE[t.status] === to) return; // already there (e.g. moving between two In Progress columns)
    if (to === "doing") return void (await startTask(actor, id));
    if (to === "review") return void (await submitTask(actor, id));
    if (to === "done") throw refuse("A task is done when its reviewer approves it. Submit it for review, and the reviewer approves it in Reviews.");
    throw refuse("A task can't go back to To Do once work has started.");
  }

  if (item.source_filing_id) {
    const id = item.source_filing_id;
    const f = await queryOne<{ status: string }>(`SELECT status FROM compliance_filings WHERE id = ?`, [id]);
    if (!f) throw AppError.notFound("Filing");
    if (FILING_LANE[f.status] === to) return;
    if (to === "todo") return void (await updateFiling(actor, id, { status: "upcoming" }));
    if (to === "doing") return void (await updateFiling(actor, id, { status: "in_progress" }));
    if (to === "review") throw refuse("Filings have no review step. Keep it In Progress until it's filed.");
    throw refuse("Mark the filing as filed on the filing itself, with the acknowledgement number and proof. The card moves to Done when it's filed.");
  }
}

/**
 * Board edits to a linked item. Title, due date, client, type and parent belong to the task or filing; the assignee
 * (and a task's priority) are changed on the source. Returns what is left for the board to apply itself.
 */
export async function applySourceFields(actor: AuthUser, space: SpaceContext, item: ItemDetail, input: UpdateItemInput): Promise<UpdateItemInput> {
  const what = item.source_task_id ? "task" : "filing";
  const owned = (field: string) => new AppError("VALIDATION_ERROR", `This comes from the ${what}. Change it on the ${what}.`, { fieldErrors: { [field]: [`Change it on the ${what}`] } });
  if (input.title !== undefined && input.title !== item.title) throw owned("title");
  if (input.due_date !== undefined && (input.due_date ?? null) !== (item.due_date ?? null)) throw owned("due_date");
  if (input.client_id !== undefined && input.client_id !== item.client_id) throw owned("client_id");
  if (input.type !== undefined && input.type !== item.type) throw owned("type");
  if (input.parent_number !== undefined && (input.parent_number ?? null) !== (item.parent_number ?? null)) throw owned("parent_number");

  const rest: UpdateItemInput = { ...input };
  delete rest.title;
  delete rest.due_date;
  delete rest.client_id;
  delete rest.type;
  delete rest.parent_number;

  if (input.status_id !== undefined && input.status_id !== item.status_id) await applySourceStatus(actor, space, item, input.status_id);

  if (input.assignee_id !== undefined && input.assignee_id !== item.assignee_id) {
    if (item.source_task_id) {
      if (!input.assignee_id) throw new AppError("VALIDATION_ERROR", "A task always has an assignee", { fieldErrors: { assignee_id: ["Pick an assignee"] } });
      await updateTask(actor, item.source_task_id, { assignee_id: input.assignee_id });
    } else await updateFiling(actor, item.source_filing_id!, { assignee_id: input.assignee_id ?? null });
  }
  delete rest.assignee_id;

  // A task's priority is the task's; a filing has none, so the board keeps its own.
  if (item.source_task_id && input.priority !== undefined && input.priority !== item.priority) {
    await updateTask(actor, item.source_task_id, { priority: ITEM_TO_TASK_PRIORITY[input.priority] });
    delete rest.priority;
  }
  return rest;
}
