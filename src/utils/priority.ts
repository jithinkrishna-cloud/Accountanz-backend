/** The one priority scale for tasks and client requests (lowest first). */
export const PRIORITIES = ["low", "medium", "high", "urgent"] as const;
export type Priority = (typeof PRIORITIES)[number];

/** ORDER BY fragment: most urgent first. */
export const priorityOrderSql = (column: string) => `FIELD(${column}, 'urgent', 'high', 'medium', 'low')`;
