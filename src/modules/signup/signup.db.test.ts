import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthUser } from "../../types/auth.types.js";

const { pool, execute, queryOne, withTransaction } = await import("../../database/connection.js");
const { startSignup } = await import("../auth/auth.service.js");
const { findContext } = await import("../client-portal/client-portal.service.js");
const s = await import("./signup.service.js");
const { completePaidSignup } = await import("./signup.payment.js");

/**
 * The self-serve signup against a real database: account, answers, package, itemised quote, invoice, and payment
 * confirming the package without an assessment. Creates and deletes its own data. Run with RUN_DB_TESTS=1.
 */
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("self-serve signup (real DB)", () => {
  const email = `zz-signup-${Date.now()}@example.invalid`;
  let user: AuthUser;
  let clientId = 0;
  let packageId = 0;

  beforeAll(async () => {
    packageId = (
      await execute(`INSERT INTO packages (name, description, monthly_fee, billing_cycle, team_roles, is_active) VALUES (?, 'test', 1.5, 'quarterly', '["bookkeeper"]', 1)`, [
        `zz-signup-pkg-${Date.now()}`,
      ])
    ).insertId;
  });

  afterAll(async () => {
    if (clientId) {
      await execute(`UPDATE onboarding_cases SET signup_invoice_id = NULL WHERE client_id = ?`, [clientId]);
      await execute(`DELETE FROM gateway_transactions WHERE client_id = ?`, [clientId]);
      await execute(`DELETE p FROM service_payments p JOIN service_invoices i ON i.id = p.invoice_id JOIN engagements e ON e.id = i.engagement_id WHERE e.client_id = ?`, [clientId]);
      await execute(`DELETE i FROM service_invoices i JOIN engagements e ON e.id = i.engagement_id WHERE e.client_id = ?`, [clientId]);
      await execute(`DELETE FROM engagements WHERE client_id = ?`, [clientId]);
      await execute(`DELETE FROM onboarding_cases WHERE client_id = ?`, [clientId]);
      await execute(`DELETE FROM audit_logs WHERE client_id = ? OR (entity_type = 'User' AND entity_id = ?)`, [clientId, String(user?.id ?? 0)]);
      await execute(`DELETE FROM client_users WHERE client_id = ?`, [clientId]);
      await execute(`DELETE FROM in_app_notifications WHERE client_id = ?`, [clientId]).catch(() => undefined);
      await execute(`DELETE FROM clients WHERE id = ?`, [clientId]).catch(() => undefined);
    }
    if (user) await execute(`DELETE FROM users WHERE id = ?`, [user.id]).catch(() => undefined);
    await execute(`DELETE FROM packages WHERE id = ?`, [packageId]);
    await pool.end();
  });

  it("creates the account, saves answers, quotes the package and confirms it on payment", async () => {
    const { user: u } = await startSignup({ fullName: "Zz Signup", email, phone: "9876543210", password: "secret123" });
    user = { id: u.id, email, fullName: "Zz Signup", role: "client_owner" };
    const ctx = (await findContext(user))!;
    clientId = ctx.clientId;
    expect(ctx.role).toBe("owner");
    expect(await s.signupPending(clientId)).toBe(true);

    let state = await s.getSignup(ctx);
    expect(state.step).toBe(2);
    expect(state.company.legal_name).toBeNull(); // placeholder name is not shown

    await s.saveAnswers(user, ctx, { step: 2, business_type: "private_limited" });
    await s.saveAnswers(user, ctx, { step: 3, legal_name: "Zz Signup Traders Private Limited", description: "We trade in kitchen goods online.", state: "Kerala" });
    await s.saveAnswers(user, ctx, { step: 4, invoices_per_month: "under_50", employees: "none", gst_registered: true, channels: ["marketplaces"] });
    state = await s.saveAnswers(user, ctx, { step: 5, accounting_software: "none", backlog_months: 3 });
    expect(state.step).toBe(5);
    expect(state.company.legal_name).toBe("Zz Signup Traders Private Limited");
    expect(state.profile.backlog_months).toBe(3);
    expect(state.recommended_package_id).not.toBeNull();

    state = await s.choosePackage(user, ctx, packageId);
    expect(state.quote).toMatchObject({ package_id: packageId, months: 3, amount: 4.5 });
    expect(state.quote!.total).toBeCloseTo(4.5 + state.quote!.gst_amount, 2);

    // Easebuzz isn't configured in tests, so pay() stops after raising the invoice.
    await s.pay(user, ctx).catch(() => undefined);
    state = await s.getSignup(ctx);
    expect(state.invoice).toMatchObject({ status: "issued", total: state.quote!.total });

    // Paying it in full confirms the package: case accepted, engagement accepted, wizard done.
    const invoiceId = state.invoice!.id;
    await execute(`INSERT INTO service_payments (invoice_id, amount, paid_date, method, reference) VALUES (?, ?, CURDATE(), 'easebuzz', 'zz-test')`, [invoiceId, state.invoice!.total]);
    await execute(`UPDATE service_invoices SET status = 'paid' WHERE id = ?`, [invoiceId]);
    const caseId = await withTransaction((conn) => completePaidSignup(invoiceId, user.id, conn));
    expect(caseId).not.toBeNull();

    const oc = await queryOne<{ stage: string; accepted_via: string }>(`SELECT stage, accepted_via FROM onboarding_cases WHERE id = ?`, [caseId]);
    expect(oc).toEqual({ stage: "accepted", accepted_via: "client" });
    const eng = await queryOne<{ status: string }>(`SELECT status FROM engagements WHERE client_id = ? ORDER BY id DESC LIMIT 1`, [clientId]);
    expect(eng!.status).toBe("accepted");
    expect(await s.signupPending(clientId)).toBe(false);
    // Running it again (webhook after the browser return) changes nothing.
    expect(await withTransaction((conn) => completePaidSignup(invoiceId, user.id, conn))).toBeNull();
  }, 60_000);
});
