export const PAYOUT_STATUSES = ["draft", "requested", "approved", "paid", "rejected", "withdrawn"] as const;
export type PayoutStatus = (typeof PAYOUT_STATUSES)[number];

export interface PayoutRow {
  id: number;
  user_id: number;
  full_name: string;
  email: string;
  period: string | null;
  minutes: number;
  hourly_rate: number;
  amount: number;
  status: PayoutStatus;
  paid_date: string | null;
  reference: string | null;
  bank_account_last4: string | null;
  verification_status: "pending" | "verified" | "rejected" | null;
  requested_at: string | null;
  covers_to: string | null;
  rejected_reason: string | null;
}

export interface Eligibility {
  can_request: boolean;
  reason: string | null;
}

export interface MyEarnings {
  unpaid_minutes: number;
  hourly_rate: number | null;
  unpaid_amount: number;
  minimum: number;
  paid_total: number;
  eligibility: Eligibility;
  history: PayoutRow[];
}

export interface AccountantBalance {
  user_id: number;
  full_name: string;
  unpaid_minutes: number;
  hourly_rate: number | null;
  unpaid_amount: number;
  eligibility: Eligibility;
}

export interface AdminPayouts {
  requests: PayoutRow[];
  history: PayoutRow[];
  balances: AccountantBalance[];
  summary: { requested: number; approved: number; paid_this_month: number };
  minimum: number;
}
