import { query } from "../../database/connection.js";
import { activeAssignmentSql } from "../access/client-access.js";
import { notifyInApp } from "../notifications/inbox.service.js";
import { findConnection } from "./journl.repository.js";

/**
 * Tells admins, the staff assigned to the client and the client's owners that JournL access ended. The event key
 * carries the connection's `connected_at`, so one incident notifies once however many runs fail, and a later
 * revocation after the owner reconnects notifies again.
 */
export async function notifyReconnect(connectionId: number) {
  const c = await findConnection(connectionId);
  if (!c) return;
  const [{ name } = { name: "this client" }] = await query<{ name: string }>(`SELECT COALESCE(trade_name, legal_name) AS name FROM clients WHERE id = ?`, [c.client_id]);
  const people = await query<{ id: number }>(
    `SELECT id FROM users WHERE portal_role IN ('super_admin', 'ops_admin') AND status = 'active'
     UNION SELECT a.user_id FROM assignments a WHERE a.client_id = ? AND ${activeAssignmentSql("a")}
     UNION SELECT cu.user_id FROM client_users cu WHERE cu.client_id = ? AND cu.role = 'owner'`,
    [c.client_id, c.client_id],
  );
  const connectedAt = String(c.connected_at).replace(/\D/g, ""); // DATETIME string (dateStrings), e.g. 20261203101500
  await notifyInApp(
    people.map((p) => p.id),
    {
      event: `journl-reconnect:${connectionId}:${connectedAt}`,
      category: "admin",
      title: `Reconnect JournL for ${name}`,
      body: "Accountanz can no longer read this client's JournL books. The company owner needs to create a new connection code for Accountanz.",
      clientId: c.client_id,
      link: (portal) => (portal === "admin" ? `/admin/clients/${c.client_id}` : portal === "team" ? `/team/clients/${c.client_id}` : "/app/settings"),
    },
  );
}
