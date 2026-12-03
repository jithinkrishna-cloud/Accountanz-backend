/**
 * Client request reference numbers: CR-10001 for request 1, CR-10042 for request 42. Derived from the id, never
 * stored, so every request (old and new) has one and it can't change. The SQL form gives the same text in queries.
 */
export const CR_OFFSET = 10_000;
export const crNumber = (requestId: number) => `CR-${CR_OFFSET + requestId}`;
export const crNumberSql = (idColumn: string) => `CONCAT('CR-', ${idColumn} + ${CR_OFFSET})`;
/** "CR-10042 · Bank statements for November": how a request is named in notifications, emails and the audit log. */
export const requestLabel = (requestId: number, description: string) => `${crNumber(requestId)} · ${description}`;
