export const PAYOUT_STATUSES = ["draft", "requested", "approved", "paid", "rejected", "withdrawn"] as const;
export type PayoutStatus = (typeof PAYOUT_STATUSES)[number];

export interface PayoutRow {
  id: number;
  user_id: number;
  full_name: string;
  email: string;
  period: string;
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

export interface PayoutSummary {
  payable: number;
  paid: number;
  logged_minutes: number;
}

export interface RunResult {
  period: string;
  created: number;
  refreshed: number;
  payable: number;
  /** Accountants with logged time who were left out because they aren't verified. */
  skipped_unverified: string[];
  /** Accountants with logged time who were left out because they have no hourly rate. */
  skipped_no_rate: string[];
  /** Accountants whose draft was removed: no time left, or no longer verified or rated. */
  removed: string[];
}
