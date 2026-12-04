// Buyer side: fetch a TapeBill-priced URL. Before signing it re-reads the price from the chain itself and refuses when the
// gateway's quote differs, or when one call costs more than maxPerCall. The key never leaves this process.
import { createPublicClient, http as transport } from 'viem';
import { SETTLER_ABI, VOUCHER_TYPES, encodeVoucher } from './lib.mjs';

export async function paidFetch(url, { account, rpc, maxPerCall }) {
  const first = await fetch(url, { headers: { 'x-tapebill-buyer': account.address } });
  if (first.status !== 402) return first;
  const t = await first.json();
  if (t.scheme !== 'tapebill-v1') throw new Error('unknown payment scheme');
  const client = createPublicClient({ transport: transport(rpc) });
  if ((await client.getChainId()) !== t.chainId) throw new Error('gateway names another chain');
  const next = BigInt(t.nextUsage);
  const q = (u) => client.readContract({ address: t.settler, abi: SETTLER_ABI, functionName: 'quote', args: [BigInt(t.termsId), u] });
  const [cum, prev] = await Promise.all([q(next), q(next - 1n)]);
  if (cum.toString() !== String(t.cumulativeQuote)) throw new Error(`gateway quote ${t.cumulativeQuote} != on-chain ${cum}: refused`);
  if (cum - prev > BigInt(maxPerCall)) throw new Error(`this call costs ${cum - prev} > maxPerCall ${maxPerCall}: refused`);
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3 * 86400);
  const message = { termsId: BigInt(t.termsId), buyer: account.address, period: t.period, usage: next, deadline };
  const signature = await account.signTypedData({ domain: { ...t.domain, chainId: t.chainId }, types: VOUCHER_TYPES, primaryType: 'Voucher', message });
  return fetch(url, { headers: { 'x-tapebill-voucher': encodeVoucher({ buyer: account.address, period: t.period, usage: next.toString(), deadline: deadline.toString(), signature }) } });
}
