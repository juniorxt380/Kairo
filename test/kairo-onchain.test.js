import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  RULES, WSOL_MINT, PUMPSWAP_PROGRAM_ID, DEFAULT_FALLBACK_RPC_URL, DEFAULT_OFFICIAL_MIGRATORS, ANTIRUG_RULES, ANTIRUG_FLAGS, REJECT_REASONS,
  base58Encode, rpcConfigFromEnv, describeRpcEndpoint, redactRpcText, createSolanaRpc, RpcError, createRpcCircuitBreaker,
  parsePumpSwapPool, parseTokenAccount, parseMintAccount, poolPriceFromVaults, createPoolPriceReader, evaluateAntiRug,
  auditPumpSwapPool, createAntiRugAuditor, emptyAntiRug, buildTick, createRejectsStore, summarizeFlagStats, applyPoolEntryPrice,
  createTrade, evaluateEntry, evaluateExit, EXIT_REASONS, getConfig, rulesFromEnv, isNoBuyWindow,
  PUMPFUN_PROGRAM_ID, DEFAULT_IGNORED_BUYERS, createTickLog, computeTickHealth, createTickStallAlerter, createVaultWsClient,
  checkLiquidity, parseBondingCurveCreator, findBondingCurveInMigration, saveBook, emptyBook,
  clampWsReverifyMs, WS_REVERIFY_MAX_MS, prefilterGate, decideAfterAudit, buildShadowTrade, NIGHT_WINDOW_REASON, poolMetaOf, SHADOW_UNMEASURED,
} from "../kairo.js";

const KAIRO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "kairo.js");
const MIN = 60_000;
const H = 60 * MIN;

// ───────── utilidades de prueba: base58, layouts y un RPC simulado con forma real de Solana
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58decode(str) {
  let bytes = [0];
  for (const ch of str) {
    let v = B58.indexOf(ch);
    if (v < 0) throw new Error("base58 inválido");
    for (let i = 0; i < bytes.length; i++) { v += bytes[i] * 58; bytes[i] = v & 0xff; v >>= 8; }
    while (v) { bytes.push(v & 0xff); v >>= 8; }
  }
  for (const ch of str) { if (ch !== "1") break; bytes.push(0); }
  const out = Uint8Array.from(bytes.reverse());
  if (out.length === 33 && out[0] === 0) return out.subarray(1);
  return out;
}
const pk32 = (addr) => { const b = b58decode(addr); assert.equal(b.length, 32, "dirección de 32 bytes: " + addr); return b; };
function poolData({ creator, baseMint, quoteMint, lpMint, baseVault, quoteVault, coinCreator = null }) {
  const b = Buffer.alloc(301);
  b.set(pk32(creator), 11); b.set(pk32(baseMint), 43); b.set(pk32(quoteMint), 75); b.set(pk32(lpMint), 107); b.set(pk32(baseVault), 139); b.set(pk32(quoteVault), 171);
  if (coinCreator) b.set(pk32(coinCreator), 211);
  return b.toString("base64");
}
function tokenAccData(mint, owner, amountRaw) {
  const b = Buffer.alloc(165);
  b.set(pk32(mint), 0); b.set(pk32(owner), 32); b.writeBigUInt64LE(BigInt(amountRaw), 64);
  return b.toString("base64");
}
function mintData(supplyRaw, decimals) {
  const b = Buffer.alloc(82);
  b.writeBigUInt64LE(BigInt(supplyRaw), 36); b.writeUInt8(decimals, 44);
  return b.toString("base64");
}

const OFFICIAL = DEFAULT_OFFICIAL_MIGRATORS[0];
const UNOFFICIAL = "FjUCWLqxNFTXvVBJ5Jp5w8hoMm6XbJyLMUmtFCJcUQnN";
const POOL_A = { pool: "4FVZJpEkWvx5SRzDLoVDZvpKoYhma8uf5HiJrAyyMNMB", mint: "62aoEoisG24grFsmpmZYsvCmrWyqWeAofJ6qEJG9pump", lp: "24VpGeXiL7FFa83MFwJqFxXHN92HKEZz4tmWKouQK3hg", tv: "BfTe41abHyVLCQa6i5agzBMYECeRcbaMLbAc4wiibmyv", sv: "CNEENB3qDdiSimpehJoidMyBdbHZfVdeYZSJRnputSv5", creator: "7r7bA24uYQZzae22d5jZX2mUd64arDUxd7EHj36hpkTg" };
const POOL_B = { pool: "y2SHoRTqhfjQJDaoP2VkjtnimmtjcpUwBnHS58DSUAq", mint: "Bpm3ca5qrGyPvKTebJ9zfifcAahBS721cVXuo3jHpump", lp: "HazM1BBqk9F2SN95kjR3DBygHGUdPna2LyL1DRJ8gMNZ", tv: "Giatz3yEebDfvL1qDpGetHTBTiPmVkTmAbpqFytsZPZL", sv: "9JVzvgmgGtTsT8DVphaRJZgbo523kipi9juRFBcgB73p", creator: "CU1KSiS9HPYy1wgmZ6AVL9ihp1MqdxpEcpucmaP94Npt" };
const CREATE_SIG = "CreateSig1111111111111111111111111111111111111";
const TOKEN_CREATE_SIG = "TokenCreateSig111111111111111111111111111111111";
const DEV = "DevWa11et111111111111111111111111111111111111";
const CURVE = "BondingCurve1111111111111111111111111111111";

/** Pool PumpSwap simulado. Valores por defecto = pool LIMPIO (absorción 5 %, migrador oficial, top1 2 %). */
function makePoolFixture(o = {}) {
  const f = {
    ...POOL_A, decimals: 6, supplyUi: 1e9, poolTokensUi: 190e6, poolSolUi: 84, initialTokensUi: 200e6, initialSolUi: 80,
    createSlot: 1000, blockTime: 1796000000, migrator: OFFICIAL, extraCreateSigners: [],
    // creación del TOKEN en pump.fun (CreateV2): firmantes = tokenCreators + la llave del mint; compra del dev a la curva = devBuyTokens
    tokenCreators: [DEV], tokenCreateSlot: 900, devBuyTokens: 0, devLaterBuys: [], coinCreator: null, curve: CURVE, curveAta: "CurveAta111", devAta: "DevAta111",
    buys: [{ slot: 1000, signer: "BuyerAAA", tokens: 10e6, sol: 4 }],
    top: null, skipped: [], down: false, reversed: false, curveHistoryHuge: false, heliusIndex: false, curveNoSigs: false, curveOldestIsMigration: false, ...o,
  };
  if (!f.top) f.top = [{ address: f.tv, ui: f.poolTokensUi }, { address: "Holder1", ui: 20e6 }];
  const calls = [];
  const createKeys = () => [
    { pubkey: f.migrator, signer: true }, ...f.extraCreateSigners.map((s) => ({ pubkey: s, signer: true })),
    { pubkey: f.pool, signer: false }, { pubkey: f.tv, signer: false }, { pubkey: f.sv, signer: false },
    ...(f.curve ? [{ pubkey: PUMPFUN_PROGRAM_ID, signer: false }, { pubkey: f.curve, signer: false }, { pubkey: f.curveAta, signer: false }] : []),
  ];
  const bal = (keys, account, mint, owner, ui) => ({ accountIndex: keys.findIndex((k) => k.pubkey === account), mint, owner, uiTokenAmount: { uiAmount: ui, uiAmountString: String(ui), decimals: mint === WSOL_MINT ? 9 : 6 } });
  const createMeta = (keys) => ({ err: null, preTokenBalances: f.curve ? [bal(keys, f.curveAta, f.mint, f.curve, f.initialTokensUi)] : [], postTokenBalances: [bal(keys, f.tv, f.mint, f.pool, f.initialTokensUi), bal(keys, f.sv, WSOL_MINT, f.pool, f.initialSolUi)] });
  // tx create/CreateV2 de pump.fun (con compra opcional del dev a la curva en la misma tx)
  const tokenCreateTx = () => {
    const keys = [...f.tokenCreators.map((p) => ({ pubkey: p, signer: true })), { pubkey: f.mint, signer: true }, { pubkey: f.curve, signer: false }, { pubkey: f.curveAta, signer: false }, { pubkey: f.devAta, signer: false }, { pubkey: PUMPFUN_PROGRAM_ID, signer: false }];
    const post = [bal(keys, f.curveAta, f.mint, f.curve, 1e9 - f.devBuyTokens)];
    if (f.devBuyTokens > 0) post.push(bal(keys, f.devAta, f.mint, f.tokenCreators[0], f.devBuyTokens));
    return { slot: f.tokenCreateSlot, blockTime: f.blockTime - 100, transaction: { message: { accountKeys: keys }, signatures: [TOKEN_CREATE_SIG] }, meta: { err: null, logMessages: ["Program log: Instruction: CreateV2", "Program log: Instruction: Buy"], preTokenBalances: [], postTokenBalances: post } };
  };
  // compras posteriores del dev a la curva (antes de la migración)
  const devBuyTx = (b, i) => {
    const keys = [{ pubkey: f.tokenCreators[0], signer: true }, { pubkey: f.curve, signer: false }, { pubkey: f.curveAta, signer: false }, { pubkey: f.devAta, signer: false }, { pubkey: PUMPFUN_PROGRAM_ID, signer: false }];
    return { slot: b.slot, transaction: { message: { accountKeys: keys }, signatures: ["DevBuySig" + i] }, meta: { err: null, preTokenBalances: [bal(keys, f.devAta, f.mint, f.tokenCreators[0], b.pre ?? 0)], postTokenBalances: [bal(keys, f.devAta, f.mint, f.tokenCreators[0], (b.pre ?? 0) + b.tokens)] } };
  };
  const buyTx = (b, i) => {
    const ata = "BuyerAta" + i;
    const keys = [{ pubkey: b.signer, signer: true }, ...(b.cosigner ? [{ pubkey: b.cosigner, signer: true }] : []), { pubkey: f.pool, signer: false }, { pubkey: f.tv, signer: false }, { pubkey: f.sv, signer: false }, { pubkey: ata, signer: false }];
    return {
      transaction: { accountKeys: keys, signatures: ["BuySig" + i] },
      meta: {
        err: null,
        preTokenBalances: [bal(keys, f.tv, f.mint, f.pool, 1e9), bal(keys, f.sv, WSOL_MINT, f.pool, 1000)],
        postTokenBalances: [bal(keys, f.tv, f.mint, f.pool, 1e9 - b.tokens), bal(keys, f.sv, WSOL_MINT, f.pool, 1000 + b.sol), bal(keys, ata, f.mint, b.owner ?? b.signer, b.tokens)],
      },
    };
  };
  const account = (addr) => {
    if (addr === f.pool) return { owner: f.notPumpSwap ? "11111111111111111111111111111111" : PUMPSWAP_PROGRAM_ID, lamports: 1, data: [f.reversed ? poolData({ creator: f.creator, baseMint: WSOL_MINT, quoteMint: f.mint, lpMint: f.lp, baseVault: f.sv, quoteVault: f.tv, coinCreator: f.coinCreator }) : poolData({ creator: f.creator, baseMint: f.mint, quoteMint: WSOL_MINT, lpMint: f.lp, baseVault: f.tv, quoteVault: f.sv, coinCreator: f.coinCreator }), "base64"] };
    if (addr === f.tv) return { owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", data: [tokenAccData(f.mint, f.pool, Math.round(f.poolTokensUi * 1e6)), "base64"] };
    if (addr === f.sv) return { owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", data: [tokenAccData(WSOL_MINT, f.pool, Math.round(f.poolSolUi * 1e9)), "base64"] };
    if (addr === f.mint) return { owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", data: [mintData(Math.round(f.supplyUi * 1e6), f.decimals), "base64"] };
    return null;
  };
  const handler = (method, params) => {
    calls.push({ method, params });
    if (f.down) throw Object.assign(new Error("HTTP 503"), { http: 503 });
    switch (method) {
      case "getMultipleAccounts": return { context: { slot: 1 }, value: params[0].map(account) };
      case "getSignaturesForAddress":
        if (params[0] === f.curve && f.curveNoSigs) return [];
        if (params[0] === f.curve && f.curveOldestIsMigration) return [{ signature: CREATE_SIG, slot: f.createSlot, blockTime: f.blockTime, err: null }];
        if (params[0] === f.curve && f.curveHistoryHuge) return Array.from({ length: 1000 }, (_, i) => ({ signature: "CurveSwapSig" + (params[1]?.before ?? "") .slice(-6) + i, slot: f.createSlot - 1 - i, err: null }));
        if (params[0] === f.curve) return [{ signature: TOKEN_CREATE_SIG, slot: f.tokenCreateSlot, blockTime: f.blockTime - 100, err: null }];
        if (params[0] === f.devAta) return f.devLaterBuys.map((b, i) => ({ signature: "DevBuySig" + i, slot: b.slot, err: null })).reverse();
        return params[0] === f.lp ? [{ signature: "DepositSig", slot: f.createSlot + 50, blockTime: f.blockTime + 20, err: null }, { signature: CREATE_SIG, slot: f.createSlot, blockTime: f.blockTime, err: null }] : [];
      case "getTokenAccountsByOwner":
        return { context: { slot: 1 }, value: params[0] === f.tokenCreators[0] && (f.devBuyTokens > 0 || f.devLaterBuys.length) ? [{ pubkey: f.devAta, account: {} }] : [] };
      case "getTransaction": {
        if (params[0] === TOKEN_CREATE_SIG) return tokenCreateTx();
        if (String(params[0]).startsWith("DevBuySig")) return devBuyTx(f.devLaterBuys[Number(String(params[0]).slice(9))], Number(String(params[0]).slice(9)));
        const keys = createKeys();
        return { slot: f.createSlot, blockTime: f.blockTime, version: 1, transaction: { message: { accountKeys: keys }, signatures: [CREATE_SIG] }, meta: { ...createMeta(keys), logMessages: ["Program log: Instruction: Migrate", "Program log: Instruction: CreatePool"] } };
      }
      case "getBlock": {
        const slot = params[0];
        if (f.skipped.includes(slot)) throw Object.assign(new Error("Slot " + slot + " was skipped"), { rpcCode: -32007 });
        const txs = f.buys.map((b, i) => ({ b, i })).filter((x) => x.b.slot === slot).map((x) => buyTx(x.b, x.i));
        if (slot === f.createSlot) { const keys = createKeys(); txs.unshift({ transaction: { accountKeys: keys, signatures: [CREATE_SIG] }, meta: createMeta(keys) }); }
        txs.push({ transaction: { accountKeys: [{ pubkey: "Other", signer: true }], signatures: ["OtherSig" + slot] }, meta: { err: null, preTokenBalances: [], postTokenBalances: [] } });
        return { blockHeight: slot, transactions: txs };
      }
      case "getTokenLargestAccounts": return { context: { slot: 1 }, value: f.top.map((t) => ({ address: t.address, uiAmount: t.ui, uiAmountString: String(t.ui), decimals: 6, amount: String(t.ui * 1e6) })) };
      case "getSlot": return 123456;
      case "getTransactionsForAddress":
        if (f.heliusIndex && params[1]?.transactionDetails === "signatures" && params[0] === f.mint) return { data: [{ signature: TOKEN_CREATE_SIG, slot: f.tokenCreateSlot, err: null }] };
        throw Object.assign(new Error("Method not found"), { rpcCode: -32601 });
      default: throw Object.assign(new Error("método no simulado " + method), { rpcCode: -32601 });
    }
  };
  return { f, calls, handler };
}
/** Cliente con la misma interfaz que createSolanaRpc, respaldado por el fixture (sin red). */
function fixtureRpc(fx) {
  return {
    calls: fx.calls,
    stats: { calls: 0 },
    redact: (t) => String(t),
    async call(method, params) {
      try { return { result: fx.handler(method, params), rpcUsed: "mock_rpc@local", fallback: false }; }
      catch (e) { throw new RpcError(method + ": " + e.message, { method, attempts: [{ rpcUsed: "mock_rpc@local", error: e.message, rpcCode: e.rpcCode ?? null }, { rpcUsed: "mock_rpc@local", error: e.message, rpcCode: e.rpcCode ?? null }] }); }
    },
  };
}
/** fetch simulado que habla JSON-RPC contra el fixture (para probar createSolanaRpc de punta a punta). */
const fixtureFetch = (fx) => async (url, init) => {
  const body = JSON.parse(init.body);
  try { const result = fx.handler(body.method, body.params); return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200 }); }
  catch (e) { if (e.http) return new Response("down", { status: e.http }); return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: e.rpcCode ?? -32000, message: e.message } }), { status: 200 }); }
};

const BRIAN_ANTIRUG_FIELDS = ["poolAddress", "mint", "poolCreateSig", "poolCreateSlot", "poolCreateTimeMs", "migratorSigner", "migratorIsOfficial", "creatorSigners", "tokenCreatorSigners", "curveSweepPct", "sameSlotBuyers", "sameSlotAbsorbPct", "sameSlotSolIn", "buyerCosignedCreate", "poolTokens", "poolSol", "pctSupplyEnPool", "realLiqUsd", "dsLiqUsd", "ratioDsReal", "top1HolderPct", "layer1Status", "layer2Status", "flags", "auditLatencyMs", "rpcUsed", "rpcError"];

