// Publish static files to the X Layer DeWEB site of TapeOut circuit 1 (the circuit's ERC-6551 container), read them back, check SHA-256.
// The circuit holder (the provider key) writes directly to the SiteRegistry: putFile = first 24,000 bytes, appendChunk = the rest.
// Opening the container costs the opener's FEE() (0.08 OKB on 7 Dec 2026); only done with OPEN=1 and FEE <= MAX_FEE_WEI.
// Env: PROVIDER_KEY (or FROM=<address> on an anvil fork with auto-impersonate), RPC, ALLOW_FORK=1 for a fork, OPEN=1, MAX_FEE_WEI
// Args: <published path>=<local file> ...   e.g. index.html=/data/xlayer/site/index.html logo-256.png=/data/xlayer/site/logo-256.png
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createPublicClient, createWalletClient, http, parseAbi, getAddress, toHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const RPC = process.env.RPC || 'https://rpc.xlayer.tech';
const CIRCUITS = getAddress('0x244fA5B479096A8f3493b3Dbb9122b7DB18D15c8'), CIRCUIT_ID = 1n, PROCESSOR_NO = 215;
const OPENER = getAddress('0x536add8f30f03b69f6fbf29d425a816a0dc50106');
const SITES = getAddress('0xd6EFb7adCc9c83dC4924Ad56f6a8E4e969b9ADB6');
const CHUNK = 24_000;
const MAX_FEE = BigInt(process.env.MAX_FEE_WEI || 80_000_000_000_000_000n);
const types = { html: 'text/html; charset=utf-8', png: 'image/png', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', json: 'application/json' };
const OPENER_ABI = parseAbi(['function FEE() view returns (uint256)', 'function isOpened(address,uint256) view returns (bool)',
  'function accountOf(address,uint256) view returns (address)', 'function open(address,uint256) payable returns (address)']);
const SITE_ABI = parseAbi(['function putFile(address,string,string,bytes32,bytes)', 'function appendChunk(address,string,uint256,bytes)',
  'function read(address,string) view returns (bytes)', 'function chunksOf(address,string) view returns (uint256)']);
const NFT_ABI = parseAbi(['function ownerOf(uint256) view returns (address)']);

const files = process.argv.slice(2).map((a) => { const [p, f] = a.split('='); if (!p || !f || p.startsWith('/')) throw new Error(`bad arg ${a}`); return { path: p, bytes: fs.readFileSync(f) }; });
if (!files.length) throw new Error('no files');
const pub = createPublicClient({ transport: http(RPC) });
const chainId = await pub.getChainId();
if (chainId !== 196 && process.env.ALLOW_FORK !== '1') throw new Error(`chain ${chainId} is not X Layer 196`);
const chain = { id: chainId, name: 'X Layer', nativeCurrency: { name: 'OKB', symbol: 'OKB', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const account = process.env.PROVIDER_KEY ? privateKeyToAccount(process.env.PROVIDER_KEY) : (process.env.ALLOW_FORK === '1' && process.env.FROM ? getAddress(process.env.FROM) : null);
if (!account) throw new Error('PROVIDER_KEY missing');
const me = typeof account === 'string' ? account : account.address;
const w = createWalletClient({ account, chain, transport: http(RPC) });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const out = { chainId, circuits: CIRCUITS, circuitId: 1, processor: PROCESSOR_NO, txs: [], gas: 0n, files: [] };
async function send(label, req) {
  const h = await w.writeContract(req);
  const rc = await pub.waitForTransactionReceipt({ hash: h });
  if (rc.status !== 'success') throw new Error(`${label} failed: ${h}`);
  out.txs.push({ label, hash: h, gasUsed: rc.gasUsed.toString() }); out.gas += rc.gasUsed; log(label, h, `gas ${rc.gasUsed}`);
}

const holder = await pub.readContract({ address: CIRCUITS, abi: NFT_ABI, functionName: 'ownerOf', args: [CIRCUIT_ID] });
if (getAddress(holder) !== me) throw new Error(`circuit 1 is held by ${holder}, not ${me}`);
const container = await pub.readContract({ address: OPENER, abi: OPENER_ABI, functionName: 'accountOf', args: [CIRCUITS, CIRCUIT_ID] });
out.container = container;
if (!(await pub.readContract({ address: OPENER, abi: OPENER_ABI, functionName: 'isOpened', args: [CIRCUITS, CIRCUIT_ID] }))) {
  const fee = await pub.readContract({ address: OPENER, abi: OPENER_ABI, functionName: 'FEE' });
  if (process.env.OPEN !== '1') throw new Error(`container ${container} is not open; opening costs ${fee} wei: rerun with OPEN=1`);
  if (fee > MAX_FEE) throw new Error(`open fee ${fee} wei is above MAX_FEE_WEI ${MAX_FEE}`);
  await send('open', { address: OPENER, abi: OPENER_ABI, functionName: 'open', args: [CIRCUITS, CIRCUIT_ID], value: fee });
  out.openFeeWei = fee.toString();
}
log(`container ${container} (circuit 1 on processor #${PROCESSOR_NO}) open`);
for (const f of files) {
  const sha = '0x' + crypto.createHash('sha256').update(f.bytes).digest('hex');
  let cur = null;
  try { cur = Buffer.from((await pub.readContract({ address: SITES, abi: SITE_ABI, functionName: 'read', args: [container, f.path] })).slice(2), 'hex'); } catch {}
  if (cur && cur.equals(f.bytes)) { log(`${f.path}: already on chain, same bytes`); out.files.push({ path: f.path, size: f.bytes.length, sha256: sha, skipped: true }); continue; }
  const ext = f.path.split('.').pop().toLowerCase();
  const n = Math.ceil(f.bytes.length / CHUNK);
  await send(`putFile ${f.path} 1/${n}`, { address: SITES, abi: SITE_ABI, functionName: 'putFile', args: [container, f.path, types[ext] || 'application/octet-stream', sha, toHex(f.bytes.subarray(0, CHUNK))] });
  for (let i = 1; i < n; i++) await send(`appendChunk ${f.path} ${i + 1}/${n}`, { address: SITES, abi: SITE_ABI, functionName: 'appendChunk', args: [container, f.path, BigInt(i), toHex(f.bytes.subarray(i * CHUNK, (i + 1) * CHUNK))] });
  const back = Buffer.from((await pub.readContract({ address: SITES, abi: SITE_ABI, functionName: 'read', args: [container, f.path] })).slice(2), 'hex');
  if (!back.equals(f.bytes)) throw new Error(`${f.path}: read-back differs (${back.length} vs ${f.bytes.length} bytes)`);
  log(`${f.path}: ${f.bytes.length} bytes in ${n} chunks, read back byte-identical, sha256 ${sha.slice(0, 18)}`);
  out.files.push({ path: f.path, size: f.bytes.length, sha256: sha, chunks: n });
}
out.url = `https://1-2-${PROCESSOR_NO}.tapekit.org/`; out.name = `1.2.${PROCESSOR_NO}.tape`; out.gas = out.gas.toString(); out.at = new Date().toISOString();
const OUT = process.env.OUT || new URL('../contracts/deployments/196-deweb.json', import.meta.url).pathname;
fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
log(`DEWEB OK: ${out.name} -> ${out.url} (${out.files.length} files, ${out.gas} gas) -> ${OUT}`);
