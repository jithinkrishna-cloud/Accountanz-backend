import { logger } from "../../utils/logger.js";

/**
 * Brings one or more clients' filings up to date straight after something that decides them changed: registrations,
 * business type or state, turnover, the package or its services, the team. Call it after the save has committed.
 * It never throws: the save has already happened, and the 6-hourly job catches up anything that fails here.
 */
export async function refreshClientCompliance(...clientIds: (number | null | undefined)[]) {
  const ids = [...new Set(clientIds.filter((id): id is number => typeof id === "number" && id > 0))];
  if (!ids.length) return;
  try {
    // Loaded on use: the services that call this are imported by modules the compliance service itself depends on.
    const { generateForClient } = await import("./compliance.service.js");
    for (const id of ids) {
      try {
        await generateForClient(id);
      } catch (err) {
        logger.warn({ err, clientId: id }, "Couldn't refresh the client's compliance filings; the next scheduled run will");
      }
    }
  } catch (err) {
    logger.warn({ err, clientIds: ids }, "Couldn't refresh compliance filings; the next scheduled run will");
  }
}