// ───────── 2) RPC: Helius + respaldo público, timeout 1,5 s, 1 reintento, rpcUsed redactado
test("RPC: cadena KAIRO_SOLANA_RPC_URL > HELIUS_RPC_URL > HELIUS_API_KEY y respaldo FALLBACK_RPC_URL (defecto mainnet-beta), timeout 1500 ms", () => {
  const none = rpcConfigFromEnv({});
  assert.deepEqual(none.endpoints.map((e) => e.label), ["public_rpc"]);
  assert.equal(none.endpoints[0].url, DEFAULT_FALLBACK_RPC_URL);
  assert.equal(DEFAULT_FALLBACK_RPC_URL, "https://api.mainnet-beta.solana.com");
  assert.equal(none.timeoutMs, 1500);
  const key = rpcConfigFromEnv({ HELIUS_API_KEY: "abc123secret" });
  assert.deepEqual(key.endpoints.map((e) => e.label), ["helius", "public_rpc"]);
  assert.equal(key.endpoints[0].url, "https://mainnet.helius-rpc.com/?api-key=abc123secret");
  const url = rpcConfigFromEnv({ HELIUS_API_KEY: "k1k1k1", HELIUS_RPC_URL: "https://my.helius-rpc.com/?api-key=zzzz", HELIUS_WS_URL: "wss://ws.helius-rpc.com/?api-key=zzzz", FALLBACK_RPC_URL: "https://fallback.example.org" });
  assert.deepEqual(url.endpoints.map((e) => [e.label, e.url]), [["helius", "https://my.helius-rpc.com/?api-key=zzzz"], ["fallback_rpc", "https://fallback.example.org"]]);
  assert.equal(url.wsConfigured, true);
  const custom = rpcConfigFromEnv({ KAIRO_SOLANA_RPC_URL: "https://custom.example/rpc/TOKEN", HELIUS_API_KEY: "k1k1k1" });
  assert.equal(custom.endpoints[0].label, "custom_rpc");
  assert.equal(rpcConfigFromEnv({ KAIRO_RPC_TIMEOUT_MS: "900" }).timeoutMs, 900);
  assert.equal(getConfig({}).rpc.timeoutMs, 1500);
});

test("RPC: las etiquetas y textos redactados NUNCA contienen la API key ni la ruta/query", () => {
  const ep = { label: "helius", url: "https://mainnet.helius-rpc.com/?api-key=SUPERSECRET" };
  assert.equal(describeRpcEndpoint(ep), "helius@mainnet.helius-rpc.com");
  const red = redactRpcText("fallo en https://mainnet.helius-rpc.com/?api-key=SUPERSECRET y wss://x.io/?api-key=SUPERSECRET y SUPERSECRET suelto", ["SUPERSECRET"]);
  assert.ok(!red.includes("SUPERSECRET"), red);
  assert.match(red, /mainnet\.helius-rpc\.com/);
  assert.equal(describeRpcEndpoint({ label: "custom_rpc", url: "https://node.example.com/abc/TOKEN123" }), "custom_rpc@node.example.com");
});

test("RPC: primario con HTTP 429 → backoff con jitter y reintento en el primario; agotados los reintentos → respaldo; rpcUsed indica el respaldo", async () => {
  const hits = [];
  const waits = [];
  const fetchImpl = async (url, init) => {
    hits.push(url);
    if (url.includes("helius")) return new Response("rate", { status: 429 });
    const b = JSON.parse(init.body);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: 42 }), { status: 200 });
  };
  const cfg = rpcConfigFromEnv({ HELIUS_API_KEY: "SECRETKEY99" });
  const rpc = createSolanaRpc({ ...cfg, fetchImpl, sleep: async (ms) => { waits.push(ms); }, random: () => 0.5 });
  const r = await rpc.call("getSlot", []);
  assert.equal(r.result, 42);
  assert.equal(r.fallback, true);
  assert.equal(r.rpcUsed, "public_rpc@api.mainnet-beta.solana.com");
  assert.equal(hits.length, 4, "3 intentos al primario (1 + 2 reintentos con backoff) + respaldo");
  assert.deepEqual(waits, [188, 375], "backoff exponencial 250·2^k con jitter (0,75)");
  assert.equal(rpc.stats.rateLimit429Count, 3);
  assert.equal(rpc.stats.fallbackUsed, 1);
  assert.ok(!JSON.stringify(rpc.stats).includes("SECRETKEY99"));
});

test("RPC: error JSON-RPC y timeout también disparan el reintento; si ambos fallan → RpcError redactado con los 2 intentos", async () => {
  let n = 0;
  const jsonErr = async (url, init) => { n++; const b = JSON.parse(init.body); return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, error: { code: -32005, message: "node is behind https://x.helius-rpc.com/?api-key=SECRETKEY99" } }), { status: 200 }); };
  const rpc = createSolanaRpc({ ...rpcConfigFromEnv({ HELIUS_API_KEY: "SECRETKEY99" }), fetchImpl: jsonErr });
  await assert.rejects(rpc.call("getSlot", []), (e) => {
    assert.ok(e instanceof RpcError);
    assert.equal(e.attempts.length, 2);
    assert.equal(e.attempts[0].rpcCode, -32005);
    assert.ok(!e.message.includes("SECRETKEY99"), e.message);
    return true;
  });
  assert.equal(n, 2);
  const hang = (url, init) => new Promise((_, rej) => {
    // AbortSignal.timeout() no mantiene el event loop (timer unref). Sin un timer
    // referenciado, node:test cancela la promesa pendiente antes de que aborte.
    const keep = setTimeout(() => {}, 10000);
    const fail = (err) => { clearTimeout(keep); rej(err); };
    if (init.signal.aborted) fail(new Error("timeout"));
    else init.signal.addEventListener("abort", () => fail(new Error("timeout")));
  });
  const t0 = Date.now();
  const rpc2 = createSolanaRpc({ ...rpcConfigFromEnv({ HELIUS_API_KEY: "k9k9k9", KAIRO_RPC_TIMEOUT_MS: "100" }), fetchImpl: hang });
  await assert.rejects(rpc2.call("getSlot", []), RpcError);
  assert.ok(Date.now() - t0 < 1500, "dos timeouts de 100 ms");
  assert.equal(rpc2.stats.failures, 1);
});

test("RPC: solo respaldo configurado → el reintento va al mismo respaldo (2 intentos en total)", async () => {
  let n = 0;
  const rpc = createSolanaRpc({ ...rpcConfigFromEnv({}), fetchImpl: async () => { n++; return new Response("x", { status: 502 }); } });
  await assert.rejects(rpc.call("getSlot", []), RpcError);
  assert.equal(n, 2);
});

// ───────── 3) circuit breaker
test("circuit breaker: 3 fallos consecutivos → OPEN (noBuy y rpcDegraded); 2 fallos no", () => {
  let t = 0;
  const cb = createRpcCircuitBreaker({ now: () => t });
  cb.recordSuccess(t);
  cb.recordFailure(t += 100); cb.recordFailure(t += 100);
  assert.equal(cb.snapshot(t).state, "CLOSED");
  assert.equal(cb.snapshot(t).noBuy, false);
  const s = cb.recordFailure(t += 100);
  assert.equal(s.state, "OPEN");
  assert.equal(s.noBuy, true);
  assert.equal(s.rpcDegraded, true);
  assert.equal(s.lastTripReason, "consecutive_failures_3");
});

test("circuit breaker: última lectura válida hace > 6 s → OPEN; exactamente 6 s → sigue CLOSED", () => {
  let t = 1_000;
  const cb = createRpcCircuitBreaker({ now: () => t });
  cb.recordSuccess(t);
  assert.equal(cb.evaluate(t + 6000).state, "CLOSED");
  const s = cb.evaluate(t + 6001);
  assert.equal(s.state, "OPEN");
  assert.equal(s.noBuy, true);
  assert.equal(s.lastTripReason, "last_valid_reading_gt_6000ms");
});

test("circuit breaker: recupera solo tras 60 s sanos (OPEN → HALF_OPEN → CLOSED); un fallo en HALF_OPEN reabre", () => {
  let t = 0;
  const cb = createRpcCircuitBreaker({ now: () => t });
  for (let i = 0; i < 3; i++) cb.recordFailure(t += 10);
  assert.equal(cb.state, "OPEN");
  let s = cb.recordSuccess(t = 10_000);
  assert.equal(s.state, "HALF_OPEN");
  assert.equal(s.noBuy, true, "en recuperación todavía no compra");
  for (let k = 12_000; k < 70_000; k += 2000) s = cb.recordSuccess(t = k);
  assert.equal(s.state, "HALF_OPEN", "59 s sanos no bastan");
  s = cb.recordSuccess(t = 70_000);
  assert.equal(s.state, "CLOSED");
  assert.equal(s.noBuy, false);
  // reapertura durante la recuperación
  for (let i = 0; i < 3; i++) cb.recordFailure(t += 10);
  cb.recordSuccess(t += 2000);
  assert.equal(cb.state, "HALF_OPEN");
  s = cb.recordFailure(t += 2000);
  assert.equal(s.state, "OPEN");
  assert.equal(s.lastTripReason, "failure_during_recovery");
  assert.equal(s.trips, 3);
});

test("circuit breaker: sin ninguna lectura desde el arranque durante > 6 s → OPEN", () => {
  let t = 5_000;
  const cb = createRpcCircuitBreaker({ now: () => t });
  assert.equal(cb.evaluate(t + 5000).state, "CLOSED");
  assert.equal(cb.evaluate(t + 6001).state, "OPEN");
});

// ───────── layouts y precio del pool
test("base58 y layouts: PumpSwap pool, cuenta SPL y mint se decodifican byte a byte", () => {
  assert.equal(base58Encode(new Uint8Array(32)), "11111111111111111111111111111111");
  assert.equal(base58Encode(pk32(WSOL_MINT)), WSOL_MINT);
  const p = parsePumpSwapPool(poolData({ creator: POOL_A.creator, baseMint: POOL_A.mint, quoteMint: WSOL_MINT, lpMint: POOL_A.lp, baseVault: POOL_A.tv, quoteVault: POOL_A.sv }));
  assert.deepEqual(p, { creator: POOL_A.creator, baseMint: POOL_A.mint, quoteMint: WSOL_MINT, lpMint: POOL_A.lp, poolBaseTokenAccount: POOL_A.tv, poolQuoteTokenAccount: POOL_A.sv, coinCreator: null });
  assert.equal(parsePumpSwapPool(poolData({ creator: POOL_A.creator, baseMint: POOL_A.mint, quoteMint: WSOL_MINT, lpMint: POOL_A.lp, baseVault: POOL_A.tv, quoteVault: POOL_A.sv, coinCreator: UNOFFICIAL })).coinCreator, UNOFFICIAL, "coin_creator en el offset 211");
  const curveBuf = Buffer.alloc(150); curveBuf.set(pk32(UNOFFICIAL), 49);
  assert.equal(parseBondingCurveCreator(curveBuf.toString("base64")), UNOFFICIAL, "BondingCurve.creator en el offset 49");
  const ta = parseTokenAccount(tokenAccData(POOL_A.mint, POOL_A.pool, 123456789n));
  assert.equal(ta.mint, POOL_A.mint); assert.equal(ta.owner, POOL_A.pool); assert.equal(ta.amount, 123456789n);
  const m = parseMintAccount(mintData(1_000_000_000_000_000n, 6));
  assert.equal(m.decimals, 6); assert.equal(m.supply, 1_000_000_000_000_000n);
  assert.throws(() => parsePumpSwapPool(Buffer.alloc(50).toString("base64")), /demasiado corta/);
});

test("precio del pool = solVault / tokenVault (SOL por ficha, unidades UI)", () => {
  const r = poolPriceFromVaults({ tokenAmountRaw: 200_000_000_000_000n, solAmountRaw: 80_000_000_000n, tokenDecimals: 6 });
  assert.equal(r.poolTokens, 200e6);
  assert.equal(r.poolSol, 80);
  assert.equal(r.price, 80 / 200e6);
  assert.throws(() => poolPriceFromVaults({ tokenAmountRaw: 0n, solAmountRaw: 1n, tokenDecimals: 6 }), /vacías/);
});

test("lector on-chain: getMultipleAccounts(tokenVault, solVault) con commitment confirmed, orientación invertida y breaker alimentado", async () => {
  for (const reversed of [false, true]) {
    const fx = makePoolFixture({ reversed });
    let t = 0;
    const cb = createRpcCircuitBreaker({ now: () => t });
    const reader = createPoolPriceReader({ rpc: fixtureRpc(fx), breaker: cb, now: () => t });
    const r = await reader.read(POOL_A.pool);
    assert.equal(r.price, 84 / 190e6);
    assert.equal(r.poolSol, 84);
    assert.equal(r.source, "poll");
    const last = fx.calls.filter((c) => c.method === "getMultipleAccounts").at(-1);
    assert.deepEqual(last.params[0], [POOL_A.tv, POOL_A.sv]);
    assert.equal(last.params[1].commitment, "confirmed");
    assert.equal(cb.snapshot(t).consecutiveFailures, 0);
    const before = fx.calls.length;
    await reader.read(POOL_A.pool);
    assert.equal(fx.calls.length - before, 1, "metadatos del pool en caché: 1 sola llamada por lectura");
    fx.f.down = true;
    for (let i = 0; i < 3; i++) await assert.rejects(reader.read(POOL_A.pool));
    assert.equal(cb.snapshot(t).state, "OPEN");
  }
});

test("lector on-chain: un pool que no es de PumpSwap se rechaza (DexScreener nunca se usa como precio de stop)", async () => {
  const fx = makePoolFixture({ notPumpSwap: true });
  const reader = createPoolPriceReader({ rpc: fixtureRpc(fx) });
  await assert.rejects(reader.read(POOL_A.pool), /PumpSwap/);
});

// ───────── stop −8 % con precio del pool y RPC_BLIND_EXIT
const NOON = Date.UTC(2026, 11, 3, 17, 0);
const goodCandidate = (over = {}) => ({
  contract: POOL_A.mint, symbol: "ABR", poolAddress: POOL_A.pool, chainId: "solana", dexId: "pumpswap",
  priceUsd: 0.0001, priceNative: 0.0000001, poolSol: 84, alertPrice: 0.0001, liquidityUsd: 100_000, vol5m: 500, vol1h: 1200, // SOL/USD 1000 → realLiqUsd 84 × 2 × 1000 = $168.000
  dexScreenerPoolCreatedAt: NOON - 3 * H, priceChange5mPct: 5, priceChange1hPct: 20, launcherBlocked: false, m5Buys: 20, m5Sells: 5, ...over,
});
function poolTrade(entryPrice = 84 / 190e6) {
  const c = goodCandidate();
  const ev = evaluateEntry(c, { nowMs: NOON, trades: [] });
  assert.equal(ev.pass, true, ev.reasons.join(","));
  const t = createTrade(c, ev, { nowMs: NOON });
  return applyPoolEntryPrice(t, { price: entryPrice, poolSol: 84, nowMs: NOON, priceUsd: c.priceUsd });
}

test("stop −8 %: se dispara con la PRIMERA lectura del pool <= entrada × 0,92 y guarda triggerPrice, exitPrice y stopGapPct", async () => {
  const fx = makePoolFixture();
  const reader = createPoolPriceReader({ rpc: fixtureRpc(fx) });
  const t = poolTrade();
  assert.equal(t.priceUnit, "SOL_PER_TOKEN");
  const entry = t.entryPrice;
  // 1) −7,9 %: sigue abierta
  fx.f.poolSolUi = 84 * 0.921;
  let r = await evaluateExit(t, { nowMs: NOON + 2000, fetchDirectPoolPrice: (tr) => reader.read(tr.poolAddress), blindExitMs: 10000 });
  assert.equal(t.status, "open");
  assert.equal(t.lastPoolSol, 84 * 0.921);
  // 2) cae a −10 % de golpe: dispara en esa primera lectura
  fx.f.poolSolUi = 84 * 0.9;
  r = await evaluateExit(t, { nowMs: NOON + 4000, fetchDirectPoolPrice: (tr) => reader.read(tr.poolAddress), blindExitMs: 10000 });
  assert.equal(t.status, "closed");
  assert.equal(t.exitReason, EXIT_REASONS.stop);
  const px = (84 * 0.9) / 190e6;
  assert.ok(Math.abs(t.triggerPrice - px) < 1e-18);
  assert.equal(t.exitPrice, t.triggerPrice);
  assert.ok(Math.abs(t.stopPrice - entry * 0.92) < 1e-18);
  assert.equal(t.stopGapPct, Math.round(((0.9 / 0.92) - 1) * 100 * 1e4) / 1e4);
  assert.equal(t.exitDetails.triggerPrice, t.triggerPrice);
  assert.equal(t.exitDetails.exitPrice, t.exitPrice);
  assert.equal(t.exitDetails.stopGapPct, t.stopGapPct);
  assert.equal(t.exitDetails.priceSource, "poll");
  assert.equal(r.events.at(-1).type, "CLOSE");
});

test("stop −8 %: exactamente entrada × 0,92 dispara con stopGapPct 0", async () => {
  const t = poolTrade(1);
  await evaluateExit(t, { nowMs: NOON + 2000, fetchDirectPoolPrice: async () => ({ price: 0.92, poolSol: 80, source: "poll" }) });
  assert.equal(t.exitReason, EXIT_REASONS.stop);
  assert.equal(t.stopGapPct, 0);
});

test("RPC_BLIND_EXIT: sin precio fresco > 10 s se DECIDE salir y se cierra al PRIMER precio válido que vuelva (no al último conocido); 10 s exactos todavía no", async () => {
  const t = poolTrade(1);
  await evaluateExit(t, { nowMs: NOON + 2000, fetchDirectPoolPrice: async () => ({ price: 1.05, poolSol: 84, source: "poll" }), blindExitMs: 10000 });
  assert.equal(t.lastValidPriceMs, NOON + 2000);
  const fail = async () => { throw new Error("RPC caído"); };
  let r = await evaluateExit(t, { nowMs: NOON + 12000, fetchDirectPoolPrice: fail, blindExitMs: 10000 });
  assert.equal(r.events[0].type, "NO_PRICE");
  assert.equal(t.status, "open");
  r = await evaluateExit(t, { nowMs: NOON + 12001, fetchDirectPoolPrice: fail, blindExitMs: 10000 });
  assert.equal(r.events[0].type, "BLIND_EXIT_TRIGGERED");
  assert.equal(t.blindExitPending, true);
  assert.equal(t.status, "open", "todavía no hay precio real: no se inventa una salida");
  r = await evaluateExit(t, { nowMs: NOON + 14000, fetchDirectPoolPrice: fail, blindExitMs: 10000 });
  assert.equal(r.events[0].blindExitPending, true);
  // vuelve el RPC con 0,97: se cierra a ESE precio, marcado como no estimado
  r = await evaluateExit(t, { nowMs: NOON + 16000, fetchDirectPoolPrice: async () => ({ price: 0.97, poolSol: 80, source: "fallback" }), blindExitMs: 10000 });
  assert.equal(t.status, "closed");
  assert.equal(t.exitReason, "RPC_BLIND_EXIT");
  assert.equal(t.exitPrice, 0.97);
  assert.equal(t.exitPriceEstimated, false);
  assert.equal(t.exitPriceSource, "first_valid_after_blind");
  assert.equal(t.exitDetails.lastValidPriceAgeMs, 10001);
  assert.equal(t.exitDetails.blindWaitMs, 3999);
  assert.equal(t.exitDetails.lastKnownPrice, 1.05);
  assert.equal(t.exitDetails.priceSource, "fallback");
  assert.equal(r.events[0].reason, "RPC_BLIND_EXIT");
});

