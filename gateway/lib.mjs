// Shared TapeBill pieces for the gateway (provider side), the buyer client and the Worker. Pure viem, no keys here, no Node-only APIs.
import { parseAbi } from 'viem';

export const SETTLER_ABI = parseAbi([
  'function quote(uint256 termsId, uint256 usage) view returns (uint256)',
  'function maxPerPeriod(uint256 termsId) view returns (uint256)',
  'function accounts(uint256 termsId, address buyer) view returns (uint256 deposit, uint256 pendingWithdrawal, uint64 unlockAt)',
  'function periods(uint256 termsId, address buyer, uint32 period) view returns (uint256 usage, uint256 paid)',
  'function terms(uint256 termsId) view returns (address provider, address circuits, uint256 circuitId, uint64 evalGas, uint64 unit, uint8 amountBits)',
  'function voucherDigest(uint256 termsId, address buyer, uint32 period, uint256 usage, uint256 amount, uint256 deadline) view returns (bytes32)',
  'function settle(uint256 termsId, address buyer, uint32 period, uint256 usage, uint256 amount, uint256 deadline, uint8 v, bytes32 r, bytes32 s)',
  'function deposit(uint256 termsId, uint256 amount)',
  // V3 additions (pinned prices, gasless buyer keys)
  'function depositFor(uint256 termsId, address buyer, uint256 amount)',
  'function price(uint256 termsId, uint256 usage) returns (uint256)',
  'function evalPrice(uint256 termsId, uint256 usage) view returns (uint256)',
  'function pinnedPlusOne(uint256 termsId, uint256 usage) view returns (uint256)',
]);

export const SCHEME = 'tapebill-v2';

/** EIP-712 voucher: the buyer signs the CUMULATIVE usage of the period AND the cumulative amount it agrees to pay for it. */
export const VOUCHER_TYPES = {
  Voucher: [
    { name: 'termsId', type: 'uint256' }, { name: 'buyer', type: 'address' }, { name: 'period', type: 'uint32' },
    { name: 'usage', type: 'uint256' }, { name: 'amount', type: 'uint256' }, { name: 'deadline', type: 'uint256' },
  ],
};
export const domain = (chainId, settler) => ({ name: 'TapeBill', version: '2', chainId, verifyingContract: settler });

/** Billing period = UTC day number. Usage restarts each day; the circuit prices one day's cumulative usage. */
export const periodOf = (ms = Date.now()) => Math.floor(ms / 86_400_000);
export const MAX_USAGE = 65_535; // 16-bit usage input of the price circuit
export const MIN_DEADLINE_S = 2 * 86_400; // a voucher must stay settleable for 2 days

const b64u = {
  enc: (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  dec: (s) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))),
};
export const encodeVoucher = (v) => b64u.enc(JSON.stringify(v));
export function decodeVoucher(h) {
  if (typeof h !== 'string' || h.length > 1024) throw new Error('voucher header too long');
  if (!/^[A-Za-z0-9_-]+$/.test(h)) throw new Error('voucher header is not base64url');
  const v = JSON.parse(b64u.dec(h));
  for (const k of ['buyer', 'period', 'usage', 'amount', 'deadline', 'signature']) if (v[k] === undefined) throw new Error(`voucher missing ${k}`);
  for (const k of ['period', 'usage', 'amount', 'deadline']) if (!/^[0-9]{1,30}$/.test(String(v[k]))) throw new Error(`voucher ${k} must be a decimal integer`);
  if (!/^0x[0-9a-fA-F]{130}$/.test(String(v.signature))) throw new Error('voucher signature must be 65 bytes hex');
  return v;
}

/** JSON with bigints as decimal strings. */
export const toJSON = (o) => JSON.stringify(o, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 1);
