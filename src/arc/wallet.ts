/**
 * Browser wallet for paying a check on Arc: any injected EVM wallet
 * (MetaMask, Rabby, Coinbase…). Adds/switches to Arc Testnet if needed.
 */
import { createWalletClient, custom, type Hex } from 'viem';
import { arcPublicClient, arcTestnet, arcTxUrl, CALL_LEDGER_ABI } from '../services/arcLedger.ts';

interface Eip1193 {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

function injected(): Eip1193 {
  const eth = (window as unknown as { ethereum?: Eip1193 }).ethereum;
  if (!eth) throw new Error('No browser wallet found. Install MetaMask or Rabby, or use the terminal script.');
  return eth;
}

const CHAIN_HEX = `0x${arcTestnet.id.toString(16)}`;

async function ensureArc(eth: Eip1193): Promise<void> {
  const current = (await eth.request({ method: 'eth_chainId' })) as string;
  if (current?.toLowerCase() === CHAIN_HEX) return;
  try {
    await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: CHAIN_HEX }] });
  } catch (err) {
    if ((err as { code?: number }).code !== 4902) throw err;
    await eth.request({
      method: 'wallet_addEthereumChain',
      params: [
        {
          chainId: CHAIN_HEX,
          chainName: arcTestnet.name,
          nativeCurrency: arcTestnet.nativeCurrency,
          rpcUrls: arcTestnet.rpcUrls.default.http,
          blockExplorerUrls: [arcTestnet.blockExplorers.default.url]
        }
      ]
    });
  }
}

export function newRequestId(): Hex {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}` as Hex;
}

/** Pay CallLedger.pay(requestId) with the exact fee. Resolves once the payment is confirmed. */
export async function payForCheck(
  ledger: Hex,
  requestId: Hex,
  feeWei: bigint,
  onStep: (step: string) => void
): Promise<{ txHash: Hex; txUrl: string; payer: Hex }> {
  const eth = injected();
  onStep('Connecting wallet');
  const [payer] = (await eth.request({ method: 'eth_requestAccounts' })) as Hex[];
  if (!payer) throw new Error('No account selected in the wallet.');
  onStep('Switching to Arc Testnet');
  await ensureArc(eth);

  const wallet = createWalletClient({ account: payer, chain: arcTestnet, transport: custom(eth) });
  onStep('Confirm the payment in your wallet');
  const txHash = await wallet.writeContract({
    address: ledger,
    abi: CALL_LEDGER_ABI,
    functionName: 'pay',
    args: [requestId],
    value: feeWei
  });
  onStep('Waiting for Arc to confirm the payment');
  const receipt = await arcPublicClient().waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== 'success') throw new Error(`Payment reverted: ${arcTxUrl(txHash)}`);
  return { txHash, txUrl: arcTxUrl(txHash), payer };
}