test("RPC_BLIND_EXIT: si el precio nunca vuelve, tras blindMaxWaitMs cierra al último conocido marcado exitPriceEstimated:true / estimated_last_known", async () => {
  const t = poolTrade(1);
  delete t.lastValidPriceMs;
  const fail = async () => { throw new Error("x"); };
  await evaluateExit(t, { nowMs: NOON + 5 * H, fetchDirectPoolPrice: fail });
  assert.equal(t.status, "open", "sin blindExitMs no se activa (compatibilidad)");
  await evaluateExit(t, { nowMs: NOON + 10_001, fetchDirectPoolPrice: fail, blindExitMs: 10000, blindMaxWaitMs: 30000 });
  assert.equal(t.blindExitPending, true);
  await evaluateExit(t, { nowMs: NOON + 40_001, fetchDirectPoolPrice: fail, blindExitMs: 10000, blindMaxWaitMs: 30000 });
  assert.equal(t.status, "open", "30 s exactos de espera todavía no");
  const r = await evaluateExit(t, { nowMs: NOON + 40_002, fetchDirectPoolPrice: fail, blindExitMs: 10000, blindMaxWaitMs: 30000 });
  assert.equal(t.status, "closed");
  assert.equal(t.exitReason, "RPC_BLIND_EXIT");
  assert.equal(t.exitPrice, 1);
  assert.equal(t.exitPriceEstimated, true);
  assert.equal(t.exitPriceSource, "estimated_last_known");
  assert.equal(t.exitDetails.exitPriceEstimated, true);
  assert.equal(r.events[0].estimated, true);
});

test("CRASH −25 %: guarda triggerPrice, stopPrice, exitPrice y stopGapPct igual que el −8 %", async () => {
  const t = poolTrade(1);
  await evaluateExit(t, { nowMs: NOON + 2000, fetchDirectPoolPrice: async () => ({ price: 0.6, poolSol: 50, source: "ws" }), blindExitMs: 10000 });
  assert.equal(t.exitReason, EXIT_REASONS.emergency);
  assert.equal(t.triggerPrice, 0.6);
  assert.equal(t.stopPrice, 0.75);
  assert.equal(t.exitPrice, 0.6);
  assert.equal(t.stopGapPct, -20);
  assert.equal(t.exitDetails.triggerPrice, 0.6);
  assert.equal(t.exitDetails.stopGapPct, -20);
  assert.equal(t.exitDetails.exitPrice, t.exitPrice);
  assert.equal(t.exitDetails.priceSource, "ws");
});

// ───────── 4) antiRug: reglas puras y límites exactos
const cleanAudit = (over = {}) => ({
  ...emptyAntiRug(POOL_A.pool, POOL_A.mint), migratorSigner: OFFICIAL, migratorIsOfficial: true, sameSlotAbsorbPct: 0.05, sameSlotSolIn: 4,
  curveSweepPct: 0.05, buyerCosignedCreate: false, top1HolderPct: 0.02, pctSupplyEnPool: 0.19, poolSol: 84, auditLatencyMs: 900, ...over,
});

test("antiRug: auditoría limpia → CLEAN/CLEAN y allowBuy", () => {
  const e = evaluateAntiRug(cleanAudit(), { acceleration: 5 });
  assert.equal(e.layer1Status, "CLEAN");
  assert.equal(e.layer2Status, "CLEAN");
  assert.deepEqual(e.flags, []);
  assert.equal(e.allowBuy, true);
});

test("antiRug capa 1: sin sufijo pump o accel >= 12 bloquea (11,99 no)", () => {
  assert.deepEqual(evaluateAntiRug(cleanAudit(), { contract: "So11111111111111111111111111111111111111112", acceleration: 5 }).blockingFlags, [ANTIRUG_FLAGS.noPump]);
  const a12 = evaluateAntiRug(cleanAudit(), { acceleration: 12 });
  assert.equal(a12.layer1Status, "BLOCKED");
  assert.deepEqual(a12.blockingFlags, [ANTIRUG_FLAGS.accel]);
  assert.equal(a12.allowBuy, false);
  assert.equal(evaluateAntiRug(cleanAudit(), { acceleration: 11.99 }).allowBuy, true);
});

test("antiRug: sameSlotAbsorbPct >= 0.80 (escala 0..1) bloquea; 0.7999 no", () => {
  assert.equal(evaluateAntiRug(cleanAudit({ sameSlotAbsorbPct: 0.7999 })).layer2Status, "CLEAN");
  const e = evaluateAntiRug(cleanAudit({ sameSlotAbsorbPct: 0.8 }));
  assert.equal(e.layer2Status, "BLOCKED");
  assert.deepEqual(e.blockingFlags, [ANTIRUG_FLAGS.absorb]);
  assert.equal(e.retryable, false);
});

test("antiRug: buyerCosignedCreate === true bloquea; false no", () => {
  assert.deepEqual(evaluateAntiRug(cleanAudit({ buyerCosignedCreate: true })).blockingFlags, [ANTIRUG_FLAGS.cosign]);
  assert.equal(evaluateAntiRug(cleanAudit({ buyerCosignedCreate: false })).allowBuy, true);
});

test("antiRug: migrador NO oficial con sameSlotSolIn >= 500 bloquea (499,99 no); el oficial con 10.000 SOL no", () => {
  const u = (o) => evaluateAntiRug(cleanAudit({ migratorSigner: UNOFFICIAL, migratorIsOfficial: false, ...o }));
  assert.equal(u({ sameSlotSolIn: 499.99 }).layer2Status, "CLEAN");
  assert.deepEqual(u({ sameSlotSolIn: 500 }).blockingFlags, [ANTIRUG_FLAGS.migratorSol]);
  assert.equal(evaluateAntiRug(cleanAudit({ sameSlotSolIn: 10_000 })).allowBuy, true);
});

test("antiRug: migrador NO oficial con curveSweepPct >= 0.75 bloquea (0.7499 no); el oficial con 0.9 no", () => {
  const u = (o) => evaluateAntiRug(cleanAudit({ migratorSigner: UNOFFICIAL, migratorIsOfficial: false, ...o }));
  assert.equal(u({ curveSweepPct: 0.7499 }).allowBuy, true);
  assert.deepEqual(u({ curveSweepPct: 0.75 }).blockingFlags, [ANTIRUG_FLAGS.migratorSweep]);
  assert.equal(evaluateAntiRug(cleanAudit({ curveSweepPct: 0.9 })).allowBuy, true);
});

test("antiRug: top1HolderPct > 0.50 bloquea; 0.50 exacto no", () => {
  assert.equal(evaluateAntiRug(cleanAudit({ top1HolderPct: 0.5 })).allowBuy, true);
  assert.deepEqual(evaluateAntiRug(cleanAudit({ top1HolderPct: 0.5001 })).blockingFlags, [ANTIRUG_FLAGS.top1]);
});

test("antiRug: pctSupplyEnPool < 0.05 con poolSol >= 500 fuerza capa 2 pero NO bloquea por sí solo", () => {
  const e = evaluateAntiRug(cleanAudit({ pctSupplyEnPool: 0.04, poolSol: 500 }));
  assert.equal(e.layer2Forced, true);
  assert.ok(e.flags.includes(ANTIRUG_FLAGS.layer2Forced));
  assert.equal(e.layer2Status, "CLEAN");
  assert.equal(e.allowBuy, true);
  assert.equal(evaluateAntiRug(cleanAudit({ pctSupplyEnPool: 0.05, poolSol: 900 })).layer2Forced, false);
  assert.equal(evaluateAntiRug(cleanAudit({ pctSupplyEnPool: 0.01, poolSol: 499 })).layer2Forced, false);
});

test("antiRug FAIL-CLOSED: error RPC → UNVERIFIED, no compra, reintentable", () => {
  const e = evaluateAntiRug({ ...emptyAntiRug(POOL_A.pool, POOL_A.mint), rpcError: "getBlock: HTTP 503", auditLatencyMs: 300 });
  assert.equal(e.layer2Status, "UNVERIFIED");
  assert.equal(e.allowBuy, false);
  assert.equal(e.retryable, true);
  assert.ok(e.flags.includes(ANTIRUG_FLAGS.rpcError));
});

test("antiRug FAIL-CLOSED: latencia de auditoría > 8000 ms → UNVERIFIED (8000 exacto pasa)", () => {
  assert.equal(evaluateAntiRug(cleanAudit({ auditLatencyMs: 8000 })).allowBuy, true);
  const e = evaluateAntiRug(cleanAudit({ auditLatencyMs: 8001 }));
  assert.equal(e.layer2Status, "UNVERIFIED");
  assert.ok(e.flags.includes(ANTIRUG_FLAGS.latency));
  assert.equal(e.allowBuy, false);
});

test("antiRug FAIL-CLOSED: dato on-chain faltante (sin error) → UNVERIFIED, nunca CLEAN por omisión", () => {
  const e = evaluateAntiRug(cleanAudit({ top1HolderPct: null }));
  assert.equal(e.layer2Status, "UNVERIFIED");
  assert.deepEqual(e.missing, ["top1HolderPct"]);
  assert.equal(e.allowBuy, false);
});

test("antiRug: un bloqueo con dato real prevalece sobre UNVERIFIED (sigue sin comprar, no es reintentable)", () => {
  const e = evaluateAntiRug(cleanAudit({ sameSlotAbsorbPct: 0.99, top1HolderPct: null, rpcError: "getTokenLargestAccounts: HTTP 429" }));
  assert.equal(e.layer2Status, "BLOCKED");
  assert.equal(e.retryable, false);
  assert.ok(e.flags.includes(ANTIRUG_FLAGS.absorb) && e.flags.includes(ANTIRUG_FLAGS.rpcError));
});

// ───────── 4) antiRug: auditoría on-chain contra el RPC simulado
test("auditoría on-chain: pool limpio → objeto trade.antiRug con TODOS los campos de Brian y valores exactos", async () => {
  const fx = makePoolFixture();
  const { antiRug: a, evaluation: e, meta } = await auditPumpSwapPool({ rpc: fixtureRpc(fx), poolAddress: POOL_A.pool, expectedMint: POOL_A.mint, candidate: goodCandidate(), acceleration: 5 });
  for (const k of BRIAN_ANTIRUG_FIELDS) assert.ok(k in a, "falta " + k);
  assert.equal(a.poolAddress, POOL_A.pool);
  assert.equal(a.mint, POOL_A.mint);
  assert.equal(a.poolCreateSig, CREATE_SIG);
  assert.equal(a.poolCreateSlot, 1000);
  assert.equal(a.poolCreateTimeMs, 1796000000 * 1000);
  assert.equal(a.migratorSigner, OFFICIAL);
  assert.equal(a.migratorIsOfficial, true);
  assert.deepEqual(a.creatorSigners, [OFFICIAL]);
  assert.deepEqual(a.sameSlotBuyers, ["BuyerAAA"]);
  assert.equal(a.sameSlotAbsorbPct, 0.05);
  assert.equal(a.sameSlotSolIn, 4);
  assert.equal(a.curveSweepPct, 0, "el creador del token no compró a la curva");
  assert.deepEqual(a.tokenCreatorSigners, [DEV], "firmantes del CreateV2 del mint, sin la llave del mint");
  assert.equal(a.tokenCreateSig, TOKEN_CREATE_SIG);
  assert.equal(a.tokenCreateIx, "CreateV2");
  assert.equal(a.bondingCurve, CURVE);
  assert.equal(a.totalSupply, 1e9);
  assert.equal(a.buyerCosignedCreate, false);
  assert.equal(a.rpcError, null);
  assert.equal(a.poolTokens, 190e6);
  assert.equal(a.poolSol, 84);
  assert.equal(a.pctSupplyEnPool, 0.19);
  assert.equal(a.top1HolderPct, 0.02, "excluye la bóveda del pool");
  assert.equal(a.dsLiqUsd, 100_000);
  assert.equal(a.realLiqUsd, Math.round(2 * 84 * (0.0001 / 0.0000001) * 100) / 100);
  assert.equal(a.ratioDsReal, Math.round((100_000 / a.realLiqUsd) * 1e4) / 1e4);
  assert.equal(a.layer1Status, "CLEAN");
  assert.equal(a.layer2Status, "CLEAN");
  assert.deepEqual(a.flags, []);
  assert.deepEqual(a.rpcUsed, ["mock_rpc@local"]);
  assert.ok(Number.isFinite(a.auditLatencyMs));
  assert.equal(e.allowBuy, true);
  assert.equal(meta.price, 84 / 190e6);
});

test("auditoría on-chain: getTransaction y getBlock usan maxSupportedTransactionVersion: 1; ventana slot..slot+2; commitment confirmed", async () => {
  const fx = makePoolFixture();
  await auditPumpSwapPool({ rpc: fixtureRpc(fx), poolAddress: POOL_A.pool });
  const txCalls = fx.calls.filter((c) => c.method === "getTransaction" || c.method === "getBlock");
  assert.ok(txCalls.length >= 4);
  for (const c of txCalls) assert.equal(c.params[1].maxSupportedTransactionVersion, 1, c.method);
  assert.deepEqual(fx.calls.filter((c) => c.method === "getBlock").map((c) => c.params[0]), [1000, 1001, 1002]);
  for (const c of fx.calls.filter((c) => c.method === "getMultipleAccounts")) assert.equal(c.params[1].commitment, "confirmed");
});

test("auditoría on-chain: absorción del 99 % en el mismo slot → BLOCKED (SAME_SLOT_ABSORB) y compras fuera de slot+2 no cuentan", async () => {
  const fx = makePoolFixture({ buys: [{ slot: 1001, signer: "Sniper1", tokens: 198e6, sol: 7000 }, { slot: 1003, signer: "Late", tokens: 1e6, sol: 1 }] });
  const { antiRug: a, evaluation: e } = await auditPumpSwapPool({ rpc: fixtureRpc(fx), poolAddress: POOL_A.pool });
  assert.equal(a.sameSlotAbsorbPct, 0.99);
  assert.equal(a.sameSlotSolIn, 7000);
  assert.deepEqual(a.sameSlotBuyers, ["Sniper1"]);
  assert.equal(a.layer2Status, "BLOCKED");
  assert.ok(a.flags.includes(ANTIRUG_FLAGS.absorb));
  assert.equal(e.allowBuy, false);
});

test("auditoría on-chain: comprador que co-firmó el CreateV2 del MINT (tokenCreatorSigners) → BUYER_COSIGNED_CREATE (caso Bpm3: FjUC + 2yEn)", async () => {
  // CreateV2 firmado por FjUC + 2yEn (+ mint); 2yEn compra en el slot de la migración ⇒ true
  const fx = makePoolFixture({ tokenCreators: [UNOFFICIAL, "Insider1"], buys: [{ slot: 1000, signer: "Insider1", tokens: 2e6, sol: 1 }] });
  const { antiRug: a } = await auditPumpSwapPool({ rpc: fixtureRpc(fx), poolAddress: POOL_A.pool });
  assert.deepEqual(a.tokenCreatorSigners, [UNOFFICIAL, "Insider1"]);
  assert.deepEqual(a.creatorSigners, [OFFICIAL], "los firmantes de la creación del POOL son otra cosa");
  assert.equal(a.buyerCosignedCreate, true);
  assert.deepEqual(a.cosignedBy, ["Insider1"]);
  assert.deepEqual(a.flags, [ANTIRUG_FLAGS.cosign]);
  // co-firma por un relayer: el firmante es token creator aunque las fichas vayan a otra billetera
  const fx2 = makePoolFixture({ tokenCreators: [DEV, "Insider1"], buys: [{ slot: 1002, signer: "Relay", cosigner: "Insider1", owner: "Wallet9", tokens: 2e6, sol: 1 }] });
  assert.equal((await auditPumpSwapPool({ rpc: fixtureRpc(fx2), poolAddress: POOL_A.pool })).antiRug.buyerCosignedCreate, true);
  // firmante extra de la creación del POOL que compra, pero NO firmó el create del mint ⇒ false (antes daba true por error)
  const fx3 = makePoolFixture({ extraCreateSigners: ["PoolSigner"], buys: [{ slot: 1000, signer: "PoolSigner", tokens: 2e6, sol: 1 }] });
  const a3 = (await auditPumpSwapPool({ rpc: fixtureRpc(fx3), poolAddress: POOL_A.pool })).antiRug;
  assert.equal(a3.buyerCosignedCreate, false);
  // coin_creator del pool también cuenta
  const fx4 = makePoolFixture({ coinCreator: "2yEnbpmRqgKg9NRVij3pxBqUThvZ3GM2kE2sw4HWK5KS", buys: [{ slot: 1001, signer: "2yEnbpmRqgKg9NRVij3pxBqUThvZ3GM2kE2sw4HWK5KS", tokens: 2e6, sol: 1 }] });
  const a4 = (await auditPumpSwapPool({ rpc: fixtureRpc(fx4), poolAddress: POOL_A.pool })).antiRug;
  assert.equal(a4.poolCoinCreator, "2yEnbpmRqgKg9NRVij3pxBqUThvZ3GM2kE2sw4HWK5KS");
  assert.equal(a4.buyerCosignedCreate, true);
});

