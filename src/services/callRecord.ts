/**
 * Call records for the Arc + Walrus version of RogueTrader.
 *
 * A "call" is one paid risk check. It is stored on Walrus through Morse as one
 * entry with two public versions:
 *   v1  the verdict, written BEFORE the user sees it
 *   v2  the grade, written after the window closes
 *
 * Everything in this file is pure (no network), so the same code runs on the
 * server, in the grader job and in the browser's "Verify this call" page.
 * The rules here are fixed and printed on the page. No model decides them.
 */

export type Side = 'Long' | 'Short';
export type Outcome = 'survived' | 'blew_up' | 'ungraded';

/** Share of margin lost at which a position counts as blown up. */
export const DANGER_MARGIN_SHARE = 0.8;
/** Default time window a verdict is judged over. */
export const DEFAULT_WINDOW_MS = 6 * 60 * 60 * 1000;
/** Expected gap between price samples: one 5-minute candle each (see priceFeed.ts). */
export const SAMPLE_INTERVAL_MS = 5 * 60 * 1000;
/** Below this share of expected samples, the call is "ungraded", never guessed. */
export const MIN_SAMPLE_COVERAGE = 0.5;

export interface Verdict {
  kind: 'roguetrader.verdict';
  schema: 1;
  callId: string;
  createdAt: string; // ISO
  asset: string;
  side: Side;
  proposedLeverage: number;
  cappedLeverage: number;
  /** Chance (0-100) the position survives the window, after memory recall. */
  confidenceWithMemory: number;
  /** Same, without memory: the baseline the memory is graded against. */
  confidenceWithout: number;
  priceAtCall: number;
  priceSource: string;
  dangerLine: number;
  windowEndsAt: string; // ISO
  matchedMemoryIds: string[];
  policyVersion: string;
  arcRequestId: string | null; // 0x-prefixed bytes32
}

export interface Grade {
  kind: 'roguetrader.grade';
  schema: 1;
  callId: string;
  outcome: Outcome;
  /** Why the outcome is what it is, in one sentence. */
  reason: string;
  samplesCount: number;
  expectedSamples: number;
  worstPrice: number | null;
  priceSource: string;
  brierWithMemory: number | null;
  brierWithout: number | null;
  gradedAt: string; // ISO
}

export interface PriceSample {
  at: number; // ms since epoch
  price: number;
}

// ------------------------------------------------------------------ rules

/**
 * The price at which the position, at the capped leverage, has lost
 * DANGER_MARGIN_SHARE of its margin.
 *   Long:  entry * (1 - share / leverage)
 *   Short: entry * (1 + share / leverage)
 */
export function dangerLinePrice(side: Side, entryPrice: number, leverage: number): number {
  if (!(entryPrice > 0)) throw new RangeError(`entryPrice must be > 0, got ${entryPrice}`);
  if (!(leverage >= 1)) throw new RangeError(`leverage must be >= 1, got ${leverage}`);
  const move = DANGER_MARGIN_SHARE / leverage;
  const raw = side === 'Long' ? entryPrice * (1 - move) : entryPrice * (1 + move);
  return roundPrice(raw);
}

export function crossesDangerLine(side: Side, price: number, dangerLine: number): boolean {
  return side === 'Long' ? price <= dangerLine : price >= dangerLine;
}

/** (p - o)^2 with p in [0, 1]. Lower is better; 0 is a perfect call. */
export function brier(confidencePct: number, survived: boolean): number {
  const p = Math.max(0, Math.min(1, confidencePct / 100));
  const o = survived ? 1 : 0;
  return Number(((p - o) ** 2).toFixed(4));
}

function roundPrice(n: number): number {
  return Number(n.toPrecision(8));
}

// ------------------------------------------------------------------ build

export interface BuildVerdictInput {
  callId: string;
  now: number; // ms
  asset: string;
  side: Side;
  proposedLeverage: number;
  cappedLeverage: number;
  confidenceWithMemory: number;
  confidenceWithout: number;
  priceAtCall: number;
  priceSource: string;
  matchedMemoryIds: string[];
  policyVersion: string;
  arcRequestId: string | null;
  windowMs?: number;
}

export function buildVerdict(input: BuildVerdictInput): Verdict {
  const windowMs = input.windowMs ?? DEFAULT_WINDOW_MS;
  if (!(windowMs > 0)) throw new RangeError('windowMs must be > 0');
  if (input.cappedLeverage > input.proposedLeverage) {
    throw new RangeError('cappedLeverage cannot exceed proposedLeverage');
  }
  return {
    kind: 'roguetrader.verdict',
    schema: 1,
    callId: input.callId,
    createdAt: new Date(input.now).toISOString(),
    asset: input.asset,
    side: input.side,
    proposedLeverage: input.proposedLeverage,
    cappedLeverage: input.cappedLeverage,
    confidenceWithMemory: input.confidenceWithMemory,
    confidenceWithout: input.confidenceWithout,
    priceAtCall: input.priceAtCall,
    priceSource: input.priceSource,
    dangerLine: dangerLinePrice(input.side, input.priceAtCall, input.cappedLeverage),
    windowEndsAt: new Date(input.now + windowMs).toISOString(),
    matchedMemoryIds: [...input.matchedMemoryIds],
    policyVersion: input.policyVersion,
    arcRequestId: input.arcRequestId
  };
}

