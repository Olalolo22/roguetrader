/**
 * The one flow: type a trade -> see the quote -> pay 0.05 USDC on Arc ->
 * verdict is locked on Walrus and Arc before you see it -> verify it.
 */
import { useEffect, useState } from 'react';
import type { Hex } from 'viem';
import type { Scoreboard } from '../services/callRecord.ts';
import { api, ApiError, type LockedResponse, type Quote, type RefundInfo } from './api.ts';
import { Card, ScoreStrip, Shell, short, when } from './ui.tsx';
import { newRequestId, payForCheck } from './wallet.ts';

const EXAMPLES = ['Long SUI 10x', 'Short BTC 5x', 'Long CETUS on social spike, 5x'];

type Phase =
  | { kind: 'idle' }
  | { kind: 'quoting' }
  | { kind: 'quoted'; quote: Quote }
  | { kind: 'paying'; quote: Quote; step: string; requestId: Hex }
  | { kind: 'locking'; quote: Quote; requestId: Hex; payTxUrl: string }
  | { kind: 'locked'; res: LockedResponse; payTxUrl: string }
  | { kind: 'error'; message: string; refund: RefundInfo | null; requestId: Hex | null };

export function CheckPage() {
  const [trade, setTrade] = useState(EXAMPLES[0]);
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const [score, setScore] = useState<Scoreboard | null>(null);
  const [latestId, setLatestId] = useState<string | null>(null);

  useEffect(() => {
    api
      .calls(20)
      .then((r) => {
        setScore(r.scoreboard);
        setLatestId(r.calls.find((c) => c.verdictMatches)?.requestId ?? null);
      })
      .catch(() => setScore(null));
  }, []);

  async function getQuote() {
    setPhase({ kind: 'quoting' });
    try {
      setPhase({ kind: 'quoted', quote: await api.quote(trade) });
    } catch (err) {
      setPhase({ kind: 'error', message: (err as Error).message, refund: null, requestId: null });
    }
  }

  async function payAndCheck(quote: Quote) {
    const requestId = newRequestId();
    let payTxUrl = '';
    try {
      setPhase({ kind: 'paying', quote, step: 'Starting', requestId });
      const paid = await payForCheck(quote.payment.contract, requestId, BigInt(quote.payment.feeWei), (step) =>
        setPhase({ kind: 'paying', quote, step, requestId })
      );
      payTxUrl = paid.txUrl;
      setPhase({ kind: 'locking', quote, requestId, payTxUrl });
      const res = await api.check(requestId, trade);
      setPhase({ kind: 'locked', res, payTxUrl });
    } catch (err) {
      const refund = err instanceof ApiError ? err.refund : null;
      setPhase({ kind: 'error', message: (err as Error).message, refund, requestId: payTxUrl ? requestId : null });
    }
  }

  const busy = phase.kind === 'quoting' || phase.kind === 'paying' || phase.kind === 'locking';

  return (
    <Shell>
      <div className="space-y-6">
        <div className="space-y-2">
          <h1 className="text-3xl font-medium tracking-tight">A risk checker that can't hide its bad calls.</h1>
          <p className="text-fg-2">
            Check a leveraged trade before you place it. RogueTrader caps your leverage using past blow-ups it remembers,
            then locks its verdict on Walrus and Arc <strong className="text-fg">before you see it</strong>. When the
            time window ends, it grades itself against the real price, in public.
          </p>
        </div>

        <Card className="space-y-4">
          <label htmlFor="trade" className="block text-sm font-medium">
            1. Describe your trade
          </label>
          <div className="flex gap-2">
            <input
              id="trade"
              value={trade}
              maxLength={280}
              onChange={(e) => {
                setTrade(e.target.value);
                if (phase.kind === 'quoted' || phase.kind === 'error') setPhase({ kind: 'idle' });
              }}
              disabled={busy}
              placeholder="e.g. Long SUI 10x"
              className="h-11 min-w-0 flex-1 rounded-lg border border-line bg-page px-3 text-sm text-fg placeholder:text-fg-3 focus:border-line-2 focus:outline-none"
            />
            <button
              onClick={getQuote}
              disabled={busy || !trade.trim()}
              className="btn-primary h-11 shrink-0 rounded-lg px-4 text-sm font-medium disabled:opacity-50"
            >
              Get quote
            </button>
          </div>
          <div className="flex flex-wrap gap-2 text-xs">
            {EXAMPLES.map((ex) => (
              <button
                key={ex}
                disabled={busy}
                onClick={() => {
                  setTrade(ex);
                  setPhase({ kind: 'idle' });
                }}
                className="keycap cursor-pointer"
              >
                {ex}
              </button>
            ))}
          </div>
          <p className="text-xs text-fg-3">Side, asset and leverage. Supported: SUI, CETUS, WAL, DEEP, BTC, ETH, SOL.</p>
        </Card>

        {(phase.kind === 'quoted' || phase.kind === 'paying' || phase.kind === 'locking') && (
          <QuoteCard
            quote={phase.quote}
            busy={busy}
            step={phase.kind === 'paying' ? phase.step : phase.kind === 'locking' ? 'Locking the verdict on Walrus, then Arc (about 15 seconds)' : null}
            onPay={() => payAndCheck(phase.quote)}
          />
        )}

        {phase.kind === 'locked' && <VerdictCard res={phase.res} payTxUrl={phase.payTxUrl} />}

        {phase.kind === 'error' && (
          <Card className="space-y-2 border-neg/40">
            <div className="text-sm font-medium text-neg">That didn't work</div>
            <p className="text-sm text-fg-2">{phase.message}</p>
            {phase.refund && (
              <p className="text-sm text-fg-2">
                {phase.refund.note}{' '}
                {phase.refund.txUrl && (
                  <a className="underline" href={phase.refund.txUrl} target="_blank" rel="noreferrer">
                    See the refund on Arc
                  </a>
                )}
              </p>
            )}
          </Card>
        )}

        <Card className="space-y-4">
          <div className="flex items-center justify-between">
            <div className="text-sm font-medium">The public record so far</div>
            <a href="/record" className="text-sm text-fg-2 underline">
              See every call
            </a>
          </div>
          {score ? <ScoreStrip s={score} /> : <p className="text-sm text-fg-3">Loading the record…</p>}
          {latestId && (
            <p className="text-sm text-fg-2">
              No wallet?{' '}
              <a className="underline" href={`/verify/${latestId}`}>
                Open the latest locked call and verify it yourself
              </a>
              .
            </p>
          )}
        </Card>
      </div>
    </Shell>
  );
}