test("auditoría on-chain: migrador no oficial + 600 SOL en la ventana → bloquea; con KAIRO_OFFICIAL_MIGRATORS que lo incluye, no", async () => {
  const mk = () => makePoolFixture({ migrator: UNOFFICIAL, buys: [{ slot: 1000, signer: "B1", tokens: 20e6, sol: 600 }] });
  const r1 = await auditPumpSwapPool({ rpc: fixtureRpc(mk()), poolAddress: POOL_A.pool });
  assert.equal(r1.antiRug.migratorIsOfficial, false);
  assert.deepEqual(r1.antiRug.flags, [ANTIRUG_FLAGS.migratorSol]);
  const migrators = getConfig({ KAIRO_OFFICIAL_MIGRATORS: OFFICIAL + "," + UNOFFICIAL }).officialMigrators;
  assert.deepEqual(migrators, [OFFICIAL, UNOFFICIAL]);
  assert.deepEqual(getConfig({}).officialMigrators, ["9C4nRvhhVquCKATjDCx5FKvNS9PNgNqgyWy9AcoDjYv5"]);
  const r2 = await auditPumpSwapPool({ rpc: fixtureRpc(mk()), poolAddress: POOL_A.pool, officialMigrators: migrators });
  assert.equal(r2.antiRug.migratorIsOfficial, true);
  assert.equal(r2.antiRug.layer2Status, "CLEAN");
});

test("auditoría on-chain: curveSweepPct = fichas que tokenCreatorSigners compraron a la bonding curve ÷ suministro total (caso ABR: 793.100.000 / 1e9)", async () => {
  // el creador compra 793,1 M a la curva en su CreateV2 (como FjUC en 62ao…pump); migrador no oficial ⇒ CURVE_SWEEP; absorción baja e independiente
  const fx = makePoolFixture({ migrator: UNOFFICIAL, tokenCreators: [UNOFFICIAL], devBuyTokens: 793.1e6, buys: [{ slot: 1000, signer: "Whale", tokens: 10e6, sol: 100 }] });
  const { antiRug: a } = await auditPumpSwapPool({ rpc: fixtureRpc(fx), poolAddress: POOL_A.pool });
  assert.equal(a.curveSweepPct, 0.7931);
  assert.equal(a.creatorCurveTokens, 793.1e6);
  assert.equal(a.sameSlotAbsorbPct, 0.05);
  assert.notEqual(a.curveSweepPct, a.sameSlotAbsorbPct);
  assert.deepEqual(a.flags, [ANTIRUG_FLAGS.migratorSweep]);
  // compras posteriores del creador a la curva (antes de la migración) también suman; después de la migración no
  const fx2 = makePoolFixture({ migrator: UNOFFICIAL, devBuyTokens: 100e6, devLaterBuys: [{ slot: 950, tokens: 300e6, pre: 100e6 }, { slot: 2000, tokens: 50e6, pre: 400e6 }] });
  const a2 = (await auditPumpSwapPool({ rpc: fixtureRpc(fx2), poolAddress: POOL_A.pool })).antiRug;
  assert.equal(a2.curveSweepPct, 0.4);
  assert.equal(a2.layer2Status, "CLEAN", "0,40 < 0,75 no bloquea");
});

test("independencia: UN solo comprador absorbe >= 80 % en el slot de la migración y el creador NO compró a la curva ⇒ curveSweepPct ≈ 0 y sameSlotAbsorbPct >= 0,80", async () => {
  const fx = makePoolFixture({ migrator: UNOFFICIAL, tokenCreators: [DEV], devBuyTokens: 0, buys: [{ slot: 1000, signer: "Sniper", tokens: 170e6, sol: 300 }] });
  const { antiRug: a } = await auditPumpSwapPool({ rpc: fixtureRpc(fx), poolAddress: POOL_A.pool });
  assert.deepEqual(a.sameSlotBuyers, ["Sniper"]);
  assert.ok(a.sameSlotAbsorbPct >= 0.8, "absorción " + a.sameSlotAbsorbPct);
  assert.equal(a.sameSlotAbsorbPct, 0.85);
  assert.ok(a.curveSweepPct < 0.01, "curveSweepPct " + a.curveSweepPct);
  assert.equal(a.curveSweepPct, 0);
  assert.ok(a.flags.includes(ANTIRUG_FLAGS.absorb));
  assert.ok(!a.flags.includes(ANTIRUG_FLAGS.migratorSweep), "la bandera de barrido ya no es redundante con la de absorción");
  assert.equal(a.buyerCosignedCreate, false);
});

test("sameSlotBuyers: filtra 27HFmP7cc… (micro-compra de sistema en todos los pools), cuentas configuradas y polvo; la absorción no cambia", async () => {
  assert.ok(DEFAULT_IGNORED_BUYERS.includes("27HFmP7ccLadGswvQfvea4o3juLw75cPF4V6jWpHM3MX"));
  const fx = makePoolFixture({ buys: [{ slot: 1000, signer: "27HFmP7ccLadGswvQfvea4o3juLw75cPF4V6jWpHM3MX", tokens: 0.010638, sol: 0.00006 }, { slot: 1000, signer: "Dust", tokens: 0.2, sol: 0.000001 }, { slot: 1001, signer: "Real", tokens: 5e6, sol: 2 }] });
  const { antiRug: a } = await auditPumpSwapPool({ rpc: fixtureRpc(fx), poolAddress: POOL_A.pool });
  assert.deepEqual(a.sameSlotBuyers, ["Real"]);
  assert.deepEqual(a.sameSlotIgnoredBuyers.sort(), ["27HFmP7ccLadGswvQfvea4o3juLw75cPF4V6jWpHM3MX", "Dust"].sort());
  const b = (await auditPumpSwapPool({ rpc: fixtureRpc(fx), poolAddress: POOL_A.pool, ignoredBuyers: [...DEFAULT_IGNORED_BUYERS, "Real"] })).antiRug;
  assert.deepEqual(b.sameSlotBuyers, []);
  assert.deepEqual(getConfig({ KAIRO_IGNORED_BUYERS: "FeeAcc1, FeeAcc2" }).ignoredBuyers, [...DEFAULT_IGNORED_BUYERS, "FeeAcc1", "FeeAcc2"]);
});

test("auditoría: los fallos del RPC durante la auditoría antiRug alimentan el circuit breaker (3 auditorías fallidas ⇒ OPEN/noBuy); el slot saltado no cuenta", async () => {
  let t = 1_000_000;
  const now = () => t;
  const breaker = createRpcCircuitBreaker({ now });
  const down = makePoolFixture({ down: true });
  for (let i = 0; i < 3; i++) { await auditPumpSwapPool({ rpc: fixtureRpc(down), poolAddress: POOL_A.pool, breaker, now }); t += 100; }
  assert.equal(breaker.evaluate(t).state, "OPEN");
  assert.equal(breaker.snapshot(t).noBuy, true);
  const b2 = createRpcCircuitBreaker({ now });
  const okFx = makePoolFixture({ skipped: [1001, 1002] });
  const r = await auditPumpSwapPool({ rpc: fixtureRpc(okFx), poolAddress: POOL_A.pool, breaker: b2, now });
  assert.equal(r.antiRug.layer2Status, "CLEAN");
  assert.equal(b2.snapshot(t).consecutiveFailures, 0, "-32007 (slot saltado) no es fallo del RPC");
  const aud = createAntiRugAuditor({ rpc: fixtureRpc(makePoolFixture({ down: true })), breaker: b2, now });
  for (let i = 0; i < 3; i++) await aud.audit(goodCandidate());
  assert.equal(b2.evaluate(t).state, "OPEN", "el auditor del worker pasa el breaker a la auditoría");
});

test("bonding curve: se detecta en la tx de migración (cuenta del mint que queda en 0, dueño ≠ pool) solo si participa pump.fun", () => {
  const keys = [{ pubkey: "Mig", signer: true }, { pubkey: PUMPFUN_PROGRAM_ID, signer: false }, { pubkey: "CurveAta", signer: false }, { pubkey: "PoolVault", signer: false }];
  const bal = (i, owner, amount) => ({ accountIndex: i, mint: "M", owner, uiTokenAmount: { amount: String(amount), decimals: 6 } });
  const tx = { transaction: { message: { accountKeys: keys } }, meta: { preTokenBalances: [bal(2, "Curve", 206_900_000_000_000)], postTokenBalances: [bal(2, "Curve", 0), bal(3, "Pool", 206_900_000_000_000)] } };
  assert.deepEqual(findBondingCurveInMigration(tx, { mint: "M", poolAddress: "Pool" }), { curve: "Curve", curveTokenAccount: "CurveAta", tokensAtMigration: 206_900_000 });
  const noPump = { ...tx, transaction: { message: { accountKeys: keys.filter((k) => k.pubkey !== PUMPFUN_PROGRAM_ID) } } };
  assert.equal(findBondingCurveInMigration(noPump, { mint: "M", poolAddress: "Pool" }), null);
});

test("auditoría on-chain: top1 holder 51 % (sin la bóveda) → TOP1_HOLDER", async () => {
  const fx = makePoolFixture({ top: [{ address: POOL_A.tv, ui: 190e6 }, { address: "Whale", ui: 510e6 }] });
  const { antiRug: a } = await auditPumpSwapPool({ rpc: fixtureRpc(fx), poolAddress: POOL_A.pool });
  assert.equal(a.top1HolderPct, 0.51);
  assert.deepEqual(a.flags, [ANTIRUG_FLAGS.top1]);
});

test("auditoría on-chain: slot saltado en la ventana (-32007) no es error", async () => {
  const fx = makePoolFixture({ skipped: [1001] });
  const { antiRug: a } = await auditPumpSwapPool({ rpc: fixtureRpc(fx), poolAddress: POOL_A.pool });
  assert.equal(a.layer2Status, "CLEAN");
});

test("RPC caído ⇒ NO compra: la auditoría queda UNVERIFIED, allowBuy=false y retryable=true (también vía createSolanaRpc real)", async () => {
  const fx = makePoolFixture({ down: true });
  const r = await auditPumpSwapPool({ rpc: fixtureRpc(fx), poolAddress: POOL_A.pool, candidate: goodCandidate(), acceleration: 5 });
  assert.equal(r.antiRug.layer2Status, "UNVERIFIED");
  assert.equal(r.evaluation.allowBuy, false);
  assert.equal(r.evaluation.retryable, true);
  assert.match(r.antiRug.rpcError, /503/);
  const fx2 = makePoolFixture({ down: true });
  const rpc = createSolanaRpc({ ...rpcConfigFromEnv({ HELIUS_API_KEY: "HKEY-NEVER-LOG" }), fetchImpl: fixtureFetch(fx2) });
  const r2 = await auditPumpSwapPool({ rpc, poolAddress: POOL_A.pool });
  assert.equal(r2.evaluation.allowBuy, false);
  assert.equal(r2.antiRug.layer2Status, "UNVERIFIED");
  assert.ok(!JSON.stringify(r2).includes("HKEY-NEVER-LOG"), "la API key no aparece en antiRug");
  // a mitad de la auditoría (getBlock falla) también es UNVERIFIED
  const fx3 = makePoolFixture();
  const rpc3 = fixtureRpc(fx3);
  const orig = fx3.handler;
  fx3.handler = (m, p) => { if (m === "getBlock") throw Object.assign(new Error("HTTP 500"), { http: 500 }); return orig(m, p); };
  const r3 = await auditPumpSwapPool({ rpc: rpc3, poolAddress: POOL_A.pool });
  assert.equal(r3.antiRug.layer2Status, "UNVERIFIED");
  assert.equal(r3.evaluation.allowBuy, false);
});

test("auditoría on-chain: latencia > 8 s → UNVERIFIED y se corta (no compra)", async () => {
  const fx = makePoolFixture();
  let t = 0;
  const now = () => (t += 1500);
  const r = await auditPumpSwapPool({ rpc: fixtureRpc(fx), poolAddress: POOL_A.pool, now });
  assert.ok(r.antiRug.auditLatencyMs > 8000);
  assert.equal(r.antiRug.layer2Status, "UNVERIFIED");
  assert.ok(r.antiRug.flags.includes(ANTIRUG_FLAGS.latency));
  assert.equal(r.evaluation.allowBuy, false);
});

test("auditor: caché por poolAddress (no repite RPC) y re-evalúa accel; UNVERIFIED no se cachea", async () => {
  const fx = makePoolFixture();
  const auditor = createAntiRugAuditor({ rpc: fixtureRpc(fx) });
  const a1 = await auditor.audit(goodCandidate(), { acceleration: 5 });
  const n = fx.calls.length;
  const a2 = await auditor.audit(goodCandidate(), { acceleration: 12.5 });
  assert.equal(fx.calls.length, n, "segunda auditoría desde caché");
  assert.equal(a2.cached, true);
  assert.equal(a1.evaluation.allowBuy, true);
  assert.equal(a2.evaluation.layer1Status, "BLOCKED");
  const fxd = makePoolFixture({ down: true });
  const aud2 = createAntiRugAuditor({ rpc: fixtureRpc(fxd) });
  await aud2.audit(goodCandidate());
  assert.equal(aud2.cache.size, 0);
  fxd.f.down = false;
  const ok = await aud2.audit(goodCandidate());
  assert.equal(ok.evaluation.allowBuy, true, "reintento tras recuperar el RPC");
});

// ───────── 1) + 5) persistencia, rechazados, seguimiento 15 m / 24 h y sombra
test("ticks: campos exactos { tradeId, tsMs, price, poolSol, source, stale }", () => {
  const t = poolTrade(1);
  const ok = buildTick(t, { price: 1.01, poolSol: 85, source: "poll", rpcUsed: "helius@mainnet.helius-rpc.com" }, { tsMs: 5 });
  assert.deepEqual(Object.keys(ok).slice(0, 6), ["tradeId", "tsMs", "price", "poolSol", "source", "stale"]);
  assert.deepEqual([ok.tradeId, ok.tsMs, ok.price, ok.poolSol, ok.source, ok.stale], [t.id, 5, 1.01, 85, "poll", false]);
  const fb = buildTick(t, { price: 1.02, poolSol: 85, source: "fallback" }, { tsMs: 6 });
  assert.equal(fb.source, "fallback");
  const st = buildTick(t, null, { tsMs: 7, error: "HTTP 503" });
  assert.equal(st.stale, true);
  assert.equal(st.price, t.lastPrice);
  assert.equal(st.error, "HTTP 503");
});

test("rechazados: rejects.jsonl append-only con reason, valores y poolAddress; deduplicado 24 h; shadow-tracker.json sobrevive reinicios", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-rej-"));
  const rejectsFile = path.join(dir, "rejects.jsonl"), shadowFile = path.join(dir, "shadow-tracker.json");
  let t = 1_000_000;
  const store = createRejectsStore({ rejectsFile, shadowFile, now: () => t });
  const rec = { reasons: ["LIQUIDITY_BELOW_MIN"], contract: POOL_A.mint, symbol: "ABR", chainId: "solana", poolAddress: POOL_A.pool, alertPrice: 0.0001, values: { liquidityUsd: 50_000, acceleration: 5 } };
  const line = store.recordReject(rec);
  assert.equal(line.reason, "LIQUIDITY_BELOW_MIN");
  assert.equal(line.poolAddress, POOL_A.pool);
  assert.equal(line.values.liquidityUsd, 50_000);
  assert.equal(line.followup15mDueMs, t + 15 * MIN);
  assert.equal(line.followup24hDueMs, t + 24 * H);
  assert.equal(store.recordReject(rec), null, "duplicado en 24 h");
  const lines = fs.readFileSync(rejectsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].type, "REJECT");
  const re = createRejectsStore({ rejectsFile, shadowFile, now: () => t });
  assert.equal(re.summary().rejectsCount, 1);
  assert.equal(re.summary().pendingFollowups, 2);
});

test("seguimiento: precio a +15 min y +24 h con % vs refPrice, eventos FOLLOWUP en rejects.jsonl y medias por bandera", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-fu-"));
  const rejectsFile = path.join(dir, "rejects.jsonl"), shadowFile = path.join(dir, "shadow-tracker.json");
  let t = 0;
  const store = createRejectsStore({ rejectsFile, shadowFile, now: () => t });
  const r = store.recordReject({ reasons: ["ACCEL_CAPPED_12X"], contract: POOL_A.mint, chainId: "solana", poolAddress: POOL_A.pool, alertPrice: 2 });
  assert.equal(store.dueFollowups(t = 15 * MIN - 1).length, 0);
  const due = store.dueFollowups(t = 15 * MIN);
  assert.deepEqual(due.map((d) => d.horizon), ["15m"]);
  assert.equal(store.applyFollowup(r.id, "15m", 2.5).returnPct, 25);
  assert.equal(store.dueFollowups(t = 24 * H - 1).length, 0);
  assert.deepEqual(store.dueFollowups(t = 24 * H).map((d) => d.horizon), ["24h"]);
  assert.equal(store.applyFollowup(r.id, "24h", 1).returnPct, -50);
  const s = store.summary();
  assert.equal(s.pendingFollowups, 0);
  assert.equal(s.flagStats.ACCEL_CAPPED_12X.avgReturn15mPct, 25);
  assert.equal(s.flagStats.ACCEL_CAPPED_12X.avgReturn24hPct, -50);
  const evs = fs.readFileSync(rejectsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(evs.map((e) => e.type + ":" + (e.horizon ?? "")), ["REJECT:", "FOLLOWUP:15m", "FOLLOWUP:24h"]);
  assert.equal(evs[1].poolAddress, POOL_A.pool);
});

