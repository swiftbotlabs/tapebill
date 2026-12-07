// Buyer side: fetch a TapeBill-priced URL like fetch(). On a 402 it re-reads the price from the chain ITSELF and refuses when the
// gateway's quote differs, the chain is not the expected one, or one call costs more than maxPerCall; then it signs the EIP-712
// voucher for exactly the on-chain cumulative amount and retries once. The key never leaves this process.
import { getAddress } from 'viem';
import { chainClient } from './core.mjs';
import { SETTLER_ABI, VOUCHER_TYPES, SCHEME, MIN_DEADLINE_S, encodeVoucher } from './lib.mjs';

/**
 * @param {string} url
 * @param {{ account: import('viem').LocalAccount, rpc: string, maxPerCall: bigint|number|string, chainId?: number, settler?: string, init?: RequestInit }} o
 */
export async function paidFetch(url, { account, rpc, maxPerCall, chainId, settler, init = {} }) {
  const headers = new Headers(init.headers || {});
  headers.set('x-tapebill-buyer', account.address);
  const first = await fetch(url, { ...init, headers });
  if (first.status !== 402) return first;
  const body = await first.json();
  const t = (body.accepts || []).find((a) => a.scheme === SCHEME);
  if (!t) throw new Error(`no ${SCHEME} offer in the 402: refused`);
  if (chainId !== undefined && t.chainId !== chainId) throw new Error(`gateway names chain ${t.chainId}, expected ${chainId}: refused`);
  if (settler !== undefined && getAddress(t.settler) !== getAddress(settler)) throw new Error('gateway names another settler: refused');
  const client = chainClient(rpc);
  if ((await client.getChainId()) !== t.chainId) throw new Error('gateway names another chain than the RPC: refused');
  const next = BigInt(t.nextUsage);
  const q = (u) => client.readContract({ address: t.settler, abi: SETTLER_ABI, functionName: 'quote', args: [BigInt(t.termsId), u] });
  const [cum, prev] = await Promise.all([q(next), q(next - 1n)]);
  if (cum.toString() !== String(t.cumulativeQuote)) throw new Error(`gateway quote ${t.cumulativeQuote} != on-chain ${cum}: refused`);
  if (cum - prev > BigInt(maxPerCall)) throw new Error(`this call costs ${cum - prev} > maxPerCall ${maxPerCall}: refused`);
  const deadline = BigInt(Math.floor(Date.now() / 1000) + MIN_DEADLINE_S + 86_400);
  const message = { termsId: BigInt(t.termsId), buyer: account.address, period: t.period, usage: next, amount: cum, deadline };
  const signature = await account.signTypedData({ domain: { ...t.domain, chainId: t.chainId }, types: VOUCHER_TYPES, primaryType: 'Voucher', message });
  headers.delete('x-tapebill-buyer');
  headers.set('x-tapebill-voucher', encodeVoucher({ termsId: t.termsId.toString(), buyer: account.address, period: t.period,
    usage: next.toString(), amount: cum.toString(), deadline: deadline.toString(), signature }));
  return fetch(url, { ...init, headers });
}

export { encodeVoucher, decodeVoucher, VOUCHER_TYPES, SETTLER_ABI, SCHEME, domain, periodOf } from './lib.mjs';