function QuoteCard({
  quote,
  busy,
  step,
  onPay
}: {
  quote: Quote;
  busy: boolean;
  step: string | null;
  onPay: () => void;
}) {
  const p = quote.parsed;
  return (
    <Card className="space-y-4">
      <div className="text-sm font-medium">2. Pay and lock the check</div>
      <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
        <div>
          <dt className="text-xs text-fg-3">Trade</dt>
          <dd>
            {p.side} {p.asset} {p.leverage}x
          </dd>
        </div>
        <div>
          <dt className="text-xs text-fg-3">Price now</dt>
          <dd className="num">${quote.price}</dd>
        </div>
        <div>
          <dt className="text-xs text-fg-3">Graded over</dt>
          <dd>next {quote.windowHours} hours</dd>
        </div>
        <div>
          <dt className="text-xs text-fg-3">Fee</dt>
          <dd>{quote.payment.feeUsdc} USDC on Arc</dd>
        </div>
      </dl>
      <button
        onClick={onPay}
        disabled={busy}
        className="btn-primary h-11 w-full rounded-lg px-4 text-sm font-medium disabled:opacity-60"
      >
        {busy ? step ?? 'Working…' : `Pay ${quote.payment.feeUsdc} USDC and check`}
      </button>
      <p className="text-xs text-fg-3">
        If anything fails before the verdict is locked, the fee is refunded automatically. If the server never answers, you
        can take it back yourself after 15 minutes.
      </p>
    </Card>
  );
}

function VerdictCard({ res, payTxUrl }: { res: LockedResponse; payTxUrl: string }) {
  const v = res.verdict;
  const capped = v.cappedLeverage < v.proposedLeverage;
  return (
    <Card className="space-y-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-xs text-fg-3">Verdict, locked before you saw it</div>
          <div className="text-2xl font-medium">
            {capped ? (
              <>
                Cut to <span className="num">{v.cappedLeverage}x</span>{' '}
                <span className="text-base text-fg-3">from {v.proposedLeverage}x</span>
              </>
            ) : (
              <>
                <span className="num">{v.proposedLeverage}x</span> is within limits
              </>
            )}
          </div>
        </div>
        <a href={`/verify/${res.requestId}`} className="btn-primary shrink-0 rounded-lg px-3 py-2 text-sm font-medium">
          Verify this call
        </a>
      </div>

      <p className="text-sm text-fg-2">{res.explanation}</p>

      <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
        <div>
          <dt className="text-xs text-fg-3">Chance it survives</dt>
          <dd className="num">{v.confidenceWithMemory}%</dd>
          <dd className="text-xs text-fg-3">{v.confidenceWithout}% without memory</dd>
        </div>
        <div>
          <dt className="text-xs text-fg-3">Danger line</dt>
          <dd className="num">${v.dangerLine}</dd>
          <dd className="text-xs text-fg-3">80% of margin gone at {v.cappedLeverage}x</dd>
        </div>
        <div>
          <dt className="text-xs text-fg-3">Price at check</dt>
          <dd className="num">${v.priceAtCall}</dd>
        </div>
        <div>
          <dt className="text-xs text-fg-3">Graded at</dt>
          <dd>{when(v.windowEndsAt)}</dd>
        </div>
      </dl>

      <div className="rounded-lg bg-raised p-3 text-xs text-fg-2">
        <strong className="text-fg">How to read this:</strong> if the price touches the danger line before the window ends,
        this call counts as a blow-up. Either way, the grade is added to the same record and scored, so a confident wrong
        call hurts the track record.
      </div>

      <ul className="space-y-1 text-xs text-fg-3">
        <li>
          Paid on Arc:{' '}
          <a className="underline" href={payTxUrl} target="_blank" rel="noreferrer">
            payment
          </a>{' '}
          · Locked on Arc:{' '}
          <a className="underline" href={res.proof.arcAnchorTxUrl} target="_blank" rel="noreferrer">
            {short(res.proof.arcAnchorTx)}
          </a>{' '}
          · Stored on Walrus:{' '}
          <a className="underline" href={res.proof.suiTxUrl} target="_blank" rel="noreferrer">
            record #{res.proof.morseEntryId}
          </a>
        </li>
        <li>
          Memory: {res.inputs.recall.source === 'live_relayer' ? 'live Walrus Memory' : 'local index'}
          {res.inputs.recall.note ? ` (${res.inputs.recall.note})` : ''}
          {res.inputs.navi && (
            <>
              {' '}
              · NAVI borrow:{' '}
              {res.inputs.navi.borrowUtilizationPct === null
                ? `unavailable (${res.inputs.navi.source})`
                : `${res.inputs.navi.borrowUtilizationPct.toFixed(1)}% (${res.inputs.navi.source})`}
            </>
          )}{' '}
          · Rules {res.inputs.policyVersion}
        </li>
      </ul>
    </Card>
  );
}