// ------------------------------------------------------------------ grade

/**
 * Grade a verdict against price samples. Throws if the window is still open,
 * so a call can never be graded early.
 */
export function gradeCall(
  verdict: Verdict,
  samples: PriceSample[],
  now: number,
  priceSource: string
): Grade {
  const start = Date.parse(verdict.createdAt);
  const end = Date.parse(verdict.windowEndsAt);
  if (Number.isNaN(start) || Number.isNaN(end)) throw new RangeError('verdict has invalid dates');
  if (now < end) throw new RangeError(`window still open until ${verdict.windowEndsAt}`);

  const inWindow = samples
    .filter((s) => s.at >= start && s.at <= end && Number.isFinite(s.price) && s.price > 0)
    .sort((a, b) => a.at - b.at);
  const expectedSamples = Math.max(1, Math.floor((end - start) / SAMPLE_INTERVAL_MS));
  const base = {
    kind: 'roguetrader.grade' as const,
    schema: 1 as const,
    callId: verdict.callId,
    samplesCount: inWindow.length,
    expectedSamples,
    priceSource,
    gradedAt: new Date(now).toISOString()
  };

  if (inWindow.length < expectedSamples * MIN_SAMPLE_COVERAGE) {
    return {
      ...base,
      outcome: 'ungraded',
      reason: `Only ${inWindow.length} of ${expectedSamples} expected price samples, so this call is not graded.`,
      worstPrice: worstOf(verdict.side, inWindow),
      brierWithMemory: null,
      brierWithout: null
    };
  }

  const breach = inWindow.find((s) => crossesDangerLine(verdict.side, s.price, verdict.dangerLine));
  const survived = breach === undefined;
  return {
    ...base,
    outcome: survived ? 'survived' : 'blew_up',
    reason: survived
      ? `Price never reached the danger line of ${verdict.dangerLine} in the window.`
      : `Price hit ${breach.price} at ${new Date(breach.at).toISOString()}, past the danger line of ${verdict.dangerLine}.`,
    worstPrice: worstOf(verdict.side, inWindow),
    brierWithMemory: brier(verdict.confidenceWithMemory, survived),
    brierWithout: brier(verdict.confidenceWithout, survived)
  };
}

function worstOf(side: Side, samples: PriceSample[]): number | null {
  if (samples.length === 0) return null;
  const prices = samples.map((s) => s.price);
  return side === 'Long' ? Math.min(...prices) : Math.max(...prices);
}

// ------------------------------------------------------------------ scoreboard

export interface Scoreboard {
  calls: number;
  graded: number;
  survived: number;
  blewUp: number;
  ungraded: number;
  avgBrierWithMemory: number | null;
  avgBrierWithout: number | null;
  /** Positive means memory made the calls better calibrated. */
  improvementPct: number | null;
}

export function scoreboard(grades: Grade[], totalCalls: number): Scoreboard {
  const graded = grades.filter((g) => g.outcome !== 'ungraded');
  const withMem = graded.map((g) => g.brierWithMemory).filter((n): n is number => n !== null);
  const without = graded.map((g) => g.brierWithout).filter((n): n is number => n !== null);
  const avg = (xs: number[]) =>
    xs.length === 0 ? null : Number((xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(4));
  const a = avg(withMem);
  const b = avg(without);
  return {
    calls: totalCalls,
    graded: graded.length,
    survived: graded.filter((g) => g.outcome === 'survived').length,
    blewUp: graded.filter((g) => g.outcome === 'blew_up').length,
    ungraded: grades.length - graded.length,
    avgBrierWithMemory: a,
    avgBrierWithout: b,
    improvementPct: a !== null && b !== null && b > 0 ? Math.round(((b - a) / b) * 100) : null
  };
}

// ------------------------------------------------------------------ bytes + fingerprints

/** JSON with keys sorted at every level, so the same record always gives the same bytes. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = sortKeys(v);
    }
    return out;
  }
  return value;
}

export function recordBytes(record: Verdict | Grade): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(canonicalJson(record));
}

/** sha256 as 0x-prefixed hex (bytes32 for the Arc contract). Works in Node and browsers. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  // Copy into a plain ArrayBuffer-backed view; WebCrypto's types reject SharedArrayBuffer views.
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  return '0x' + Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Contract enum values for CallLedger.Outcome. */
export function outcomeToContract(outcome: Outcome): 1 | 2 | 3 {
  return outcome === 'survived' ? 1 : outcome === 'blew_up' ? 2 : 3;
}
