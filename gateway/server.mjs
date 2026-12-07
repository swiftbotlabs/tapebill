// TapeBill HTTP 402 gateway as a Node server (local tests and self-hosting). The public endpoint runs the SAME core in a
// Cloudflare Worker (../worker). Holds NO keys. Env: RPC, SETTLER, TERMS_ID, CHAIN_ID, PORT (default 8402), STORE (optional JSON file).
import http from 'node:http';
import fs from 'node:fs';
import { createGateway, memoryStore, chainClient } from './core.mjs';
import { gasOracle } from './oracle.mjs';

const RPC = process.env.RPC || 'http://127.0.0.1:8545';
const STORE = process.env.STORE;
const mem = memoryStore(STORE && fs.existsSync(STORE) ? JSON.parse(fs.readFileSync(STORE, 'utf8')) : {});
const store = STORE ? { ...mem, async commit(k, u, v) { const ok = await mem.commit(k, u, v); if (ok) { fs.writeFileSync(STORE + '.tmp', JSON.stringify(mem.dump(), null, 1)); fs.renameSync(STORE + '.tmp', STORE); } return ok; } } : mem;
const client = chainClient(RPC);
const gw = createGateway({
  client, settler: process.env.SETTLER, termsId: BigInt(process.env.TERMS_ID || '0'), chainId: Number(process.env.CHAIN_ID || 31337), store,
  resources: { '/api/gas': () => gasOracle({ rpc: RPC, client, okbUsd: process.env.OKB_USD ? Number(process.env.OKB_USD) : undefined }) },
});
const port = Number(process.env.PORT || 8402);
http.createServer(async (req, res) => {
  const r = await gw(new Request(`http://127.0.0.1:${port}${req.url}`, { method: req.method, headers: req.headers }));
  res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
}).listen(port, '127.0.0.1', () => console.log(`tapebill gateway on :${port}`));