test("compra sombra: bloqueada por antiRug se compra en papel con shadow:true y flags, se cierra con las mismas reglas y alimenta el costo por bandera (fuera del libro)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-sh-"));
  const rejectsFile = path.join(dir, "rejects.jsonl"), shadowFile = path.join(dir, "shadow-tracker.json");
  const store = createRejectsStore({ rejectsFile, shadowFile });
  const mk = (id, flags) => { const t = poolTrade(1); t.id = "shadow-" + id; t.shadow = true; t.flags = flags; t.poolAddress = "Pool" + id; return t; };
  const win = mk("w", [ANTIRUG_FLAGS.absorb]);
  const loss = mk("l", [ANTIRUG_FLAGS.absorb, ANTIRUG_FLAGS.migratorSol]);
  store.addShadow(win); store.addShadow(loss);
  assert.equal(store.summary().shadowOpenCount, 2);
  assert.equal(store.hasShadowForPool("Poolw"), true);
  // misma lógica de salida que el libro principal: trailing y stop −8 %
  await evaluateExit(win, { nowMs: NOON + 60_000, fetchDirectPoolPrice: async () => ({ price: 1.5, poolSol: 1, source: "poll" }) });
  await evaluateExit(win, { nowMs: NOON + 120_000, fetchDirectPoolPrice: async () => ({ price: 1.3, poolSol: 1, source: "poll" }) });
  assert.equal(win.exitReason, EXIT_REASONS.trailing);
  store.onShadowClosed(win);
  await evaluateExit(loss, { nowMs: NOON + 60_000, fetchDirectPoolPrice: async () => ({ price: 0.9, poolSol: 1, source: "poll" }) });
  assert.equal(loss.exitReason, EXIT_REASONS.stop);
  store.onShadowClosed(loss);
  const s = store.summary();
  assert.equal(s.shadowOpenCount, 0);
  assert.equal(s.shadowClosedCount, 2);
  const abs = s.flagStats[ANTIRUG_FLAGS.absorb];
  assert.equal(abs.shadowClosed, 2);
  assert.equal(abs.shadowWins, 1);
  assert.equal(abs.shadowLosses, 1);
  assert.equal(abs.shadowPnlUsdTotal, Math.round((win.resultUsd + loss.resultUsd) * 1e4) / 1e4);
  assert.equal(abs.interpretation, win.resultUsd + loss.resultUsd > 0 ? "opportunity_cost" : "loss_avoided");
  assert.equal(s.flagStats[ANTIRUG_FLAGS.migratorSol].interpretation, "loss_avoided");
  const types = fs.readFileSync(rejectsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l).type);
  assert.deepEqual(types, ["SHADOW_OPEN", "SHADOW_OPEN", "SHADOW_CLOSE", "SHADOW_CLOSE"]);
  const reloaded = JSON.parse(fs.readFileSync(shadowFile, "utf8"));
  assert.equal(reloaded.shadows.length, 2);
  assert.ok(reloaded.shadows.every((x) => x.shadow === true));
});

test("configuración: archivos en KAIRO_DATA_DIR, variables de ruta y franja de no compra configurable", () => {
  const c = getConfig({ KAIRO_DATA_DIR: "/app/data" });
  assert.equal(c.bookFile, "/app/data/trades.json");
  assert.equal(c.rejectsFile, "/app/data/rejects.jsonl");
  assert.equal(c.ticksFile, "/app/data/ticks.jsonl");
  assert.equal(c.shadowFile, "/app/data/shadow-tracker.json");
  assert.equal(c.exitPollMs, 2000);
  assert.equal(c.blindExitMs, 10000);
  assert.equal(c.cbFailThreshold, 3);
  assert.equal(c.cbStaleMs, 6000);
  assert.equal(c.cbRecoveryMs, 60000);
  assert.equal(RULES.stopLossRatio, 0.92);
  assert.equal(getConfig({ KAIRO_REJECTS_FILE: "/tmp/r.jsonl" }).rejectsFile, "/tmp/r.jsonl");
  const off = rulesFromEnv({ KAIRO_NO_BUY_START_HOUR: "24", KAIRO_NO_BUY_END_HOUR: "0" });
  for (let h = 0; h < 24; h++) assert.equal(isNoBuyWindow(Date.UTC(2026, 11, 3, h), off), false);
  assert.equal(isNoBuyWindow(Date.UTC(2026, 11, 4, 1), RULES), true, "por defecto 18:00–06:00 sigue activa");
});

// ───────── integración: kairo.js real contra un servidor local que simula DexScreener + RPC de Solana
function startMockServer(fx, { mint, pool, symbol }) {
  const state = { rpcDown: false, rpcCalls: 0, dsCalls: 0 };
  const server = http.createServer((req, res) => {
    const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(typeof obj === "string" ? obj : JSON.stringify(obj)); };
    if (req.url.startsWith("/rpc")) {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        state.rpcCalls++;
        if (state.rpcDown) return send(503, "down");
        const b = JSON.parse(body);
        try { send(200, { jsonrpc: "2.0", id: b.id, result: fx.handler(b.method, b.params) }); }
        catch (e) { send(200, { jsonrpc: "2.0", id: b.id, error: { code: e.rpcCode ?? -32000, message: e.message } }); }
      });
      return;
    }
    state.dsCalls++;
    if (req.url.startsWith("/ds/token-profiles/latest/v1")) return send(200, [{ chainId: "solana", tokenAddress: mint }]);
    if (req.url.startsWith("/ds/token-boosts/latest/v1")) return send(200, []);
    if (req.url.startsWith("/ds/tokens/v1/solana/")) {
      return send(200, [{
        chainId: "solana", dexId: "pumpswap", pairAddress: pool, baseToken: { address: mint, symbol }, quoteToken: { address: WSOL_MINT, symbol: "SOL" },
        priceUsd: "0.0001", priceNative: "0.0000001", liquidity: { usd: 100000, base: 190000000, quote: 84 }, volume: { m5: 500, h1: 1200 },
        priceChange: { m5: 5, h1: 20 }, txns: { m5: { buys: 20, sells: 5 } }, fdv: 100000, pairCreatedAt: Date.now() - 3 * H,
      }]);
    }
    if (req.url.startsWith("/gecko/")) return send(200, { data: [] });
    send(404, {});
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, state, port: server.address().port })));
}
const freePort = () => new Promise((r) => { const s = http.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
async function waitFor(fn, timeoutMs = 20000, stepMs = 100) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, stepMs)); }
  throw new Error("timeout esperando condición");
}
const readJsonl = (f) => { try { return fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
function workerEnv(dir, mockPort, healthPort, extra = {}) {
  return {
    ...process.env, KAIRO_DATA_DIR: dir, KAIRO_MODE: "paper", KAIRO_HEALTH_PORT: String(healthPort), KAIRO_HEARTBEAT_MS: "200",
    KAIRO_SCAN_INTERVAL_MS: "300", KAIRO_EXIT_POLL_MS: "200", KAIRO_NO_BUY_START_HOUR: "24", KAIRO_NO_BUY_END_HOUR: "0",
    KAIRO_DEXSCREENER_API: "http://127.0.0.1:" + mockPort + "/ds", KAIRO_GECKO_API: "http://127.0.0.1:" + mockPort + "/gecko",
    FALLBACK_RPC_URL: "http://127.0.0.1:" + mockPort + "/rpc", KAIRO_SOLANA_RPC_URL: "", HELIUS_RPC_URL: "", HELIUS_API_KEY: "", HELIUS_WS_URL: "",
    KAIRO_ENV_FILE: path.join(dir, "no-existe.env"), TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", KAIRO_OFFLINE: "", ...extra,
  };
}
async function stopProc(p) { if (p.exitCode !== null) return; p.kill("SIGTERM"); await new Promise((r) => { p.once("exit", r); setTimeout(r, 5000); }); }
const health = async (port) => { try { const r = await fetch("http://127.0.0.1:" + port + "/health"); return r.status === 200 ? r.json() : null; } catch { return null; } };

test("integración: pool limpio → compra en papel con trade.antiRug completo, ticks on-chain cada ciclo; RPC cae → breaker OPEN/noBuy y RPC_BLIND_EXIT", { timeout: 90000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-int-a-"));
  const fx = makePoolFixture();
  const { server, state, port } = await startMockServer(fx, { mint: POOL_A.mint, pool: POOL_A.pool, symbol: "ABR" });
  const hp = await freePort();
  const sup = spawn(process.execPath, [KAIRO], { env: workerEnv(dir, port, hp, { KAIRO_BLIND_EXIT_MS: "1500", KAIRO_BLIND_MAX_WAIT_MS: "1500" }), stdio: "ignore" });
  try {
    const book = await waitFor(() => { const b = readJson(path.join(dir, "trades.json")); return b?.trades?.length ? b : null; });
    const t = book.trades[0];
    assert.equal(t.mode, "paper");
    assert.equal(t.status, "open");
    assert.equal(t.priceUnit, "SOL_PER_TOKEN");
    assert.equal(t.entryPrice, 84 / 190e6);
    for (const k of BRIAN_ANTIRUG_FIELDS) assert.ok(k in t.antiRug, "trade.antiRug sin " + k);
    assert.equal(t.antiRug.layer2Status, "CLEAN");
    assert.equal(t.antiRug.migratorIsOfficial, true);
    const ticks = await waitFor(() => { const l = readJsonl(path.join(dir, "ticks.jsonl")).filter((x) => !x.stale); return l.length >= 3 ? l : null; });
    assert.equal(ticks[0].tradeId, t.id);
    assert.equal(ticks[0].price, 84 / 190e6);
    assert.equal(ticks[0].poolSol, 84);
    assert.equal(ticks[0].source, "poll");
    const h1 = await waitFor(() => health(hp));
    assert.equal(h1.mode, "paper");
    assert.equal(h1.rpc.circuitBreaker.state, "CLOSED");
    state.rpcDown = true;
    const h2 = await waitFor(async () => { const h = await health(hp); return h?.rpc?.circuitBreaker?.state === "OPEN" ? h : null; });
    assert.equal(h2.noBuy, true);
    assert.equal(h2.rpcDegraded, true);
    const closed = await waitFor(() => { const b = readJson(path.join(dir, "trades.json")); return b?.trades?.[0]?.status === "closed" ? b.trades[0] : null; });
    assert.equal(closed.exitReason, "RPC_BLIND_EXIT");
    assert.ok(closed.exitDetails.lastValidPriceAgeMs > 1500);
    assert.equal(closed.exitPriceEstimated, true, "el RPC nunca volvió: precio de salida marcado como estimado");
    assert.equal(closed.exitPriceSource, "estimated_last_known");
    assert.equal(t.executionControl.basis, "realLiqUsd");
    assert.equal(t.executionControl.realLiqSource, "onchain_pool");
    assert.ok(t.executionControl.realLiqUsd >= 100_000);
    assert.ok(readJsonl(path.join(dir, "ticks.jsonl")).some((x) => x.stale === true && x.tradeId === t.id));
  } finally { await stopProc(sup); server.close(); }
});

test("integración: RPC caído desde el arranque ⇒ NO compra (fail-closed), rechazo reintentable en rejects.jsonl y libro vacío", { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-int-b-"));
  const fx = makePoolFixture();
  const { server, state, port } = await startMockServer(fx, { mint: POOL_A.mint, pool: POOL_A.pool, symbol: "ABR" });
  state.rpcDown = true;
  const hp = await freePort();
  const sup = spawn(process.execPath, [KAIRO], { env: workerEnv(dir, port, hp), stdio: "ignore" });
  try {
    const rej = await waitFor(() => readJsonl(path.join(dir, "rejects.jsonl")).find((x) => x.type === "REJECT" && [REJECT_REASONS.unverified, REJECT_REASONS.rpcDegraded].includes(x.reason)));
    assert.equal(rej.retryable, true);
    assert.equal(rej.poolAddress, POOL_A.pool);
    const h = await waitFor(async () => { const x = await health(hp); return x && x.scanCycles >= 5 && x.noBuy ? x : null; });
    assert.equal(h.openCount, 0);
    assert.equal(readJson(path.join(dir, "trades.json")).trades.length, 0, "ni una compra con el RPC caído");
    // vuelve el RPC: tras 60 s sanos se podría comprar; aquí basta con comprobar que el breaker pasa a HALF_OPEN (sigue sin comprar)
    state.rpcDown = false;
    const h2 = await waitFor(async () => { const x = await health(hp); return x?.rpc?.circuitBreaker?.state === "HALF_OPEN" ? x : null; });
    assert.equal(h2.noBuy, true);
    assert.equal(readJson(path.join(dir, "trades.json")).trades.length, 0);
  } finally { await stopProc(sup); server.close(); }
});

test("integración: pool con absorción del 99 % → BLOCKED, sin compra real, compra SOMBRA con shadow:true y flags, ticks de la sombra", { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-int-c-"));
  const fx = makePoolFixture({ ...POOL_B, poolTokensUi: 2e6, poolSolUi: 8000, top: [{ address: POOL_B.tv, ui: 2e6 }, { address: "H", ui: 10e6 }], buys: [{ slot: 1000, signer: "Sniper", tokens: 198e6, sol: 7900 }] });
  const { server, port } = await startMockServer(fx, { mint: POOL_B.mint, pool: POOL_B.pool, symbol: "BPM" });
  const hp = await freePort();
  const sup = spawn(process.execPath, [KAIRO], { env: workerEnv(dir, port, hp), stdio: "ignore" });
  try {
    const sh = await waitFor(() => readJson(path.join(dir, "shadow-tracker.json"))?.shadows?.[0]);
    assert.equal(sh.shadow, true);
    assert.ok(sh.flags.includes(ANTIRUG_FLAGS.absorb));
    assert.equal(sh.antiRug.layer2Status, "BLOCKED");
    assert.equal(sh.antiRug.sameSlotAbsorbPct, 0.99);
    const evs = readJsonl(path.join(dir, "rejects.jsonl"));
    assert.ok(evs.some((x) => x.type === "REJECT" && x.reason === REJECT_REASONS.blocked && x.flags.includes(ANTIRUG_FLAGS.absorb)));
    assert.ok(evs.some((x) => x.type === "SHADOW_OPEN" && x.shadow === true));
    await waitFor(() => readJsonl(path.join(dir, "ticks.jsonl")).some((x) => x.shadow === true && x.tradeId === sh.id && x.stale === false));
    const h = await waitFor(async () => { const x = await health(hp); return x?.shadowOpenCount === 1 ? x : null; });
    assert.ok(h.flagStats[ANTIRUG_FLAGS.absorb].shadowOpened >= 1);
    assert.equal(h.openCount, 0);
    assert.equal(readJson(path.join(dir, "trades.json")).trades.length, 0, "la sombra no entra en el libro principal");
  } finally { await stopProc(sup); server.close(); }
});

test("integración (offline): /health expone RPC redactado, circuit breaker, contadores de rechazos/sombra y crea rejects.jsonl, ticks.jsonl y shadow-tracker.json; la API key nunca sale", { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-int-d-"));
  const hp = await freePort();
  const KEY = "helius-key-THAT-MUST-NOT-LEAK";
  const env = workerEnv(dir, 1, hp, { KAIRO_OFFLINE: "1", HELIUS_API_KEY: KEY, HELIUS_WS_URL: "wss://mainnet.helius-rpc.com/?api-key=" + KEY, FALLBACK_RPC_URL: "" });
  const sup = spawn(process.execPath, [KAIRO], { env, stdio: "ignore" });
  try {
    const res = await waitFor(async () => { try { const r = await fetch("http://127.0.0.1:" + hp + "/health"); return r.status === 200 ? r : null; } catch { return null; } });
    const text = await res.text();
    assert.ok(!text.includes(KEY), "la API key no aparece en /health");
    const h = JSON.parse(text);
    assert.equal(h.mode, "paper");
    assert.equal(h.rpc.primary, "helius@mainnet.helius-rpc.com");
    assert.equal(h.rpc.fallback, "public_rpc@api.mainnet-beta.solana.com");
    assert.equal(h.rpc.heliusConfigured, true);
    assert.equal(h.rpc.wsConfigured, true);
    assert.equal(h.rpc.timeoutMs, 1500);
    assert.equal(h.rpc.circuitBreaker.state, "CLOSED");
    assert.equal(h.noBuy, false);
    assert.equal(h.antiRug.failClosed, true);
    assert.equal(h.stopLoss.stopPct, -8);
    assert.equal(h.stopLoss.pollMs, 2000 === Number(env.KAIRO_EXIT_POLL_MS) ? 2000 : 200);
    for (const k of ["rejectsCount", "shadowOpenCount", "shadowClosedCount", "pendingFollowups", "flagStats"]) assert.ok(k in h, "falta " + k);
    assert.equal(h.rejectsCount, 0);
    for (const f of ["trades.json", "rejects.jsonl", "ticks.jsonl", "shadow-tracker.json", "heartbeat.json"]) assert.ok(fs.existsSync(path.join(dir, f)), "falta " + f);
    await waitFor(() => fs.readFileSync(path.join(dir, "kairo.log"), "utf8").includes("RPC Solana: primario"));
    const log = fs.readFileSync(path.join(dir, "kairo.log"), "utf8");
    assert.ok(!log.includes(KEY), "la API key no aparece en kairo.log");
    assert.match(log, /helius@mainnet\.helius-rpc\.com/);
    assert.ok(!fs.readFileSync(path.join(dir, "heartbeat.json"), "utf8").includes(KEY));
  } finally { await stopProc(sup); }
});


// ───────── Corrección 2 (Brian): ticks.jsonl real, /health (lastTickAt, openPositions, tickStall) y WebSocket
test("ticks.jsonl (archivo real): 5 lecturas cada 2 s de una posición SOMBRA ⇒ 5 líneas completas con shadow:true; sobreviven a un reinicio y lastTickAt/contador se restauran", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-ticks-"));
  const ticksFile = path.join(dir, "ticks.jsonl");
  const fx = makePoolFixture();
  let clock = NOON;
  const reader = createPoolPriceReader({ rpc: fixtureRpc(fx), now: () => clock });
  const tickLog = createTickLog({ ticksFile, now: () => clock });
  assert.equal(tickLog.state().lastTickAt, null, "sin archivo todavía no hay lastTickAt");
  const sh = poolTrade(); sh.id = "shadow-t1"; sh.shadow = true;
  const sols = [84, 84.5, 85, 84.2, 83.9];
  for (let i = 0; i < 5; i++) {
    clock = NOON + (i + 1) * 2000; // una lectura cada 2 s (reloj controlado)
    fx.f.poolSolUi = sols[i];
    await evaluateExit(sh, { nowMs: clock, blindExitMs: 10000, fetchDirectPoolPrice: async (t) => { const r = await reader.read(t.poolAddress); tickLog.write(buildTick(t, r, { tsMs: r.tsMs })); return r; } });
  }
  const raw = fs.readFileSync(ticksFile, "utf8");
  const lines = raw.trim().split("\n");
  assert.equal(lines.length, 5, "exactamente 5 líneas");
  const ticks = lines.map((l) => JSON.parse(l));
  ticks.forEach((k, i) => {
    for (const f of ["tradeId", "tsMs", "price", "poolSol", "source", "stale", "rpcUsed"]) assert.ok(f in k, "línea " + i + " sin " + f);
    assert.equal(k.tradeId, "shadow-t1");
    assert.equal(k.shadow, true);
    assert.equal(k.stale, false);
    assert.ok(["poll", "ws", "fallback"].includes(k.source) && k.source === "poll", "nunca DexScreener");
    assert.equal(k.rpcUsed, "mock_rpc@local");
    assert.equal(k.tsMs, NOON + (i + 1) * 2000);
    assert.equal(k.poolSol, sols[i]);
    assert.ok(Math.abs(k.price - sols[i] / 190e6) < 1e-18);
    if (i) { const d = k.tsMs - ticks[i - 1].tsMs; assert.ok(d >= 1000 && d <= 3000, "intervalo 2 s ± 1 s"); }
  });
  assert.equal(sh.lastPrice, ticks[4].price, "el último tick es coherente con el precio de la posición");
  assert.equal(tickLog.state().ticksWritten, 5);
  // reinicio: nueva instancia sobre el mismo directorio de datos
  const again = createTickLog({ ticksFile });
  const st = again.state();
  assert.equal(fs.readFileSync(ticksFile, "utf8"), raw, "las 5 líneas sobreviven intactas");
  assert.equal(st.lastTickAtMs, NOON + 10_000);
  assert.ok(typeof st.lastTickAt === "string" && st.lastTickAt.endsWith("-05:00"));
  assert.equal(st.ticksInFile, 5);
  assert.equal(st.ticksWritten, 0);
  assert.equal(st.restoredFromFile, true);
  // /health tras el reinicio con la sombra abierta: atasco solo con > 6 s sin tick
  const ok = computeTickHealth({ paper: [], shadow: [sh], tickLog: again, nowMs: NOON + 16_000, stallMs: 6000 });
  assert.deepEqual(ok.openPositions, { paper: 0, shadow: 1, total: 1 });
  assert.equal(ok.tickStall, false, "6 s exactos todavía no");
  const bad = computeTickHealth({ paper: [], shadow: [sh], tickLog: again, nowMs: NOON + 16_001, stallMs: 6000 });
  assert.equal(bad.tickStall, true);
  assert.deepEqual(bad.tickStalledTradeIds, ["shadow-t1"]);
  assert.equal(bad.lastTickAtMs, NOON + 10_000);
  assert.equal(computeTickHealth({ paper: [], shadow: [], tickLog: again, nowMs: NOON + 99_000 }).tickStall, false, "sin posiciones no hay atasco");
});

test("tickStall: posición abierta sin ningún tick > 6 s desde su apertura ⇒ true; alerta (log + Telegram simulado) con cooldown y aviso de recuperación", () => {
  const p = { id: "p1", entryTimeMs: 1000 };
  assert.equal(computeTickHealth({ paper: [p], lastTickAtMs: null, nowMs: 7000, stallMs: 6000 }).tickStall, false);
  const h = computeTickHealth({ paper: [p], lastTickAtMs: null, nowMs: 7001, stallMs: 6000 });
  assert.equal(h.tickStall, true);
  assert.equal(h.lastTickAt, null);
  let t = 0;
  const logs = [], sent = [];
  const al = createTickStallAlerter({ log: { warn: (m) => logs.push(["warn", m]), info: (m) => logs.push(["info", m]) }, notify: async (x) => { sent.push(x); return { ok: true }; }, now: () => t, cooldownMs: 60_000 });
  al.check(h); al.check(h);
  assert.equal(sent.length, 1, "no spamea");
  assert.ok(sent[0].includes("TICK_STALL") && logs[0][0] === "warn" && logs[0][1].includes("TICK_STALL"));
  t = 60_000; al.check(h);
  assert.equal(sent.length, 2, "repite tras el cooldown");
  al.check({ ...h, tickStall: false });
  assert.ok(logs.at(-1)[1].includes("resuelto"));
  const silent = createTickStallAlerter({ log: null, notify: () => { throw new Error("sin token"); } });
  assert.doesNotThrow(() => silent.check(h), "tolerante a Telegram sin configurar");
});

test("integración: /health expone lastTickAt (recuperado de ticks.jsonl), openPositions {paper, shadow, total}, tickStall:true con log TICK_STALL y aviso por Telegram (simulado), y followupsDroppedOverCap", { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-int-e-"));
  const paper = poolTrade(); paper.entryTimeMs = Date.now() - 60_000;
  const book = emptyBook(); book.trades.push(paper);
  saveBook(path.join(dir, "trades.json"), book);
  const store = createRejectsStore({ rejectsFile: path.join(dir, "rejects.jsonl"), shadowFile: path.join(dir, "shadow-tracker.json") });
  const sh = poolTrade(); sh.id = "shadow-x"; sh.shadow = true; sh.poolAddress = "PoolShadow"; sh.entryTimeMs = Date.now() - 60_000;
  store.addShadow(sh);
  const oldTs = Date.now() - 120_000;
  fs.writeFileSync(path.join(dir, "ticks.jsonl"), [{ tradeId: paper.id, tsMs: oldTs - 2000, price: 1, poolSol: 84, source: "poll", stale: false, shadow: false, rpcUsed: "x" }, { tradeId: sh.id, tsMs: oldTs, price: 1, poolSol: 84, source: "ws", stale: false, shadow: true, rpcUsed: "x" }].map((x) => JSON.stringify(x)).join("\n") + "\n");
  const tg = [];
  const tgServer = http.createServer((req, res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { tg.push({ url: req.url, body: JSON.parse(b || "{}") }); res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true })); }); });
  await new Promise((r) => tgServer.listen(0, "127.0.0.1", r));
  const hp = await freePort();
  const env = workerEnv(dir, 1, hp, { KAIRO_OFFLINE: "1", KAIRO_TICK_STALL_MS: "500", TELEGRAM_BOT_TOKEN: "123:TESTTOKEN", TELEGRAM_CHAT_ID: "42", KAIRO_TELEGRAM_API_BASE: "http://127.0.0.1:" + tgServer.address().port });
  const sup = spawn(process.execPath, [KAIRO], { env, stdio: "ignore" });
  try {
    const h = await waitFor(async () => { const x = await health(hp); return x?.tickStall === true ? x : null; });
    assert.deepEqual(h.openPositions, { paper: 1, shadow: 1, total: 2 });
    assert.equal(h.lastTickAtMs, oldTs, "lastTickAt recuperado de la última línea de ticks.jsonl");
    assert.ok(h.lastTickAt.endsWith("-05:00"));
    assert.ok(h.tickStalledTradeIds.includes(paper.id) && h.tickStalledTradeIds.includes(sh.id));
    assert.equal(h.persistence.ticksInFile, 2);
    assert.equal(h.persistence.ticksRestoredFromFile, true);
    assert.ok("followupsDroppedOverCap" in h, "followupsDroppedOverCap en /health");
    assert.equal(h.followupsDroppedOverCap, 0);
    assert.equal(h.openPositionsDetail.length, 2);
    const msg = await waitFor(() => tg.find((m) => String(m.body.text).includes("TICK_STALL")));
    assert.ok(msg.url.endsWith("/sendMessage"));
    assert.equal(msg.body.chat_id, "42");
    await waitFor(() => fs.existsSync(path.join(dir, "kairo.log")) && fs.readFileSync(path.join(dir, "kairo.log"), "utf8").includes("TICK_STALL"));
    const ticksAfter = fs.readFileSync(path.join(dir, "ticks.jsonl"), "utf8").trim().split("\n");
    assert.equal(ticksAfter.length, 2, "el reinicio no toca ticks.jsonl");
  } finally { await stopProc(sup); tgServer.close(); }
});

