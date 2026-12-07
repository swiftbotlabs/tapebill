/* TapeBill buyer in the browser: a throwaway secp256k1 key, EIP-712 voucher signing (low-s, v = 27/28) and keccak-256, in plain
   JavaScript with no libraries. Used by the website's "call it as a new buyer" button. The key is made in the page and never sent.
   Tested against viem (recoverTypedDataAddress) in circuit/test_buyer_js.mjs. */
(function (root) {
  "use strict";
  // ---- keccak-256 ----
  const RC = [1n, 0x8082n, 0x800000000000808an, 0x8000000080008000n, 0x808bn, 0x80000001n, 0x8000000080008081n, 0x8000000000008009n,
    0x8an, 0x88n, 0x80008009n, 0x8000000an, 0x8000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
    0x8000000000008002n, 0x8000000000000080n, 0x800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n,
    0x80000001n, 0x8000000080008008n];
  const RCh = RC.map((x) => Number(x >> 32n) >>> 0), RCl = RC.map((x) => Number(x & 0xffffffffn) >>> 0);
  const ROT = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
  function keccakF(sh, sl) {
    const bh = new Uint32Array(25), bl = new Uint32Array(25), ch = new Uint32Array(5), cl = new Uint32Array(5);
    for (let round = 0; round < 24; round++) {
      for (let x = 0; x < 5; x++) { ch[x] = sh[x] ^ sh[x + 5] ^ sh[x + 10] ^ sh[x + 15] ^ sh[x + 20]; cl[x] = sl[x] ^ sl[x + 5] ^ sl[x + 10] ^ sl[x + 15] ^ sl[x + 20]; }
      for (let x = 0; x < 5; x++) {
        const h1 = ch[(x + 1) % 5], l1 = cl[(x + 1) % 5];
        const dh = ch[(x + 4) % 5] ^ ((h1 << 1) | (l1 >>> 31)), dl = cl[(x + 4) % 5] ^ ((l1 << 1) | (h1 >>> 31));
        for (let y = 0; y < 25; y += 5) { sh[y + x] ^= dh; sl[y + x] ^= dl; }
      }
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) {
        const i = x + 5 * y, r = ROT[i], j = y + 5 * ((2 * x + 3 * y) % 5);
        let h = sh[i], l = sl[i];
        if (r >= 32) { const t = h; h = l; l = t; }
        const rr = r % 32;
        if (rr) { const t = h; h = (h << rr) | (l >>> (32 - rr)); l = (l << rr) | (t >>> (32 - rr)); }
        bh[j] = h; bl[j] = l;
      }
      for (let y = 0; y < 25; y += 5) for (let x = 0; x < 5; x++) {
        sh[y + x] = bh[y + x] ^ (~bh[y + (x + 1) % 5] & bh[y + (x + 2) % 5]);
        sl[y + x] = bl[y + x] ^ (~bl[y + (x + 1) % 5] & bl[y + (x + 2) % 5]);
      }
      sh[0] ^= RCh[round]; sl[0] ^= RCl[round];
    }
  }
  function keccak256(bytes) {
    const rate = 136, sh = new Uint32Array(25), sl = new Uint32Array(25);
    const padLen = rate - (bytes.length % rate);
    const m = new Uint8Array(bytes.length + padLen); m.set(bytes); m[bytes.length] ^= 1; m[m.length - 1] ^= 0x80;
    for (let off = 0; off < m.length; off += rate) {
      for (let i = 0; i < rate / 8; i++) {
        const o = off + i * 8;
        sl[i] ^= (m[o] | (m[o + 1] << 8) | (m[o + 2] << 16) | (m[o + 3] << 24)) >>> 0;
        sh[i] ^= (m[o + 4] | (m[o + 5] << 8) | (m[o + 6] << 16) | (m[o + 7] << 24)) >>> 0;
      }
      keccakF(sh, sl);
    }
    const out = new Uint8Array(32);
    for (let i = 0; i < 4; i++) for (let b = 0; b < 4; b++) { out[i * 8 + b] = (sl[i] >>> (8 * b)) & 255; out[i * 8 + 4 + b] = (sh[i] >>> (8 * b)) & 255; }
    return out;
  }

  // ---- bytes helpers ----
  const enc = new TextEncoder();
  const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  const fromHex = (h) => { h = h.replace(/^0x/, ""); const o = new Uint8Array(h.length / 2); for (let i = 0; i < o.length; i++) o[i] = parseInt(h.substr(2 * i, 2), 16); return o; };
  const concat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; };
  const u256 = (v) => fromHex(BigInt(v).toString(16).padStart(64, "0"));
  const toBig = (b) => BigInt("0x" + (hex(b) || "0"));

  // ---- secp256k1 ----
  const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
  const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const G = [0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n, 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n];
  const mod = (a, m) => { const r = a % m; return r >= 0n ? r : r + m; };
  function inv(a, m) { let [x0, x1, r0, r1] = [1n, 0n, mod(a, m), m]; while (r1) { const q = r0 / r1; [r0, r1] = [r1, r0 - q * r1]; [x0, x1] = [x1, x0 - q * x1]; } return mod(x0, m); }
  // Jacobian coordinates; null = point at infinity
  function dbl(p) {
    if (!p) return null; const [X, Y, Z] = p; if (Y === 0n) return null;
    const S = mod(4n * X * Y * Y, P), M = mod(3n * X * X, P);
    const X3 = mod(M * M - 2n * S, P), Y3 = mod(M * (S - X3) - 8n * Y * Y * Y * Y, P), Z3 = mod(2n * Y * Z, P);
    return [X3, Y3, Z3];
  }
  function addJ(p, q) {
    if (!p) return q; if (!q) return p;
    const [X1, Y1, Z1] = p, [X2, Y2, Z2] = q;
    const Z1Z1 = mod(Z1 * Z1, P), Z2Z2 = mod(Z2 * Z2, P);
    const U1 = mod(X1 * Z2Z2, P), U2 = mod(X2 * Z1Z1, P), S1 = mod(Y1 * Z2 * Z2Z2, P), S2 = mod(Y2 * Z1 * Z1Z1, P);
    if (U1 === U2) return S1 === S2 ? dbl(p) : null;
    const H = mod(U2 - U1, P), R = mod(S2 - S1, P), HH = mod(H * H, P), HHH = mod(H * HH, P), V = mod(U1 * HH, P);
    const X3 = mod(R * R - HHH - 2n * V, P), Y3 = mod(R * (V - X3) - S1 * HHH, P), Z3 = mod(Z1 * Z2 * H, P);
    return [X3, Y3, Z3];
  }
  function mulG(k) {
    let r = null, a = [G[0], G[1], 1n];
    while (k > 0n) { if (k & 1n) r = addJ(r, a); a = dbl(a); k >>= 1n; }
    const zi = inv(r[2], P), zi2 = mod(zi * zi, P);
    return [mod(r[0] * zi2, P), mod(r[1] * zi2 * zi, P)];
  }
  function randomScalar() {
    for (;;) { const b = new Uint8Array(32); crypto.getRandomValues(b); const k = toBig(b); if (k > 0n && k < N) return k; }
  }
  function addressOf(d) {
    const [x, y] = mulG(d);
    const h = hex(keccak256(concat(u256(x), u256(y)))).slice(24);
    const ch = hex(keccak256(enc.encode(h)));
    return "0x" + Array.from(h, (c, i) => (parseInt(ch[i], 16) >= 8 ? c.toUpperCase() : c)).join("");
  }
  function sign(digest, d) {
    const z = toBig(digest);
    for (;;) {
      const k = randomScalar();
      const [x, y] = mulG(k);
      const r = mod(x, N); if (r === 0n) continue;
      let s = mod(inv(k, N) * (z + r * d), N); if (s === 0n) continue;
      let rec = Number(y & 1n) | (x >= N ? 2 : 0);
      if (s > N / 2n) { s = N - s; rec ^= 1; }  // low-s: the settler refuses high-s signatures
      return "0x" + hex(u256(r)) + hex(u256(s)) + (27 + rec).toString(16);
    }
  }

  // ---- EIP-712 voucher ----
  const T_DOMAIN = keccak256(enc.encode("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"));
  const T_VOUCHER = keccak256(enc.encode("Voucher(uint256 termsId,address buyer,uint32 period,uint256 usage,uint256 amount,uint256 deadline)"));
  function voucherDigest(dom, m) {
    const ds = keccak256(concat(T_DOMAIN, keccak256(enc.encode(dom.name)), keccak256(enc.encode(dom.version)), u256(dom.chainId), u256(BigInt(dom.verifyingContract))));
    const sh = keccak256(concat(T_VOUCHER, u256(m.termsId), u256(BigInt(m.buyer)), u256(m.period), u256(m.usage), u256(m.amount), u256(m.deadline)));
    return keccak256(concat(new Uint8Array([0x19, 0x01]), ds, sh));
  }
  const b64u = (s) => btoa(String.fromCharCode(...enc.encode(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

  function newBuyer() {
    const d = randomScalar();
    const address = addressOf(d);
    return {
      address,
      // a voucher header for the offer in a 402 answer (the caller checks the price against the chain first)
      voucher(offer, deadline) {
        const m = { termsId: BigInt(offer.termsId), buyer: address, period: BigInt(offer.period), usage: BigInt(offer.nextUsage), amount: BigInt(offer.cumulativeQuote), deadline: BigInt(deadline) };
        const dom = { name: offer.domain.name, version: offer.domain.version, chainId: BigInt(offer.domain.chainId), verifyingContract: offer.domain.verifyingContract };
        const signature = sign(voucherDigest(dom, m), d);
        return b64u(JSON.stringify({ termsId: m.termsId.toString(), buyer: address, period: Number(m.period), usage: m.usage.toString(), amount: m.amount.toString(), deadline: m.deadline.toString(), signature }));
      },
    };
  }
  root.TapeBillBuyer = { newBuyer, keccak256, voucherDigest, sign, addressOf, hex };
})(typeof window !== "undefined" ? window : globalThis);
