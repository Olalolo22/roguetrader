/** Typed calls to RogueTrader's Arc endpoints. Errors carry the server's own message. */
import type { Grade, Scoreboard, Verdict } from '../services/callRecord.ts';

export interface Quote {
  parsed: { side: 'Long' | 'Short'; asset: string; leverage: number; price: number | null };
  price: number;
  priceSource: string;
  windowHours: number;
  payment: { chainId: number; contract: `0x${string}`; feeWei: string; feeUsdc: number };
}

export interface LockedResponse {
  status: 'LOCKED';
  requestId: `0x${string}`;
  verifyUrl: string;
  verdict: Verdict;
  explanation: string;
  rationale: string;
  matchQuality: string;
  inputs: {
    recall: { source: string; note: string | null };
    navi: { borrowUtilizationPct: number | null; source: string } | null;
    policyVersion: string;
  };
  proof: {
    morseEntryId: number;
    verdictSha256: string;
    suiTxUrl: string;
    arcAnchorTx: string;
    arcAnchorTxUrl: string;
  };
}

export interface RefundInfo {
  refunded: boolean;
  txHash: string | null;
  txUrl: string | null;
  note: string;
}

export interface IndexedCallJson {
  entryId: number;
  requestId: `0x${string}` | null;
  verdict: Verdict;
  grade: Grade | null;
  arc: { status: string; anchoredAt: number; windowEndsAt: number; gradedAt: number } | null;
  verdictMatches: boolean | null;
  gradeMatches: boolean | null;
  dueForGrading: boolean;
  problem: string | null;
}

export class ApiError extends Error {
  readonly status: number;
  readonly refund: RefundInfo | null;
  constructor(status: number, message: string, refund: RefundInfo | null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.refund = refund;
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch (err) {
    throw new ApiError(0, `Couldn't reach RogueTrader: ${err instanceof Error ? err.message : String(err)}`, null);
  }
  const body = (await res.json().catch(() => ({}))) as { error?: string; refund?: RefundInfo };
  if (!res.ok) throw new ApiError(res.status, body.error ?? `HTTP ${res.status}`, body.refund ?? null);
  return body as T;
}

export const api = {
  quote: (trade: string) => call<Quote>(`/api/arc/quote?trade=${encodeURIComponent(trade)}`),
  check: (requestId: string, trade: string) =>
    call<LockedResponse>('/api/arc/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId, trade })
    }),
  grade: (requestId: string) =>
    call<{ status: string; grade: Grade }>('/api/arc/grade', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId })
    }),
  calls: (limit = 50) => call<{ calls: IndexedCallJson[]; scoreboard: Scoreboard }>(`/api/arc/calls?limit=${limit}`)
};