class FakeWS {
  static instances = [];
  constructor(url) { this.url = url; this.sent = []; this.readyState = 0; FakeWS.instances.push(this); setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 0); }
  send(d) { this.sent.push(JSON.parse(d)); }
  close() { this.readyState = 3; this.onclose?.({ code: 1000 }); }
  reply(obj) { this.onmessage?.({ data: JSON.stringify(obj) }); }
}
const tickWait = (ms = 5) => new Promise((r) => setTimeout(r, ms));

test("WebSocket: accountSubscribe a tokenVault/solVault; con suscripción viva el precio llega por WS (source \"ws\", ticks ws) y cae limpio a \"poll\" al cortarse; reconecta y re-suscribe", async () => {
  FakeWS.instances = [];
  const fx = makePoolFixture();
  let clock = NOON;
  const ws = createVaultWsClient({ url: "wss://mainnet.helius-rpc.com/?api-key=SECRETKEY", WebSocketImpl: FakeWS, label: "helius_ws@mainnet.helius-rpc.com", reconnectMs: 20, now: () => clock });
  const reader = createPoolPriceReader({ rpc: fixtureRpc(fx), ws, now: () => clock });
  const r1 = await reader.read(POOL_A.pool);
  assert.equal(r1.source, "poll", "sin suscripción confirmada todavía: polling");
  await tickWait();
  const sock = FakeWS.instances[0];
  assert.equal(sock.sent.length, 2);
  assert.deepEqual(sock.sent.map((m) => [m.method, m.params[0], m.params[1]]), [["accountSubscribe", POOL_A.tv, { encoding: "base64", commitment: "confirmed" }], ["accountSubscribe", POOL_A.sv, { encoding: "base64", commitment: "confirmed" }]]);
  sock.reply({ jsonrpc: "2.0", id: sock.sent[0].id, result: 11 });
  sock.reply({ jsonrpc: "2.0", id: sock.sent[1].id, result: 12 });
  clock += 2000;
  const vaultReads = () => fx.calls.filter((c) => c.method === "getMultipleAccounts" && c.params[0].length === 2).length;
  // Ronda 2: suscripción confirmada pero SIN accountNotification ⇒ el saldo es la semilla del polling ⇒ "poll", nunca "ws".
  const r2 = await reader.read(POOL_A.pool);
  assert.equal(r2.source, "poll", "una lectura sembrada por RPC nunca sale como ws");
  assert.equal(r2.price, 84 / 190e6);
  const tPoll = clock;
  // notificaciones reales de ambas bóvedas: 190e6 fichas y 90 SOL
  sock.reply({ jsonrpc: "2.0", method: "accountNotification", params: { subscription: 11, result: { context: { slot: 777 }, value: { data: [tokenAccData(POOL_A.mint, POOL_A.pool, 190e6 * 1e6), "base64"] } } } });
  sock.reply({ jsonrpc: "2.0", method: "accountNotification", params: { subscription: 12, result: { context: { slot: 777 }, value: { data: [tokenAccData(WSOL_MINT, POOL_A.pool, 90e9), "base64"] } } } });
  clock += 2000;
  const n0 = vaultReads();
  const r3 = await reader.read(POOL_A.pool);
  assert.equal(r3.source, "ws");
  assert.equal(r3.rpcUsed, "helius_ws@mainnet.helius-rpc.com");
  assert.equal(r3.poolSol, 90);
  assert.equal(r3.price, 90 / 190e6);
  assert.equal(r3.wsSlot, 777);
  assert.equal(vaultReads(), n0, "con WS vivo no se hace polling de las bóvedas");
  const t = poolTrade(); const tick = buildTick(t, r3, { tsMs: clock });
  assert.equal(tick.source, "ws"); assert.equal(tick.rpcUsed, "helius_ws@mainnet.helius-rpc.com");
  assert.equal(ws.status().connected, true);
  assert.equal(ws.status().subscriptions, 2);
  assert.ok(!JSON.stringify(ws.status()).includes("SECRETKEY"), "la API key del WS nunca sale en el estado");
  // re-verificación periódica por polling cada <= 5 s (por debajo de los 10 s de RPC_BLIND_EXIT)
  assert.equal(reader.wsVerifyMs, 5000);
  clock = tPoll + 4999;
  assert.equal((await reader.read(POOL_A.pool)).source, "ws");
  clock = tPoll + 5000;
  assert.equal((await reader.read(POOL_A.pool)).source, "poll", "a los 5 s se re-verifica por polling");
  assert.equal(vaultReads(), n0 + 1);
  // corte del WS ⇒ respaldo por polling, sin errores
  sock.close();
  clock += 2000;
  assert.equal(ws.status().connected, false);
  const r4 = await reader.read(POOL_A.pool);
  assert.equal(r4.source, "poll");
  // reconexión y re-suscripción automática
  await tickWait(60);
  const sock2 = FakeWS.instances.at(-1);
  assert.notEqual(sock2, sock);
  assert.deepEqual(sock2.sent.filter((m) => m.method === "accountSubscribe").map((m) => m.params[0]).sort(), [POOL_A.tv, POOL_A.sv].sort());
  sock2.reply({ jsonrpc: "2.0", id: sock2.sent[0].id, result: 21 });
  sock2.reply({ jsonrpc: "2.0", id: sock2.sent[1].id, result: 22 });
  clock += 2000;
  assert.equal((await reader.read(POOL_A.pool)).source, "poll", "tras reconectar, sin notificación nueva sigue en poll");
  sock2.reply({ jsonrpc: "2.0", method: "accountNotification", params: { subscription: 21, result: { context: { slot: 900 }, value: { data: [tokenAccData(POOL_A.mint, POOL_A.pool, 190e6 * 1e6), "base64"] } } } });
  sock2.reply({ jsonrpc: "2.0", method: "accountNotification", params: { subscription: 22, result: { context: { slot: 900 }, value: { data: [tokenAccData(WSOL_MINT, POOL_A.pool, 91e9), "base64"] } } } });
  clock += 1000;
  assert.equal((await reader.read(POOL_A.pool)).source, "ws");
  // posición cerrada ⇒ accountUnsubscribe
  reader.retainPools([]);
  assert.deepEqual(sock2.sent.filter((m) => m.method === "accountUnsubscribe").map((m) => m.params[0]).sort(), [21, 22]);
  ws.close();
});

test("WebSocket: URL derivada (HELIUS_WS_URL > HELIUS_RPC_URL de Helius https→wss > HELIUS_API_KEY), etiqueta redactada y sin WS nativo cae a polling", async () => {
  const a = rpcConfigFromEnv({ HELIUS_API_KEY: "k1k1k1" });
  assert.equal(a.wsUrl, "wss://mainnet.helius-rpc.com/?api-key=k1k1k1");
  assert.equal(a.wsConfigured, true);
  assert.equal(a.wsLabel, "helius_ws@mainnet.helius-rpc.com");
  assert.ok(a.secrets.includes(a.wsUrl));
  const b = rpcConfigFromEnv({ HELIUS_RPC_URL: "https://mainnet.helius-rpc.com/?api-key=zzzz" });
  assert.equal(b.wsUrl, "wss://mainnet.helius-rpc.com/?api-key=zzzz");
  const c = rpcConfigFromEnv({ HELIUS_WS_URL: "wss://atlas.helius-rpc.com/?api-key=q", HELIUS_API_KEY: "k1k1k1" });
  assert.equal(c.wsUrl, "wss://atlas.helius-rpc.com/?api-key=q");
  assert.equal(rpcConfigFromEnv({ KAIRO_SOLANA_RPC_URL: "https://my.rpc.example/x", HELIUS_API_KEY: "k1k1k1" }).wsUrl, "", "RPC propio sin HELIUS_WS_URL: sin WS");
  assert.equal(rpcConfigFromEnv({}).wsConfigured, false);
  // sin WebSocket disponible el cliente no se activa y el lector sigue con polling
  const ws = createVaultWsClient({ url: "wss://x", WebSocketImpl: null });
  assert.equal(ws.configured, false);
  const reader = createPoolPriceReader({ rpc: fixtureRpc(makePoolFixture()), ws });
  assert.equal((await reader.read(POOL_A.pool)).source, "poll");
  assert.equal(typeof globalThis.WebSocket, "function", "Node 22 trae WebSocket nativo (cero dependencias)");
});


// ═════════════════════ Ronda 2 de auditoría de Brian ═════════════════════
test("R2 creador: curva con > 5.000 firmas y SIN índice de Helius ⇒ create no resoluble ⇒ UNVERIFIED + CREATOR_UNRESOLVED, allowBuy=false (nunca CLEAN con curveSweepPct 0)", async () => {
  for (const migrator of [UNOFFICIAL, OFFICIAL]) {
    const fx = makePoolFixture({ migrator, curveHistoryHuge: true });
    const { antiRug: a, evaluation: ev } = await auditPumpSwapPool({ rpc: fixtureRpc(fx), poolAddress: POOL_A.pool, now: () => NOON });
    assert.equal(a.creatorUnresolved, true);
    assert.equal(a.tokenCreatorSource, "unresolved");
    assert.deepEqual(a.tokenCreatorSigners, []);
    assert.equal(a.curveSweepPct, null, "sin creador verificado no hay curveSweepPct (ni 0)");
    assert.ok(a.tokenCreateResolveAttempts.includes("curve_history_gt_5000_sigs"));
    assert.equal(ev.layer2Status, "UNVERIFIED");
    assert.ok(ev.flags.includes(ANTIRUG_FLAGS.creatorUnresolved) && ANTIRUG_FLAGS.creatorUnresolved === "CREATOR_UNRESOLVED");
    assert.equal(ev.allowBuy, false);
    assert.equal(ev.retryable, true);
    assert.equal(a.rpcError, null, "no es un error RPC: es fail-closed por creador sin resolver");
    assert.equal(fx.calls.filter((c) => c.method === "getSignaturesForAddress" && c.params[0] === CURVE).length, ANTIRUG_RULES.maxCurveSigPages);
  }
});

