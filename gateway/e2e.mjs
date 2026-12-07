// End to end on a LOCAL anvil only (V2): 103 calls through the gateway with the buyer client (100 free, 3 paid), a replayed voucher
// refused, then the provider settles the gateway's latest voucher in one tx and the chain shows usage 103 / paid 6000. Exit 1 on any mismatch.
import { createPublicClient, http, getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { paidFetch } from './buyer.mjs';
import { SETTLER_ABI, periodOf } from './lib.mjs';
import { settleLatest } from './settle.mjs';
const RPC = process.env.RPC, GW = process.env.GW, SETTLER = getAddress(process.env.SETTLER);
const account = privateKeyToAccount(process.env.BUYER_KEY);
const pub = createPublicClient({ transport: http(RPC) });
const fail = (m) => { console.log('FAIL', m); process.exit(1); };
const N = 103;
for (let i = 1; i <= N; i++) {
  const r = await paidFetch(GW + '/api/gas', { account, rpc: RPC, maxPerCall: 5000n, chainId: 31337, settler: SETTLER });
  const j = await r.json();
  if (r.status !== 200 || String(j.billing.usage) !== String(i)) fail(`call ${i}: ${r.status} ${JSON.stringify(j)}`);
  if (i <= 1 || i >= 100) console.log(`call ${i}: 200, cumulative amount ${j.billing.cumulativeAmount}`);
}
const lv = await (await fetch(`${GW}/api/voucher?buyer=${account.address}`)).json();
const rr = await fetch(GW + '/api/gas', { headers: { 'x-tapebill-voucher': Buffer.from(JSON.stringify(lv.voucher)).toString('base64url') } });
if (rr.status !== 409) fail(`replay not refused: ${rr.status}`); else console.log('replay of voucher 103: 409 refused');
const out = await settleLatest({ rpc: RPC, settler: SETTLER, termsId: 0, providerKey: process.env.PROVIDER_KEY, gateway: GW, buyer: account.address });
console.log(`settle: ${out.status} gasUsed ${out.gasUsed}`);
const [u, paid] = await pub.readContract({ address: SETTLER, abi: SETTLER_ABI, functionName: 'periods', args: [0n, account.address, periodOf()] });
if (u !== 103n || paid !== 6000n) fail(`on-chain period ${u}/${paid}, expected 103/6000`);
console.log(`E2E GREEN: settled usage ${u}, paid ${paid} (= quote(103), 3 paid calls x 2000)`);
