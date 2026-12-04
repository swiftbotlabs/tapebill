// Shared TapeBill pieces for the gateway (provider side) and the buyer client. Pure viem, no keys here.
import { parseAbi } from 'viem';

export const SETTLER_ABI = parseAbi([
  'function quote(uint256 termsId, uint256 usage) view returns (uint256)',
  'function accounts(uint256 termsId, address buyer) view returns (uint256 deposit, uint256 pendingWithdrawal, uint64 unlockAt)',
  'function periods(uint256 termsId, address buyer, uint32 period) view returns (uint256 usage, uint256 paid)',
  'function terms(uint256 termsId) view returns (address provider, address circuits, uint256 circuitId, uint64 evalGas)',
  'function settle(uint256 termsId, address buyer, uint32 period, uint256 usage, uint256 deadline, uint8 v, bytes32 r, bytes32 s)',
]);

export const VOUCHER_TYPES = {
  Voucher: [
    { name: 'termsId', type: 'uint256' }, { name: 'buyer', type: 'address' }, { name: 'period', type: 'uint32' },
    { name: 'usage', type: 'uint256' }, { name: 'deadline', type: 'uint256' },
  ],
};
export const domain = (chainId, settler) => ({ name: 'TapeBill', version: '1', chainId, verifyingContract: settler });

/** Billing period = UTC day number. Usage restarts each day; the circuit prices one day's cumulative usage. */
export const periodOf = (ms = Date.now()) => Math.floor(ms / 86_400_000);
export const MAX_USAGE = 65_535; // 16-bit usage input of the price circuit

export const encodeVoucher = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
export function decodeVoucher(h) {
  if (typeof h !== 'string' || h.length > 1024) throw new Error('voucher header too long');
  const v = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
  for (const k of ['buyer', 'period', 'usage', 'deadline', 'signature']) if (v[k] === undefined) throw new Error(`voucher missing ${k}`);
  return v;
}