test("R2 creador: con índice de Helius (getTransactionsForAddress asc) se resuelve el firmante REAL del CreateV2 aunque la curva tenga > 5.000 firmas", async () => {
  const fx = makePoolFixture({ curveHistoryHuge: true, heliusIndex: true, tokenCreators: ["DmSQnF2HJPhDwpGcMUQ17X9iW5SBn5RV5zPGYWE6wQmG"] });
  const rpc = { ...fixtureRpc(fx), primaryIsHelius: true };
  const { antiRug: a, evaluation: ev } = await auditPumpSwapPool({ rpc, poolAddress: POOL_A.pool, now: () => NOON });
  assert.equal(a.tokenCreateResolvedVia, "helius_getTransactionsForAddress_asc");
  assert.equal(a.tokenCreateSig, TOKEN_CREATE_SIG);
  assert.equal(a.tokenCreateIx, "CreateV2");
  assert.deepEqual(a.tokenCreatorSigners, ["DmSQnF2HJPhDwpGcMUQ17X9iW5SBn5RV5zPGYWE6wQmG"]);
  assert.equal(a.creatorUnresolved, false);
  assert.equal(ev.layer2Status, "CLEAN");
  assert.equal(fx.calls.filter((c) => c.method === "getSignaturesForAddress" && c.params[0] === CURVE).length, 0, "no pagina la curva");
  const q = fx.calls.find((c) => c.method === "getTransactionsForAddress");
  assert.deepEqual([q.params[0], q.params[1].sortOrder, q.params[1].limit], [POOL_A.mint, "asc", 1]);
});

test("R2 creador: la tx más antigua que NO es Create/CreateV2 de pump.fun no se acepta como creación ⇒ CREATOR_UNRESOLVED", async () => {
  const fx = makePoolFixture();
  const orig = fx.handler;
  fx.handler = (m, p) => {
    const r = orig(m, p);
    if (m === "getTransaction" && p[0] === TOKEN_CREATE_SIG) { r.meta.logMessages = ["Program log: Instruction: Buy"]; }
    return r;
  };
  const { antiRug: a, evaluation: ev } = await auditPumpSwapPool({ rpc: fixtureRpc(fx), poolAddress: POOL_A.pool, now: () => NOON });
  assert.equal(a.creatorUnresolved, true);
  assert.ok(a.tokenCreateResolveAttempts.includes("oldest_curve_tx_not_create"));
  assert.equal(ev.layer2Status, "UNVERIFIED");
  assert.ok(ev.flags.includes("CREATOR_UNRESOLVED"));
});

test("R2 WS: (a) la lectura inicial sembrada por RPC sale 'poll' aunque la suscripción esté confirmada; (b) solo una accountNotification real da 'ws'; (c) re-verificación <= 5 s (KAIRO_WS_REVERIFY_MS se limita a 5000)", async () => {
  FakeWS.instances = [];
  const fx = makePoolFixture();
  let clock = NOON;
  const ws = createVaultWsClient({ url: "wss://x.helius-rpc.com/?api-key=K", WebSocketImpl: FakeWS, label: "helius_ws@x", now: () => clock });
  const reader = createPoolPriceReader({ rpc: fixtureRpc(fx), ws, now: () => clock, wsVerifyMs: 15000 });
  assert.equal(reader.wsVerifyMs, 5000, "15000 configurado ⇒ efectivo 5000");
  assert.equal(clampWsReverifyMs(3000), 3000);
  assert.equal(clampWsReverifyMs(60000), WS_REVERIFY_MAX_MS);
  assert.equal(getConfig({ KAIRO_WS_REVERIFY_MS: "15000" }).rpc.wsReverifyMs, 5000);
  assert.equal(getConfig({}).rpc.wsReverifyMs, 5000);
  assert.equal((await reader.read(POOL_A.pool)).source, "poll");
  await tickWait();
  const sock = FakeWS.instances[0];
  sock.reply({ jsonrpc: "2.0", id: sock.sent[0].id, result: 1 });
  sock.reply({ jsonrpc: "2.0", id: sock.sent[1].id, result: 2 });
  const sources = [];
  for (let i = 0; i < 3; i++) { clock += 1000; sources.push((await reader.read(POOL_A.pool)).source); }
  assert.deepEqual(sources, ["poll", "poll", "poll"], "semilla HTTP nunca sale como ws");
  // solo UNA bóveda notificada: todavía poll
  sock.reply({ jsonrpc: "2.0", method: "accountNotification", params: { subscription: 2, result: { context: { slot: 50 }, value: { data: [tokenAccData(WSOL_MINT, POOL_A.pool, 85e9), "base64"] } } } });
  clock += 1000;
  assert.equal((await reader.read(POOL_A.pool)).source, "poll");
  const tLast = clock;
  sock.reply({ jsonrpc: "2.0", method: "accountNotification", params: { subscription: 1, result: { context: { slot: 50 }, value: { data: [tokenAccData(POOL_A.mint, POOL_A.pool, 190e6 * 1e6), "base64"] } } } });
  clock += 1000;
  const w = await reader.read(POOL_A.pool);
  assert.equal(w.source, "ws"); assert.equal(w.poolSol, 85);
  clock = tLast + 5000;
  assert.equal((await reader.read(POOL_A.pool)).source, "poll", "re-verificación por polling a los 5 s");
  ws.close();
});

test("R2 presupuesto RPC: ventana de 60 s por prioridad — low (sombras) se difiere sin cupo, normal (auditoría) conserva su reserva y high (stops) nunca se bloquea; métricas para /health", async () => {
  let t = 1_000_000;
  const fetchImpl = async (url, init) => { const b = JSON.parse(init.body); return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: 1 }), { status: 200 }); };
  const rpc = createSolanaRpc({ endpoints: [{ label: "helius", url: "https://mainnet.helius-rpc.com/?api-key=SECRETKEY77" }, { label: "public_rpc", url: DEFAULT_FALLBACK_RPC_URL }], fetchImpl, now: () => t, maxCallsPerMin: 10, reservedHighPerMin: 4, reservedNormalPerMin: 3, secrets: ["SECRETKEY77"] });
  assert.equal(rpc.primaryIsHelius, true);
  for (let i = 0; i < 3; i++) await rpc.call("getSlot", [], { priority: "low" });
  await assert.rejects(rpc.call("getSlot", [], { priority: "low" }), (e) => e.budgetExceeded === true && e.priority === "low");
  for (let i = 0; i < 3; i++) await rpc.call("getSlot", [], { priority: "normal" });
  await assert.rejects(rpc.call("getSlot", [], { priority: "normal" }), (e) => e.budgetExceeded === true);
  for (let i = 0; i < 8; i++) await rpc.call("getMultipleAccounts", [[]], { priority: "high" }); // el monitor de stops sigue aunque se pase del presupuesto
  const b = rpc.budget();
  assert.equal(b.callsLastMin, 14);
  assert.equal(b.budgetPerMin, 10);
  assert.equal(b.deferredLow, 1); assert.equal(b.deferredNormal, 1);
  assert.equal(b.rateLimit429Count, 0);
  assert.equal(rpc.canSpend("low"), false);
  t += 60_000; // la ventana se desliza
  assert.equal(rpc.callsLastMin(), 0);
  assert.equal(rpc.canSpend("low"), true);
  assert.ok(!JSON.stringify(b).includes("SECRETKEY77"));
  // una sombra diferida por presupuesto NO alimenta el circuit breaker; la posición en papel (high) sí lee
  const fx = makePoolFixture();
  const inner = fixtureRpc(fx);
  let allowLow = false;
  const budgeted = { ...inner, call: async (m, p, o = {}) => { if (o.priority === "low" && !allowLow) throw Object.assign(new RpcError(m + ": presupuesto", { method: m, attempts: [] }), { budgetExceeded: true }); return inner.call(m, p, o); } };
  const breaker = createRpcCircuitBreaker({ now: () => NOON });
  const reader = createPoolPriceReader({ rpc: budgeted, breaker, now: () => NOON });
  for (let i = 0; i < 5; i++) await assert.rejects(reader.read(POOL_B.pool, { priority: "low" }), (e) => e.budgetExceeded === true);
  assert.equal(breaker.snapshot().consecutiveFailures, 0);
  assert.equal(breaker.state, "CLOSED");
  assert.equal((await reader.read(POOL_A.pool, { priority: "high" })).source, "poll");
});

test("R2 429: respeta Retry-After (con tope) y, si el primario se recupera, NO cae al respaldo", async () => {
  const waits = [];
  let n = 0;
  const fetchImpl = async (url, init) => {
    const b = JSON.parse(init.body);
    if (url.includes("helius") && n++ === 0) return new Response("rate", { status: 429, headers: { "retry-after": "1" } });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: url.includes("helius") ? "primario" : "respaldo" }), { status: 200 });
  };
  const rpc = createSolanaRpc({ ...rpcConfigFromEnv({ HELIUS_API_KEY: "K12345" }), fetchImpl, sleep: async (ms) => { waits.push(ms); } });
  const r = await rpc.call("getSlot", []);
  assert.equal(r.result, "primario");
  assert.equal(r.fallback, false);
  assert.deepEqual(waits, [1000]);
  assert.equal(rpc.stats.rateLimit429Count, 1);
  assert.equal(rpc.budget().backoffRetries, 1);
  const rpc2 = createSolanaRpc({ ...rpcConfigFromEnv({ HELIUS_API_KEY: "K12345" }), fetchImpl: async () => new Response("x", { status: 429, headers: { "retry-after": "120" } }), sleep: async (ms) => { waits.push(ms); }, backoffMaxMs: 1500 });
  await assert.rejects(rpc2.call("getSlot", []));
  assert.deepEqual(waits.slice(1), [1500, 1500, 1500, 1500], "Retry-After de 120 s se limita a backoffMaxMs (2 reintentos en el primario y 2 en el respaldo)");
  assert.equal(rpc2.stats.rateLimit429Count, 6);
});

test("R2 prefiltro DexScreener: liquidez baja según DexScreener NO descarta antes de auditar; decide realLiqUsd on-chain (>= $100k compra, < $100k rechazo con seguimiento en rejects.jsonl)", () => {
  const c = goodCandidate({ poolSol: 30, liquidityUsd: 20_000 }); // prefiltro DexScreener: 30 × 2 × 1000 = $60.000
  const ev = evaluateEntry(c, { nowMs: NOON, trades: [] });
  assert.deepEqual(ev.reasons, ["LIQUIDITY_BELOW_100K_REAL"]);
  assert.equal(ev.metrics.executionControl.realLiqSource, "dexscreener_pool_sol");
  const gate = prefilterGate(ev);
  assert.equal(gate.audit, true, "se audita on-chain igual");
  assert.equal(gate.liquidityPrefilterFailed, true);
  const clean = evaluateAntiRug(cleanAudit());
  assert.equal(decideAfterAudit({ gate, evaluation: clean, antiRug: { realLiqUsd: 150_000 } }).action, "buy");
  const low = decideAfterAudit({ gate, evaluation: clean, antiRug: { realLiqUsd: 60_000 } });
  assert.equal(low.action, "reject");
  assert.deepEqual(low.reasons, ["LIQUIDITY_BELOW_100K_REAL"]);
  // con otra razón dura sí se rechaza antes de auditar
  assert.equal(prefilterGate(evaluateEntry(goodCandidate({ poolSol: 30, m5Buys: 1 }), { nowMs: NOON, trades: [] })).audit, false);
  // el rechazo por liquidez real queda en rejects.jsonl con seguimiento +15m/+24h
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-r2liq-"));
  const store = createRejectsStore({ rejectsFile: path.join(dir, "rejects.jsonl"), shadowFile: path.join(dir, "shadow-tracker.json"), now: () => NOON });
  const line = store.recordReject({ reasons: low.reasons, contract: c.contract, chainId: "solana", poolAddress: c.poolAddress, alertPrice: c.alertPrice, priceUsd: c.priceUsd, values: { realLiqUsd: 60_000, dsLiqUsd: 20_000 } });
  assert.equal(line.reason, "LIQUIDITY_BELOW_100K_REAL");
  assert.equal(line.followup15mDueMs, NOON + 15 * MIN);
  assert.equal(line.followup24hDueMs, NOON + 24 * H);
  const rows = fs.readFileSync(path.join(dir, "rejects.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(rows.length, 1); assert.equal(rows[0].type, "REJECT");
  assert.equal(store.summary().pendingFollowups, 2);
  // liquidez on-chain baja + antiRug BLOCKED ⇒ block_shadow (sombra con flags)
  const blocked = evaluateAntiRug(cleanAudit({ sameSlotAbsorbPct: 0.99 }));
  assert.equal(decideAfterAudit({ gate, evaluation: blocked, antiRug: { realLiqUsd: 60_000 } }).action, "block_shadow");
});

const NIGHT = Date.UTC(2026, 11, 4, 1, 0); // 20:00 COT
test("R2 NIGHT_WINDOW: de noche, un candidato que pasa todos los filtros y el antiRug abre SOMBRA shadow:true reason NIGHT_WINDOW (fuera del libro) con stop −8 % on-chain; de día compra en papel normal", async () => {
  const c = goodCandidate({ dexScreenerPoolCreatedAt: NIGHT - 3 * H });
  const ev = evaluateEntry(c, { nowMs: NIGHT, trades: [] });
  assert.deepEqual(ev.reasons, ["NO_BUY_WINDOW_18_TO_06_BOGOTA"]);
  const gate = prefilterGate(ev);
  assert.equal(gate.audit, true); assert.equal(gate.nightWindow, true);
  const clean = evaluateAntiRug(cleanAudit());
  const d = decideAfterAudit({ gate, evaluation: clean, antiRug: { realLiqUsd: 168_000 } });
  assert.equal(d.action, "night_shadow");
  assert.equal(d.shadowReason, NIGHT_WINDOW_REASON);
  const sh = buildShadowTrade(c, ev, { price: 84 / 190e6, poolSol: 84, priceUsd: c.priceUsd, flags: d.flags, reason: d.shadowReason, nowMs: NIGHT });
  assert.equal(sh.shadow, true);
  assert.equal(sh.reason, "NIGHT_WINDOW");
  assert.ok(sh.id.startsWith("shadow-"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-night-"));
  const store = createRejectsStore({ rejectsFile: path.join(dir, "rejects.jsonl"), shadowFile: path.join(dir, "shadow-tracker.json"), now: () => NIGHT });
  const book = emptyBook();
  store.addShadow(sh);
  assert.equal(store.openShadows().length, 1);
  assert.equal(book.trades.length, 0, "el P&L principal no se contamina");
  // mismo seguimiento: precio del pool on-chain y stop −8 % con triggerPrice / stopGapPct
  const fx = makePoolFixture();
  const reader = createPoolPriceReader({ rpc: fixtureRpc(fx) });
  fx.f.poolSolUi = 84 * 0.9;
  const ticks = [];
  await evaluateExit(sh, { nowMs: NIGHT + 2000, fetchDirectPoolPrice: async (t) => { const r = await reader.read(t.poolAddress, { priority: "low" }); ticks.push(buildTick(t, r, { tsMs: NIGHT + 2000 })); return r; }, blindExitMs: 10000 });
  assert.equal(sh.status, "closed");
  assert.equal(sh.exitReason, EXIT_REASONS.stop);
  assert.ok(sh.triggerPrice > 0 && typeof sh.stopGapPct === "number");
  assert.equal(ticks[0].shadow, true);
  assert.equal(ticks[0].source, "poll");
  store.onShadowClosed(sh);
  const rows = fs.readFileSync(path.join(dir, "rejects.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((r) => r.type), ["SHADOW_OPEN", "SHADOW_CLOSE"]);
  assert.deepEqual(rows[0].flags, ["NIGHT_WINDOW"]);
  assert.equal(rows[1].exitReason, EXIT_REASONS.stop);
  // de día (06:00–18:00 COT) el mismo candidato compra en papel normal
  const evDay = evaluateEntry(goodCandidate(), { nowMs: NOON, trades: [] });
  assert.equal(evDay.pass, true);
  const dDay = decideAfterAudit({ gate: prefilterGate(evDay), evaluation: clean, antiRug: { realLiqUsd: 168_000 } });
  assert.equal(dDay.action, "buy");
});

test("R2 NIGHT_WINDOW: de noche, un candidato BLOQUEADO por antiRug queda como sombra bloqueada con sus flags (no NIGHT_WINDOW limpio)", () => {
  const c = goodCandidate({ dexScreenerPoolCreatedAt: NIGHT - 3 * H });
  const gate = prefilterGate(evaluateEntry(c, { nowMs: NIGHT, trades: [] }));
  const blocked = evaluateAntiRug(cleanAudit({ sameSlotAbsorbPct: 0.99, buyerCosignedCreate: true }));
  const d = decideAfterAudit({ gate, evaluation: blocked, antiRug: { realLiqUsd: 168_000 } });
  assert.equal(d.action, "block_shadow");
  assert.deepEqual(d.flags, ["SAME_SLOT_ABSORB_GE_80PCT", "BUYER_COSIGNED_CREATE"]);
  assert.deepEqual(d.reasons, [REJECT_REASONS.blocked, "NO_BUY_WINDOW_18_TO_06_BOGOTA"]);
  const sh = buildShadowTrade(c, evaluateEntry(c, { nowMs: NIGHT, trades: [] }), { price: 1e-7, flags: d.flags, reason: d.shadowReason, nowMs: NIGHT });
  assert.equal(sh.shadow, true);
  assert.equal(sh.reason, "ANTIRUG_BLOCKED");
  assert.deepEqual(sh.flags, d.flags);
  // UNVERIFIED de noche ⇒ retry (fail-closed), nunca sombra limpia
  const unv = evaluateAntiRug(cleanAudit({ creatorUnresolved: true }));
  assert.equal(decideAfterAudit({ gate, evaluation: unv, antiRug: { realLiqUsd: 168_000 } }).action, "retry");
});


// ═════════════════════ Ajustes de BRIAN sobre fc72ec8 ═════════════════════
test("Ajuste 1: curva SIN firmas previas a la migración ⇒ CREATOR_UNRESOLVED, UNVERIFIED, curveSweepPct null, no compra", async () => {
  const fx = makePoolFixture({ curveNoSigs: true });
  const { antiRug: a, evaluation: ev } = await auditPumpSwapPool({ rpc: fixtureRpc(fx), poolAddress: POOL_A.pool, now: () => NOON });
  assert.equal(a.creatorUnresolved, true);
  assert.ok(a.tokenCreateResolveAttempts.includes("curve_no_signatures_before_migration"));
  assert.notEqual(a.tokenCreateResolvedVia, "migration_tx");
  assert.notEqual(a.tokenCreateSig, a.poolCreateSig, "la tx de migración no se toma como create");
  assert.deepEqual(a.tokenCreatorSigners, []);
  assert.ok(a.flags.includes("CREATOR_UNRESOLVED"));
  assert.equal(a.layer2Status, "UNVERIFIED");
  assert.equal(a.curveSweepPct, null);
  assert.equal(ev.allowBuy, false);
  const d = decideAfterAudit({ gate: { nightWindow: false }, evaluation: ev, antiRug: { ...a, realLiqUsd: 168_000 } });
  assert.equal(d.action, "retry", "decisión: no compra");
});

test("Ajuste 1: la firma más antigua de la curva ES la propia migración ⇒ CREATOR_UNRESOLVED, UNVERIFIED, curveSweepPct null, no compra", async () => {
  const fx = makePoolFixture({ curveOldestIsMigration: true });
  const { antiRug: a, evaluation: ev } = await auditPumpSwapPool({ rpc: fixtureRpc(fx), poolAddress: POOL_A.pool, now: () => NOON });
  assert.equal(a.creatorUnresolved, true);
  assert.ok(a.tokenCreateResolveAttempts.includes("oldest_curve_signature_is_migration"));
  assert.deepEqual(a.tokenCreatorSigners, [], "los firmantes de la migración no se toman como creadores");
  assert.ok(a.flags.includes("CREATOR_UNRESOLVED"));
  assert.equal(a.layer2Status, "UNVERIFIED");
  assert.equal(a.curveSweepPct, null);
  assert.equal(ev.allowBuy, false);
  assert.equal(decideAfterAudit({ gate: { nightWindow: false }, evaluation: ev, antiRug: { ...a, realLiqUsd: 168_000 } }).action, "retry");
});

test("Ajuste 2 (worker): con el cupo RPC 'low' agotado, la sombra NUNCA queda con hueco silencioso: tick SHADOW_UNMEASURED cada ciclo y evaluateExit sigue corriendo (RPC_BLIND_EXIT)", { timeout: 90000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-r2b-shadow-"));
  const fx = makePoolFixture({ ...POOL_B, poolTokensUi: 2e6, poolSolUi: 8000, top: [{ address: POOL_B.tv, ui: 2e6 }, { address: "H", ui: 10e6 }], buys: [{ slot: 1000, signer: "Sniper", tokens: 198e6, sol: 7900 }] });
  const { server, port } = await startMockServer(fx, { mint: POOL_B.mint, pool: POOL_B.pool, symbol: "BPM" });
  const hp = await freePort();
  // presupuesto 2/min, reserva normal 2 ⇒ cupo low = 0: toda lectura de sombra por RPC queda sin cupo
  const sup = spawn(process.execPath, [KAIRO], { env: workerEnv(dir, port, hp, { KAIRO_RPC_MAX_CALLS_PER_MIN: "200", KAIRO_RPC_RESERVED_NORMAL_PER_MIN: "200" }), stdio: "ignore" });
  try {
    const sh = await waitFor(() => readJson(path.join(dir, "shadow-tracker.json"))?.shadows?.[0]);
    assert.equal(sh.shadow, true);
    const ticksOf = () => readJsonl(path.join(dir, "ticks.jsonl")).filter((x) => x.tradeId === sh.id);
    await waitFor(() => ticksOf().filter((x) => x.mark === "SHADOW_UNMEASURED").length >= 3);
    const t1 = ticksOf();
    const marked = t1.filter((x) => x.mark === "SHADOW_UNMEASURED");
    assert.ok(marked.length >= 3);
    for (const x of marked) { assert.equal(x.shadow, true); assert.equal(x.stale, true); assert.equal(x.source, "budget_deferred"); assert.equal(x.excludedFromMainPnl, true); }
    // sin huecos: ticks consecutivos de la sombra separados <= ~3 ciclos del vigilador (200 ms)
    const gaps = t1.slice(1).map((x, i) => x.tsMs - t1[i].tsMs);
    assert.ok(gaps.every((g) => g <= 2000), "hueco entre ticks de la sombra: " + gaps.join(","));
    const h = await waitFor(async () => { const x = await health(hp); return x?.rpc?.shadowReadsDeferred > 0 ? x : null; });
    assert.equal(h.rpc.budgetPerMin, 200); assert.equal(h.rpc.capLowPerMin, 0);
    // evaluateExit siguió corriendo: sin precio > 10 s ⇒ RPC_BLIND_EXIT y cierre de la sombra (fuera del P&L principal)
    const closed = await waitFor(() => { const s = readJson(path.join(dir, "shadow-tracker.json"))?.shadows?.find((x) => x.id === sh.id); return s?.status === "closed" ? s : null; }, 50000);
    assert.equal(closed.exitReason, EXIT_REASONS.blind);
    assert.equal(closed.shadow, true);
    assert.equal(readJson(path.join(dir, "trades.json")).trades.length, 0, "la sombra no entra en el libro principal");
    assert.ok(readJsonl(path.join(dir, "rejects.jsonl")).some((x) => x.type === "SHADOW_CLOSE" && x.tradeId === sh.id));
  } finally { await stopProc(sup); server.close(); }
});

// ── Ajuste 2 (revisión de BRIAN sobre 2e3aea7): sombras por WS con cupo low agotado
const wsNotify = (sock, sub, mint, owner, raw) => sock.reply({ jsonrpc: "2.0", method: "accountNotification", params: { subscription: sub, result: { context: { slot: 5000 }, value: { data: [tokenAccData(mint, owner, raw), "base64"] } } } });
function shadowWsSetup(pool = POOL_A) {
  FakeWS.instances = [];
  const fx = makePoolFixture(pool === POOL_A ? {} : pool);
  let clock = NOON;
  const ws = createVaultWsClient({ url: "wss://x.helius-rpc.com/?api-key=K", WebSocketImpl: FakeWS, label: "helius_ws@x", now: () => clock });
  const breaker = createRpcCircuitBreaker({ now: () => clock });
  const reader = createPoolPriceReader({ rpc: fixtureRpc(fx), breaker, ws, now: () => clock });
  return { fx, ws, reader, breaker, clock: () => clock, setClock: (c) => { clock = c; }, add: (ms) => { clock += ms; } };
}
async function confirmSubs(sock) {
  await tickWait();
  sock.reply({ jsonrpc: "2.0", id: sock.sent[0].id, result: 31 });
  sock.reply({ jsonrpc: "2.0", id: sock.sent[1].id, result: 32 });
}
const vaultRpcCalls = (fx) => fx.calls.filter((c) => c.method === "getMultipleAccounts" && c.params[0].length === 2).length;

test("Ajuste 2 (1) sombra NUNCA sondeada: cupo low agotado y 0 sondeos previos ⇒ lee por WS (source ws) en todos los ciclos, también pasados 5 s y 10 s mientras el WS notifica, con 0 llamadas RPC", async () => {
  const s = shadowWsSetup();
  // metadata conocida (auditoría al abrir la sombra) sin ningún sondeo de bóvedas
  const fxMeta = makePoolFixture();
  const audit = await auditPumpSwapPool({ rpc: fixtureRpc(fxMeta), poolAddress: POOL_A.pool, now: s.clock });
  s.reader.prime(POOL_A.pool, poolMetaOf({ ...audit.meta, poolAddress: POOL_A.pool })); s.ws.ensure([POOL_A.tv, POOL_A.sv]);
  await confirmSubs(FakeWS.instances[0]);
  const sock = FakeWS.instances[0];
  const n0 = s.fx.calls.length;
  const sh = { id: "shadow-1", shadow: true, symbol: "ABR", poolAddress: POOL_A.pool, entryPrice: 84 / 190e6, entryTimeMs: s.clock(), status: "open", lastPrice: 84 / 190e6 };
  const sources = [];
  for (let i = 0; i < 8; i++) { // 8 ciclos × 2 s = 16 s > 5 s y > 10 s
    wsNotify(sock, 31, POOL_A.mint, POOL_A.pool, 190e6 * 1e6);
    wsNotify(sock, 32, WSOL_MINT, POOL_A.pool, 84e9);
    s.add(2000);
    const r = await s.reader.read(POOL_A.pool, { priority: "low", allowRpc: false });
    sources.push(r.source);
    const tick = buildTick(sh, r, { tsMs: s.clock() });
    assert.equal(tick.source, "ws"); assert.equal(tick.stale, false);
    await evaluateExit(sh, { nowMs: s.clock(), fetchDirectPoolPrice: async () => r, blindExitMs: 10000 });
  }
  assert.deepEqual(sources, Array(8).fill("ws"));
  assert.equal(sh.status, "open");
  assert.equal(sh.blindExitPending ?? false, false, "con WS vivo no hay RPC_BLIND_EXIT");
  assert.equal(s.fx.calls.length, n0, "0 llamadas RPC");
  assert.equal(vaultRpcCalls(s.fx), 0);
  s.ws.close();
});

test("Ajuste 2 (2) sombra restaurada tras reinicio con metaCache vacía: lee por WS (source ws) usando la metadata guardada en la sombra (poolMeta), con 0 llamadas RPC", async () => {
  const fxMeta = makePoolFixture();
  const audit = await auditPumpSwapPool({ rpc: fixtureRpc(fxMeta), poolAddress: POOL_A.pool, now: () => NOON });
  const shadow = buildShadowTrade(goodCandidate(), evaluateEntry(goodCandidate(), { nowMs: NOON, trades: [] }), { price: audit.meta.price, poolSol: 84, flags: [], reason: "ANTIRUG_BLOCKED", nowMs: NOON });
  shadow.poolMeta = poolMetaOf({ ...audit.meta, poolAddress: POOL_A.pool });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-r2c-meta-"));
  const store = createRejectsStore({ rejectsFile: path.join(dir, "rejects.jsonl"), shadowFile: path.join(dir, "shadow-tracker.json"), now: () => NOON });
  store.addShadow(shadow);
  // "reinicio": nuevo store desde disco y lector nuevo con caché vacía
  const restored = createRejectsStore({ rejectsFile: path.join(dir, "rejects.jsonl"), shadowFile: path.join(dir, "shadow-tracker.json"), now: () => NOON }).openShadows()[0];
  assert.deepEqual([restored.poolMeta.tokenVault, restored.poolMeta.solVault, restored.poolMeta.tokenDecimals, restored.poolMeta.quoteDecimals], [POOL_A.tv, POOL_A.sv, 6, 9]);
  const s = shadowWsSetup();
  assert.equal(s.reader.cache.size, 0);
  for (const x of [restored]) if (x.poolMeta) { s.reader.prime(x.poolAddress, x.poolMeta); s.ws.ensure([POOL_A.tv, POOL_A.sv]); } // igual que al arrancar el worker
  await confirmSubs(FakeWS.instances[0]);
  const sock = FakeWS.instances[0];
  wsNotify(sock, 31, POOL_A.mint, POOL_A.pool, 190e6 * 1e6);
  wsNotify(sock, 32, WSOL_MINT, POOL_A.pool, 84e9);
  s.add(2000);
  const r = await s.reader.read(restored.poolAddress, { priority: "low", allowRpc: false, poolMeta: restored.poolMeta });
  assert.equal(r.source, "ws");
  assert.equal(r.price, 84 / 190e6);
  // y sin hidratar antes: la metadata pasada en la lectura basta
  const s2 = shadowWsSetup();
  s2.reader.prime(restored.poolAddress, restored.poolMeta); s2.ws.ensure([POOL_A.tv, POOL_A.sv]);
  await confirmSubs(FakeWS.instances.at(-1));
  const sock2 = FakeWS.instances.at(-1);
  wsNotify(sock2, 31, POOL_A.mint, POOL_A.pool, 190e6 * 1e6);
  wsNotify(sock2, 32, WSOL_MINT, POOL_A.pool, 80e9);
  s2.add(1000);
  s2.reader.cache.clear();
  const r2 = await s2.reader.read(restored.poolAddress, { priority: "low", allowRpc: false, poolMeta: restored.poolMeta });
  assert.equal(r2.source, "ws"); assert.equal(r2.poolSol, 80);
  assert.equal(s.fx.calls.length + s2.fx.calls.length, 0, "0 llamadas RPC");
  // sin metadata y sin caché ⇒ SHADOW_UNMEASURED (sin RPC)
  s2.reader.cache.clear();
  await assert.rejects(s2.reader.read(restored.poolAddress, { priority: "low", allowRpc: false }), (e) => e.budgetDeferred === true);
  assert.equal(s2.fx.calls.length, 0);
  s.ws.close(); s2.ws.close();
});

test("Ajuste 2 (3) si el WS deja de notificar más de N s (5 s): la sombra cae a SHADOW_UNMEASURED (budget_deferred, fuera del P&L principal) y dispara RPC_BLIND_EXIT a los 10 s", async () => {
  const s = shadowWsSetup();
  const fxMeta = makePoolFixture();
  const audit = await auditPumpSwapPool({ rpc: fixtureRpc(fxMeta), poolAddress: POOL_A.pool, now: s.clock });
  const meta = poolMetaOf({ ...audit.meta, poolAddress: POOL_A.pool });
  s.reader.prime(POOL_A.pool, meta); s.ws.ensure([POOL_A.tv, POOL_A.sv]);
  await confirmSubs(FakeWS.instances[0]);
  const sock = FakeWS.instances[0];
  const sh = { id: "shadow-3", shadow: true, symbol: "ABR", poolAddress: POOL_A.pool, entryPrice: 84 / 190e6, entryTimeMs: s.clock(), status: "open", lastPrice: 84 / 190e6 };
  const ticks = [];
  const step = async (notify) => {
    if (notify) { wsNotify(sock, 31, POOL_A.mint, POOL_A.pool, 190e6 * 1e6); wsNotify(sock, 32, WSOL_MINT, POOL_A.pool, 84e9); }
    s.add(2000);
    const { events } = await evaluateExit(sh, {
      nowMs: s.clock(), blindExitMs: 10000, blindMaxWaitMs: 30000,
      fetchDirectPoolPrice: async (t) => {
        try { const r = await s.reader.read(t.poolAddress, { priority: "low", allowRpc: false, poolMeta: meta }); ticks.push(buildTick(t, r, { tsMs: s.clock() })); return r; }
        catch (e) { const tk = buildTick(t, null, { tsMs: s.clock(), error: e.message }); if (e?.budgetDeferred) Object.assign(tk, { source: "budget_deferred", mark: SHADOW_UNMEASURED, excludedFromMainPnl: true }); ticks.push(tk); throw e; }
      },
    });
    return events;
  };
  for (let i = 0; i < 3; i++) await step(true);
  assert.deepEqual(ticks.map((t) => t.source), ["ws", "ws", "ws"]);
  const events = [];
  for (let i = 0; i < 7; i++) events.push(...(await step(false))); // el WS deja de notificar
  const un = ticks.filter((t) => t.mark === SHADOW_UNMEASURED);
  assert.ok(un.length >= 4, "ticks SHADOW_UNMEASURED tras vencer el WS");
  for (const t of un) { assert.equal(t.source, "budget_deferred"); assert.equal(t.stale, true); assert.equal(t.excludedFromMainPnl, true); assert.equal(t.shadow, true); }
  assert.equal(ticks[3].source, "ws", "4 s sin notificación: el último valor WS sigue fresco (< 5 s)");
  assert.equal(ticks[4].mark, SHADOW_UNMEASURED, "6 s sin notificación: WS vencido (> 5 s)");
  assert.ok(events.some((e) => e.type === "BLIND_EXIT_TRIGGERED"), "RPC_BLIND_EXIT decidido");
  assert.equal(sh.blindExitPending, true);
  assert.ok(sh.blindExitLastValidAgeMs > 10000 && sh.blindExitLastValidAgeMs <= 12000, "a los ~10 s: " + sh.blindExitLastValidAgeMs);
  assert.equal(s.fx.calls.length, 0, "0 llamadas RPC");
  s.ws.close();
});

test("Ajuste 2 (4) posiciones principales (allowRpc true, prioridad high) NO cambian: re-verificación periódica por polling <= 5 s aunque el WS siga notificando", async () => {
  const s = shadowWsSetup();
  const r1 = await s.reader.read(POOL_A.pool, { priority: "high" });
  assert.equal(r1.source, "poll");
  const tPoll = s.clock();
  await confirmSubs(FakeWS.instances[0]);
  const sock = FakeWS.instances[0];
  const seen = [];
  for (let i = 0; i < 4; i++) {
    wsNotify(sock, 31, POOL_A.mint, POOL_A.pool, 190e6 * 1e6);
    wsNotify(sock, 32, WSOL_MINT, POOL_A.pool, 84e9);
    s.add(2000);
    seen.push([s.clock() - tPoll, (await s.reader.read(POOL_A.pool, { priority: "high" })).source]);
  }
  assert.deepEqual(seen, [[2000, "ws"], [4000, "ws"], [6000, "poll"], [8000, "ws"]], "polling de re-verificación a los 5 s");
  assert.ok(vaultRpcCalls(s.fx) >= 2);
  s.ws.close();
});
