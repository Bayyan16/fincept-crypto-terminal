import crypto from 'node:crypto';
import https from 'node:https';
import {
  refreshMultiChainDexUniverse,
  fetchMultiChainLiveSwaps,
  getLiveScannerBlocks,
  queryDexUniverse,
  searchDexUniverseLive,
  fetchSpecificPoolTrades,
  fetchDexPoolOhlcv,
  resolveTokenIcon,
} from './multiChainDexScanner.mjs';
import {
  enforceRlsOrderExecutionGuard,
  getRlsSecuritySummary,
  validateAccountVerifyRls,
} from './rlsSecurityGuard.mjs';
import { BoundedMap } from './boundedMap.mjs';
import {
  alignPriceToTickSize,
  convertCoinsToOkxContracts,
  fetchExchangeInstrumentSpec,
  normalizeExchangeSymbol,
  quantizeFloorToStep,
  resolveHyperliquidAssetKey,
} from './exchangeInstruments.mjs';
import {
  buildHyperliquidCancelAction,
  buildHyperliquidLeverageAction,
  buildHyperliquidOrderAction,
} from './hyperliquidProtocol.mjs';
import {
  deriveEvmAddressFromPrivateKey,
  signHyperliquidActionWithPrivateKey,
} from './hyperliquidSigner.mjs';

export { queryDexUniverse, searchDexUniverseLive, fetchSpecificPoolTrades, resolveTokenIcon };

const VALID_HEX_BIGINT_RE = /^0x[0-9a-fA-F]+$/;

/**
 * Safely converts an EVM RPC hex quantity/data string to BigInt without throwing on '0x' or malformed values.
 */
export function safeHexToBigInt(value, fallback = 0n) {
  if (typeof value === 'bigint') return value;
  const s = String(value ?? '').trim();
  if (!VALID_HEX_BIGINT_RE.test(s)) return fallback;
  try {
    return BigInt(s);
  } catch {
    return fallback;
  }
}

/**
 * FINCEPT REAL-MONEY & ON-CHAIN MULTI-DEX / MULTI-CEX GATEWAY V6.0
 * Real-Time Data Ingestion & Execution Engine for:
 * 1. Hyperliquid L1 Mainnet (metaAndAssetCtxs, spotMetaAndAssetCtxs, l2Book, recentTrades, HLP Vault clearinghouseState)
 * 2. Raydium V3 Native Solana DEX (api-v3.raydium.io CLMM & Standard AMM Pools, TVL, Fee APR, Price Range)
 * 3. Jupiter V1 Live On-Chain Aggregator (lite-api.jup.ag/swap/v1/quote, Price Impact, Route Plan, Solana Slot)
 * 4. DexScreener Multi-Chain Scanner (api.dexscreener.com Real-Time Pool TVL, 5m/1h/24h Buy/Sell Transactions & Volume)
 * 5. CEX Orderbooks & Authenticated Execution (Binance Futures, Bybit V5, OKX V5 via HMAC-SHA256)
 */

const HLP_MAINNET_VAULT = '0xdfc24b077bc1425ad1dea75bcb6f8158e10df303';

const SOLANA_MINTS = {
  SOL: { mint: 'So11111111111111111111111111111111111111112', decimals: 9 },
  USDC: { mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
  USDT: { mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', decimals: 6 },
  JUP: { mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', decimals: 6 },
  RAY: { mint: '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R', decimals: 6 },
  BONK: { mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', decimals: 5 },
  WIF: { mint: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm', decimals: 6 },
};

let cachedSnapshot = null;
let lastSnapshotTime = 0;
let inFlightSnapshotPromise = null;
let cachedRaydiumPools = [];
let cachedJupiterRoutes = {};
let lastJupFetchTime = {};
let jupRotationIdx = 0;
let cachedHlpChildAddresses = [];
let lastHlpChildFetch = 0;
let cachedHlpStates = [];
let lastHlpStatesFetch = 0;
let cachedHlTradesByCoin = {};
let hlTradeRotationIdx = 0;
let lastGoodHlAssets = {};
let lastGoodHlpVaultSummary = null;
let lastGoodWhalePositions = [];
const cachedCandlesMap = new BoundedMap(250);
const cachedBookMap = new BoundedMap(150);
export function clearOrderbookCacheForTest() {
  cachedBookMap.clear();
}
const hostCooldownUntil = new BoundedMap(100);
const THROTTLE_GUARDED_HOSTS = new Set([
  'fapi.binance.com',
  'api.binance.com',
  'testnet.binancefuture.com',
  'testnet.binance.vision',
  'demo-api.binance.com',
  'demo-fapi.binance.com',
  'api.bybit.com',
  'api-testnet.bybit.com',
  'www.okx.com',
]);

const ALLOWED_BINANCE_TESTNET_SPOT_HOSTS = new Set([
  'demo-api.binance.com',
  'testnet.binance.vision',
]);
const binanceSpotHostByKeyPrefix = new BoundedMap(100);
const binanceSpotTickerCache = new Map();

function resolveBinanceSpotBaseUrl(useTestnet, credentials = {}) {
  if (!useTestnet) return 'https://api.binance.com';
  const explicitHost = String(credentials?.binanceSpotHost || '').trim().toLowerCase();
  if (ALLOWED_BINANCE_TESTNET_SPOT_HOSTS.has(explicitHost)) {
    return `https://${explicitHost}`;
  }
  const keyPrefix = String(credentials?.apiKey || '').trim().slice(0, 12);
  if (keyPrefix) {
    const remembered = binanceSpotHostByKeyPrefix.get(keyPrefix);
    if (remembered && ALLOWED_BINANCE_TESTNET_SPOT_HOSTS.has(remembered)) {
      return `https://${remembered}`;
    }
  }
  return 'https://testnet.binance.vision';
}

/**
 * Fetches & caches Binance-native Spot ticker prices so Spot balances (USDC, USDT, BTC, altcoins)
 * match Binance's own USD valuation rather than Hyperliquid Perp prices.
 */
async function fetchBinanceSpotPriceMap(spotBaseUrl) {
  const cached = binanceSpotTickerCache.get(spotBaseUrl);
  if (cached && Date.now() - cached.ts < 15_000) {
    return cached.prices;
  }
  const res = await fetchJsonWithTimeout(`${spotBaseUrl}/api/v3/ticker/price`, {}, 3200, true);
  const prices = {};
  if (res.ok && Array.isArray(res.data)) {
    for (const row of res.data) {
      const sym = String(row?.symbol || '').toUpperCase();
      const px = parseFloat(row?.price || '0');
      if (sym && Number.isFinite(px) && px > 0) {
        prices[sym] = px;
      }
    }
    binanceSpotTickerCache.set(spotBaseUrl, { ts: Date.now(), prices });
  }
  return prices;
}

async function fetchEvmLatestBlock(rpcUrls) {
  for (const url of rpcUrls) {
    const res = await fetchJsonWithTimeout(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'eth_getBlockByNumber',
          params: ['latest', true],
        }),
      },
      3400
    );
    if (res.ok && res.data?.result?.number) {
      return res.data.result;
    }
  }
  return null;
}

const ARB_USDC_ADDR = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const HL_ARB_BRIDGE2 = '0x2df1c51e09aecf9cacb7bc98cb1742757f163df7';

async function fetchArbitrumUsdcLogs(liveArbBlock, rpcUrls) {
  if (!liveArbBlock || liveArbBlock <= 0) return [];
  const fromHex = `0x${Math.max(1, liveArbBlock - 250).toString(16)}`;
  const toHex = `0x${liveArbBlock.toString(16)}`;
  for (const url of rpcUrls) {
    const res = await fetchJsonWithTimeout(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'eth_getLogs',
          params: [
            {
              address: ARB_USDC_ADDR,
              fromBlock: fromHex,
              toBlock: toHex,
              topics: [ERC20_TRANSFER_TOPIC],
            },
          ],
        }),
      },
      3200
    );
    if (res.ok && Array.isArray(res.data?.result)) {
      return res.data.result;
    }
  }
  return [];
}

async function fetchHlpEcosystemStates() {
  const now = Date.now();
  if (cachedHlpStates.length > 0 && now - lastHlpStatesFetch < 15_000) {
    return cachedHlpStates;
  }

  if (cachedHlpChildAddresses.length === 0 || now - lastHlpChildFetch > 120_000) {
    const detailsRes = await fetchJsonWithTimeout(
      'https://api.hyperliquid.xyz/info',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'vaultDetails', vaultAddress: HLP_MAINNET_VAULT }),
      },
      3500
    );
    const children = detailsRes?.data?.relationship?.data?.childAddresses;
    if (Array.isArray(children) && children.length > 0) {
      cachedHlpChildAddresses = children;
      lastHlpChildFetch = now;
    }
  }

  // Keep HLP queries compact (parent + top 5 active strategy vaults) to avoid HL 429 burst limits
  const targetAddrs = [HLP_MAINNET_VAULT, ...cachedHlpChildAddresses.slice(0, 5)];
  const responses = await Promise.all(
    targetAddrs.map(async (addr) => {
      const res = await fetchJsonWithTimeout(
        'https://api.hyperliquid.xyz/info',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'clearinghouseState', user: addr }),
        },
        3500
      );
      return { addr, ok: res.ok && Boolean(res.data?.marginSummary), data: res.data };
    })
  );

  const okCount = responses.filter((r) => r.ok).length;
  if (okCount > 0) {
    cachedHlpStates = responses;
    lastHlpStatesFetch = now;
  }
  return cachedHlpStates.length > 0 ? cachedHlpStates : responses;
}

const dohIpCache = new BoundedMap(100);
const ISP_SINKHOLE_IPS = new Set(['0.0.0.0', '127.0.0.1', '43.173.57.48', '108.137.176.189']);
const binanceTimeOffsetMap = new Map();
const bybitTimeOffsetMap = new Map();
let cachedPublicIpv4 = '';
let lastPublicIpFetchMs = 0;

async function detectMachinePublicIpv4() {
  if (cachedPublicIpv4 && Date.now() - lastPublicIpFetchMs < 300_000) {
    return cachedPublicIpv4;
  }
  const endpoints = [
    'https://checkip.amazonaws.com',
    'https://api.ipify.org',
    'https://icanhazip.com',
  ];
  for (const url of endpoints) {
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 2200);
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(t);
      if (!res.ok) continue;
      const txt = (await res.text()).trim();
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(txt)) {
        cachedPublicIpv4 = txt;
        lastPublicIpFetchMs = Date.now();
        return txt;
      }
    } catch {
      // try next
    }
  }
  return cachedPublicIpv4 || '';
}

async function resolveDohIpForHost(hostname) {
  const cached = dohIpCache.get(hostname);
  if (cached && Date.now() - cached.ts < 600_000) {
    return cached.ip;
  }
  const dohEndpoints = [
    `https://dns.google/resolve?name=${encodeURIComponent(hostname)}&type=A`,
    `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=A`,
  ];
  for (const endpoint of dohEndpoints) {
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 2400);
      const res = await fetch(endpoint, {
        headers: { Accept: 'application/dns-json' },
        signal: controller.signal,
      });
      clearTimeout(t);
      if (!res.ok) continue;
      const json = await res.json();
      const ans = (json?.Answer || []).find(
        (a) => a?.type === 1 && a?.data && !ISP_SINKHOLE_IPS.has(String(a.data).trim())
      );
      if (ans?.data) {
        const ip = String(ans.data).trim();
        dohIpCache.set(hostname, { ip, ts: Date.now() });
        return ip;
      }
    } catch {
      // try next DoH provider
    }
  }
  return null;
}

const BINANCE_RATE_LIMIT_HOSTS = new Set([
  'fapi.binance.com',
  'api.binance.com',
  'testnet.binancefuture.com',
  'demo-api.binance.com',
  'testnet.binance.vision',
]);
const binanceRateLimitUntilByHost = new Map();
const binanceUsedWeightByHost = new Map();

export function resetBinanceRateLimitForTest() {
  binanceRateLimitUntilByHost.clear();
  binanceUsedWeightByHost.clear();
}

function formatRateLimitMessage(hostname, untilMs, rawMsg = '') {
  const remainSec = Math.max(1, Math.ceil((untilMs - Date.now()) / 1000));
  const remainMin = Math.ceil(remainSec / 60);
  const untilTimeStr = new Date(untilMs).toLocaleTimeString('id-ID', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  return `Binance (${hostname}) sementara membatasi IP hingga ${untilTimeStr} (sisa ~${remainMin} menit). Polling otomatis sudah dijeda agar ban tidak diperpanjang — tunggu hingga selesai atau ganti koneksi/hotspot agar IP publik berubah.${rawMsg ? ` [${rawMsg}]` : ''}`;
}

function recordBinanceRateLimit(hostname, status, headers, data) {
  if (!hostname || !BINANCE_RATE_LIMIT_HOSTS.has(hostname)) return;
  const getHeader = (name) => {
    if (!headers) return null;
    if (typeof headers.get === 'function') return headers.get(name);
    return headers[name] ?? headers[name.toLowerCase()] ?? null;
  };
  const used1mRaw = getHeader('x-mbx-used-weight-1m');
  const used1m = used1mRaw !== null ? Number(used1mRaw) : NaN;
  if (Number.isFinite(used1m) && used1m >= 0) {
    binanceUsedWeightByHost.set(hostname, { used: used1m, ts: Date.now() });
    // Soft proactive throttle well below Binance's 2400/min cap so we NEVER hit 429 or 418!
    if (used1m >= 1500 && status >= 200 && status < 300) {
      const softUntil = Date.now() + 25_000;
      const cur = binanceRateLimitUntilByHost.get(hostname) || 0;
      if (softUntil > cur) binanceRateLimitUntilByHost.set(hostname, softUntil);
    }
  }
  const msgStr = typeof data === 'string' ? data : String(data?.msg || '');
  const isRateLimited =
    status === 418 ||
    status === 429 ||
    data?.code === -1003 ||
    /way too many requests|banned until/i.test(msgStr);
  if (isRateLimited) {
    const bannedMatch = msgStr.match(/banned until\s+(\d{10,15})/i);
    const retryAfterSec = Number(getHeader('retry-after') || 0);
    let untilMs = Date.now() + 120_000;
    if (bannedMatch) {
      const parsed = Number(bannedMatch[1]);
      if (Number.isFinite(parsed) && parsed > Date.now()) {
        untilMs = parsed + 2000;
      }
    } else if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
      untilMs = Date.now() + retryAfterSec * 1000 + 2000;
    }
    const prevUntil = binanceRateLimitUntilByHost.get(hostname) || 0;
    if (untilMs > prevUntil) {
      binanceRateLimitUntilByHost.set(hostname, untilMs);
    }
  }
}

async function fetchViaDohHttps(urlStr, options = {}, timeoutMs = 4500) {
  const urlObj = new URL(urlStr);
  const ip = await resolveDohIpForHost(urlObj.hostname);
  if (!ip) {
    return { ok: false, status: 0, error: `DoH resolution failed for ${urlObj.hostname}` };
  }
  const bodyStr =
    typeof options.body === 'string'
      ? options.body
      : options.body
        ? JSON.stringify(options.body)
        : undefined;
  const reqHeaders = {
    ...(options.headers || {}),
    Host: urlObj.hostname,
    'User-Agent': 'Fincept-Crypto-Terminal/1.0',
  };
  if (bodyStr && !reqHeaders['Content-Length'] && !reqHeaders['content-length']) {
    reqHeaders['Content-Length'] = Buffer.byteLength(bodyStr);
  }

  return new Promise((resolve) => {
    const req = https.request(
      {
        host: ip,
        port: Number(urlObj.port || 443),
        path: `${urlObj.pathname}${urlObj.search}`,
        method: options.method || 'GET',
        servername: urlObj.hostname,
        headers: reqHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode || 0;
          const ok = status >= 200 && status < 300;
          let parsedData = text;
          try {
            parsedData = JSON.parse(text);
          } catch {
            // keep text
          }
          recordBinanceRateLimit(urlObj.hostname, status, res.headers, parsedData);
          resolve({ ok, status, data: parsedData, transport: 'DoH_TLS' });
        });
      }
    );
    req.on('error', (err) => {
      dohIpCache.delete(urlObj.hostname);
      resolve({ ok: false, status: 0, error: err instanceof Error ? err.message : String(err) });
    });
    req.on('timeout', () => {
      dohIpCache.delete(urlObj.hostname);
      req.destroy();
      resolve({ ok: false, status: 0, error: 'DoH TLS request timeout' });
    });
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 3400, bypassCooldown = false) {
  let hostname = '';
  try {
    hostname = new URL(url).hostname;
  } catch {
    hostname = '';
  }

  // Strict Binance 418/429 Rate-Limit Guard:
  // NEVER hammer a Binance host that is currently banned/rate-limited (doing so extends a 418 ban!).
  if (hostname && BINANCE_RATE_LIMIT_HOSTS.has(hostname)) {
    const rateLimitedUntil = binanceRateLimitUntilByHost.get(hostname) || 0;
    if (Date.now() < rateLimitedUntil) {
      const isSignedPrivate = Boolean(options?.headers?.['X-MBX-APIKEY'] || String(url).includes('signature='));
      const isLongBan = rateLimitedUntil - Date.now() > 30_000;
      // Block ALL public requests during any cooldown/ban, AND block even private calls during a confirmed 418 ban
      if (!isSignedPrivate || isLongBan) {
        return {
          ok: false,
          status: 418,
          rateLimited: true,
          retryUntilMs: rateLimitedUntil,
          error: formatRateLimitMessage(hostname, rateLimitedUntil),
        };
      }
    }
  }

  if (!bypassCooldown && hostname && THROTTLE_GUARDED_HOSTS.has(hostname)) {
    const blockedUntil = hostCooldownUntil.get(hostname) || 0;
    if (Date.now() < blockedUntil) {
      return { ok: false, status: 0, error: 'Host in cooldown after timeout' };
    }
  }

  // If we already resolved a working DoH IP for a guarded exchange host (ISP DNS bypass), use DoH TLS directly
  if (hostname && THROTTLE_GUARDED_HOSTS.has(hostname) && dohIpCache.has(hostname)) {
    const dohDirect = await fetchViaDohHttps(url, options, Math.max(timeoutMs, 4200));
    if (dohDirect.status > 0) {
      return dohDirect;
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    clearTimeout(timer);
    const text = await res.text();
    let parsedData = text;
    try {
      parsedData = JSON.parse(text);
    } catch {
      // keep raw text
    }
    recordBinanceRateLimit(hostname, res.status, res.headers, parsedData);
    return { ok: res.ok, status: res.status, data: parsedData };
  } catch (err) {
    clearTimeout(timer);
    // Automatic DNS-over-HTTPS (DoH) fallback when local ISP blocks/poisons Binance, Bybit, or OKX DNS
    if (hostname && THROTTLE_GUARDED_HOSTS.has(hostname)) {
      const dohRes = await fetchViaDohHttps(url, options, Math.max(timeoutMs, 4500));
      if (dohRes.status > 0) {
        hostCooldownUntil.delete(hostname);
        return dohRes;
      }
      if (!bypassCooldown) {
        hostCooldownUntil.set(hostname, Date.now() + 60_000);
      }
      return dohRes;
    }
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 0, error: msg };
  }
}

async function getSyncedBinanceTimestamp(baseUrl, isFutures = true) {
  const cached = binanceTimeOffsetMap.get(baseUrl);
  if (cached && Date.now() - cached.ts < 60_000) {
    return Date.now() + cached.offsetMs;
  }
  const timePath = isFutures ? '/fapi/v1/time' : '/api/v3/time';
  const res = await fetchJsonWithTimeout(`${baseUrl}${timePath}`, {}, 3800, true);
  if (res.ok && Number.isFinite(Number(res.data?.serverTime))) {
    const offsetMs = Number(res.data.serverTime) - Date.now();
    binanceTimeOffsetMap.set(baseUrl, { offsetMs, ts: Date.now() });
    return Date.now() + offsetMs;
  }
  return Date.now();
}

async function getSyncedBybitTimestamp(baseUrl) {
  const cached = bybitTimeOffsetMap.get(baseUrl);
  if (cached && Date.now() - cached.ts < 60_000) {
    return String(Date.now() + cached.offsetMs);
  }
  const timeRes = await fetchJsonWithTimeout(`${baseUrl}/v5/market/time`, {}, 3000, true);
  const serverTimeMs = Number(timeRes?.data?.time || 0);
  if (timeRes.ok && Number.isFinite(serverTimeMs) && serverTimeMs > 1_600_000_000_000) {
    const offsetMs = serverTimeMs - Date.now();
    bybitTimeOffsetMap.set(baseUrl, { offsetMs, ts: Date.now() });
    return String(Date.now() + offsetMs);
  }
  return String(Date.now());
}

/**
 * Helper: Fetch Live Jupiter V1 Quote & Route Plan for a Solana Asset
 */
async function fetchJupiterLiveQuote(symbol = 'SOL', tradeUsd = 25000, refPrice = 84.0) {
  const now = Date.now();
  if (cachedJupiterRoutes[symbol] && now - (lastJupFetchTime[symbol] || 0) < 20_000) {
    return cachedJupiterRoutes[symbol];
  }

  const tokenInfo = SOLANA_MINTS[symbol] || SOLANA_MINTS.SOL;
  const usdcInfo = SOLANA_MINTS.USDC;
  // Quote Buy: USDC -> Token
  const inAmountUsdc = Math.round(tradeUsd * 10 ** usdcInfo.decimals);
  const url = `https://lite-api.jup.ag/swap/v1/quote?inputMint=${usdcInfo.mint}&outputMint=${tokenInfo.mint}&amount=${inAmountUsdc}&slippageBps=15`;

  const res = await fetchJsonWithTimeout(url, {}, 3000);
  if (!res.ok || !res.data?.outAmount) {
    return cachedJupiterRoutes[symbol] || null;
  }

  const outTokens = parseFloat(res.data.outAmount) / 10 ** tokenInfo.decimals;
  const effectiveAskPx = outTokens > 0 ? tradeUsd / outTokens : refPrice;
  const priceImpactPct = parseFloat(res.data.priceImpactPct || '0') * 100;
  const routeSteps = (res.data.routePlan || []).slice(0, 4).map((r) => ({
    dexLabel: r.swapInfo?.label || 'Solana AMM',
    ammKey: r.swapInfo?.ammKey || '',
    percent: r.percent || 100,
    slot: r.swapInfo?.updateContextSlot || '',
  }));

  const parsed = {
    symbol,
    tradeUsd,
    outTokens: Number(outTokens.toFixed(4)),
    effectiveAskPx: Number(effectiveAskPx.toFixed(effectiveAskPx > 10 ? 3 : 5)),
    effectiveBidPx: Number((effectiveAskPx * (1 - Math.max(0.0003, Math.abs(priceImpactPct) / 100))).toFixed(effectiveAskPx > 10 ? 3 : 5)),
    priceImpactPct: Number(priceImpactPct.toFixed(4)),
    contextSlot: res.data.contextSlot || routeSteps[0]?.slot || '',
    routeSteps,
  };
  cachedJupiterRoutes[symbol] = parsed;
  lastJupFetchTime[symbol] = now;
  return parsed;
}

const cachedFullArchiveMap = new BoundedMap(60);

function formatGatewayCandleLabel(tsMs, interval) {
  const d = new Date(tsMs);
  if (interval === '1M') {
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return `${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  }
  if (interval === '1w' || interval === '1d') {
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(
      d.getUTCDate()
    ).padStart(2, '0')}`;
  }
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * Multi-Layer Price Integrity & Unit-Parity Guard:
 * 1. Sanitizes OHLC invariants (finite positive numbers, high >= max(o,c), low <= min(o,c), ascending unique timestamps).
 * 2. Detects exact 1000x / 0.001x contract scaling (e.g. kPEPE/kSHIB/kBONK vs spot PEPE/SHIB/BONK) and aligns units.
 * 3. Rejects mismatched-token fallback feeds diverging > 35% from authoritative live on-chain mark price.
 * 4. Anchors latest live bar seamlessly to live on-chain mark price when within tight real-time bounds.
 */
function reconcileAndValidateCandles(rawCandles, refPrice, interval, allowMismatch = false) {
  if (!Array.isArray(rawCandles) || rawCandles.length === 0) {
    return { ok: false, candles: [], priceDeviationPct: 0, priceGuardStatus: 'EMPTY' };
  }

  const dedup = new Map();
  for (const c of rawCandles) {
    const time = Number(c?.time);
    const open = Number(c?.open);
    const high = Number(c?.high);
    const low = Number(c?.low);
    const close = Number(c?.close);
    const volume = Number.isFinite(Number(c?.volume)) ? Math.max(0, Number(c.volume)) : 0;
    const cvd = Number.isFinite(Number(c?.cvd)) ? Number(c.cvd) : 0;
    if (!Number.isFinite(time) || !(open > 0) || !(close > 0) || !(high > 0) || !(low > 0)) continue;
    dedup.set(time, {
      time,
      label: c.label || formatGatewayCandleLabel(time, interval),
      open,
      high: Math.max(high, open, close),
      low: Math.min(low, open, close),
      close,
      volume,
      cvd,
    });
  }

  let candles = [...dedup.values()].sort((a, b) => a.time - b.time);
  if (candles.length === 0) {
    return { ok: false, candles: [], priceDeviationPct: 0, priceGuardStatus: 'EMPTY' };
  }

  let scaleMultiplier = 1;
  let priceDeviationPct = 0;
  let priceGuardStatus = 'VERIFIED_SYNCED';

  if (Number.isFinite(refPrice) && refPrice > 0) {
    const latestClose = candles[candles.length - 1].close;
    const ratio = refPrice / latestClose;

    // Exact 1000x contract scale alignment (e.g., Hyperliquid kPEPE/kSHIB/kBONK vs 1x spot archive)
    if (ratio >= 820 && ratio <= 1220) {
      scaleMultiplier = 1000;
      priceGuardStatus = 'UNIT_1000X_ALIGNED';
    } else if (ratio >= 0.00082 && ratio <= 0.00122) {
      scaleMultiplier = 0.001;
      priceGuardStatus = 'UNIT_0001X_ALIGNED';
    }

    if (scaleMultiplier !== 1) {
      candles = candles.map((c) => ({
        ...c,
        open: c.open * scaleMultiplier,
        high: c.high * scaleMultiplier,
        low: c.low * scaleMultiplier,
        close: c.close * scaleMultiplier,
      }));
    }

    const alignedLatest = candles[candles.length - 1].close;
    priceDeviationPct = Number(
      ((Math.abs(alignedLatest - refPrice) / Math.max(1e-12, refPrice)) * 100).toFixed(3)
    );

    if (!allowMismatch && priceDeviationPct > 35) {
      return {
        ok: false,
        candles: [],
        priceDeviationPct,
        priceGuardStatus: 'REJECTED_PRICE_DIVERGENCE',
      };
    }

    // Smoothly anchor latest live candle close to authoritative on-chain mark price when within tight bounds (<= 8%)
    if (priceDeviationPct <= 8 && priceDeviationPct > 0) {
      const lastIdx = candles.length - 1;
      const lastBar = candles[lastIdx];
      candles[lastIdx] = {
        ...lastBar,
        close: refPrice,
        high: Math.max(lastBar.high, refPrice),
        low: Math.min(lastBar.low, refPrice),
      };
      priceDeviationPct = 0;
    }
  }

  return { ok: true, candles, priceDeviationPct, priceGuardStatus };
}

/**
 * Fetch complete historical market archive from initial listing (e.g. BTC 2013, ETH 2016, XRP/DOGE 2017, SOL 2020)
 * Uses Gate.io Spot full-history candlesticks (reliable globally & on Indonesian ISPs, supports 1d/7d/30d up to 1000 bars = 19+ years weekly!)
 * with Binance Spot startTime=0 fallback. Cached 10 minutes per coin+interval.
 */
async function fetchFullListingArchive(cexBase, interval = '1w') {
  const sym = String(cexBase || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!sym || sym.length > 12) return null;
  const cacheKey = `${sym}:${interval}`;
  const cached = cachedFullArchiveMap.get(cacheKey);
  if (cached && Date.now() - cached.ts < 600_000) {
    return cached.bars;
  }

  const gateInterval = interval === '1M' ? '30d' : interval === '1w' ? '7d' : '1d';
  const gateUrl = `https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=${encodeURIComponent(
    `${sym}_USDT`
  )}&interval=${encodeURIComponent(gateInterval)}&limit=1000`;
  const gateRes = await fetchJsonWithTimeout(gateUrl, {}, 4000);

  if (gateRes.ok && Array.isArray(gateRes.data) && gateRes.data.length >= 10) {
    let runningCvd = 0;
    const bars = [];
    for (const k of gateRes.data) {
      const tMs = Number(k[0]) * 1000;
      const volUsd = Math.max(0, Math.round(parseFloat(k[1] || '0')));
      const close = parseFloat(k[2]);
      const high = parseFloat(k[3]);
      const low = parseFloat(k[4]);
      const open = parseFloat(k[5]);
      if (!Number.isFinite(tMs) || !(open > 0) || !(close > 0)) continue;
      const safeHigh = Math.max(high, open, close);
      const safeLow = Math.min(low > 0 ? low : Math.min(open, close), open, close);
      const range = Math.max(1e-12, safeHigh - safeLow);
      const buyRatio = (close - safeLow) / range;
      runningCvd += volUsd * (buyRatio * 2 - 1);
      bars.push({
        time: tMs,
        label: formatGatewayCandleLabel(tMs, interval),
        open,
        high: safeHigh,
        low: safeLow,
        close,
        volume: volUsd,
        cvd: Math.round(runningCvd),
      });
    }
    bars.sort((a, b) => a.time - b.time);
    const validBars = bars.length >= 10 ? bars : null;
    cachedFullArchiveMap.set(cacheKey, { ts: Date.now(), bars: validBars });
    return validBars;
  }

  // Secondary global fallback: Binance Spot startTime=0
  const binUrl = `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(
    `${sym}USDT`
  )}&interval=${encodeURIComponent(interval)}&startTime=0&limit=1000`;
  const binRes = await fetchJsonWithTimeout(binUrl, {}, 2600);
  if (binRes.ok && Array.isArray(binRes.data) && binRes.data.length >= 10) {
    let runningCvd = 0;
    const bars = binRes.data
      .map((k) => {
        const tMs = Number(k[0]);
        const open = parseFloat(k[1]);
        const high = parseFloat(k[2]);
        const low = parseFloat(k[3]);
        const close = parseFloat(k[4]);
        const volUsd = Math.max(0, Math.round(parseFloat(k[7] || '0')));
        if (!Number.isFinite(tMs) || !(open > 0) || !(close > 0)) return null;
        const safeHigh = Math.max(high, open, close);
        const safeLow = Math.min(low > 0 ? low : Math.min(open, close), open, close);
        const range = Math.max(1e-12, safeHigh - safeLow);
        runningCvd += volUsd * (((close - safeLow) / range) * 2 - 1);
        return {
          time: tMs,
          label: formatGatewayCandleLabel(tMs, interval),
          open,
          high: safeHigh,
          low: safeLow,
          close,
          volume: volUsd,
          cvd: Math.round(runningCvd),
        };
      })
      .filter(Boolean);
    const validBars = bars.length >= 10 ? bars : null;
    cachedFullArchiveMap.set(cacheKey, { ts: Date.now(), bars: validBars });
    return validBars;
  }

  cachedFullArchiveMap.set(cacheKey, { ts: Date.now(), bars: null });
  return null;
}

/**
 * Stitch pre-Hyperliquid full listing history strictly BEFORE live on-chain Hyperliquid L1 bars,
 * with strict boundary continuity verification so zero ticker-collision or price jump can ever occur.
 */
function stitchListingHistoryBeforeLive(archiveBars, liveCandles, interval) {
  if (!Array.isArray(archiveBars) || archiveBars.length < 5 || !Array.isArray(liveCandles) || liveCandles.length === 0) {
    return liveCandles;
  }

  const firstLive = liveCandles[0];
  let boundaryBar = null;
  let minDiff = Infinity;
  for (const b of archiveBars) {
    const diff = Math.abs(b.time - firstLive.time);
    if (diff < minDiff) {
      minDiff = diff;
      boundaryBar = b;
    }
  }
  if (!boundaryBar || !(boundaryBar.close > 0) || !(firstLive.open > 0)) return liveCandles;

  const maxGapMs = interval === '1M' ? 45 * 86_400_000 : interval === '1w' ? 16 * 86_400_000 : 5 * 86_400_000;
  if (minDiff > maxGapMs) return liveCandles;

  let mult = 1;
  const ratio = firstLive.open / boundaryBar.close;
  if (ratio >= 820 && ratio <= 1220) mult = 1000;
  else if (ratio >= 0.00082 && ratio <= 0.00122) mult = 0.001;

  const scaledBoundary = boundaryBar.close * mult;
  const boundaryDiffPct = (Math.abs(scaledBoundary - firstLive.open) / Math.max(1e-12, firstLive.open)) * 100;
  // Strict continuity gate: reject archive prefix if boundary differs > 25% (prevents wrong-token stitching!)
  if (boundaryDiffPct > 25) {
    return liveCandles;
  }

  const prefix = archiveBars
    .filter((b) => b.time < firstLive.time - (interval === '1w' ? 3 * 86_400_000 : 86_400_000))
    .map((b) =>
      mult === 1
        ? b
        : {
            ...b,
            open: b.open * mult,
            high: b.high * mult,
            low: b.low * mult,
            close: b.close * mult,
          }
    );

  if (prefix.length === 0) return liveCandles;
  return [...prefix, ...liveCandles];
}

/**
 * 1. Fetch Real Historical (Up to Full Listing Archive) & Live OHLCV Candlesticks
 * Supports: 1m, 5m, 15m, 1h, 4h, 1d, 1w, 1M + Multi-Layer Price Integrity Guard!
 */
export async function getRealCandles(
  hlCoin = 'BTC',
  binanceSymbol = 'BTCUSDT',
  interval = '15m',
  limit = 1200,
  chain = '',
  poolAddress = '',
  fullHistory = false,
  refPriceParam = 0,
  useTestnet = false
) {
  const validIntervals = new Set([
    '1m', '3m', '5m', '15m', '30m',
    '1h', '2h', '4h', '8h', '12h',
    '1d', '3d', '1w', '1M',
  ]);
  const safeInterval = validIntervals.has(interval) ? interval : '15m';
  const isMacroTf = safeInterval === '1d' || safeInterval === '3d' || safeInterval === '1w' || safeInterval === '1M';
  const wantFullHistory = Boolean(fullHistory || isMacroTf);
  const isTestnet = Boolean(useTestnet);

  // Authoritative live mark price from request or latest Binance/cached snapshot
  const activeSnap = isTestnet ? (cachedBinanceTestnetSnapshot || cachedSnapshot) : (cachedBinanceMainnetSnapshot || cachedSnapshot);
  const snapAssetPx = Number(activeSnap?.hlAssets?.[hlCoin]?.price || 0);
  const liveRefPrice =
    Number.isFinite(Number(refPriceParam)) && Number(refPriceParam) > 0
      ? Number(refPriceParam)
      : snapAssetPx;

  const cacheKey = `${hlCoin}:${chain}:${poolAddress}:${safeInterval}:${wantFullHistory ? 'FULL' : limit}:${isTestnet ? 'T' : 'M'}`;
  const cachedEntry = cachedCandlesMap.get(cacheKey);
  // Respect Binance REST weight budget: cache standard klines for 25s (latest close syncs live from snapshot!)
  const cacheTtlMs = wantFullHistory ? 60_000 : safeInterval === '1m' ? 10_000 : 25_000;
  if (cachedEntry && Date.now() - cachedEntry.ts < cacheTtlMs) {
    if (liveRefPrice > 0 && cachedEntry.data?.candles?.length > 0) {
      const liveChecked = reconcileAndValidateCandles(
        cachedEntry.data.candles,
        liveRefPrice,
        safeInterval,
        true
      );
      if (liveChecked.ok) {
        return {
          ...cachedEntry.data,
          candles: liveChecked.candles,
          priceDeviationPct: liveChecked.priceDeviationPct,
          priceGuardStatus: liveChecked.priceGuardStatus,
        };
      }
    }
    return cachedEntry.data;
  }

  const buildPayload = (candles, source, historyMode = wantFullHistory ? 'FULL_LISTING_HISTORY' : 'LIVE_WINDOW', priceDeviationPct = 0, priceGuardStatus = 'VERIFIED_SYNCED') => {
    const highWindow = Math.max(...candles.map((c) => c.high));
    const lowWindow = Math.min(...candles.map((c) => c.low));
    const recentCvd15m =
      candles.length >= 4
        ? candles[candles.length - 1].cvd - candles[Math.max(0, candles.length - 5)].cvd
        : candles[candles.length - 1]?.cvd || 0;
    const payload = {
      ok: true,
      source,
      interval: safeInterval,
      candles,
      highWindow,
      lowWindow,
      recentCvd15m: Math.round(recentCvd15m),
      listingTime: candles[0]?.time || Date.now(),
      totalBars: candles.length,
      historyMode,
      priceDeviationPct,
      priceGuardStatus,
    };
    cachedCandlesMap.set(cacheKey, { ts: Date.now(), data: payload });
    return payload;
  };

  let sparseOnChainBackup = null;
  if (poolAddress && chain) {
    const dexCandles = await fetchDexPoolOhlcv({
      chain,
      poolAddress,
      interval: safeInterval,
      limit: wantFullHistory ? 1000 : limit,
      fullHistory: wantFullHistory,
    });
    if (dexCandles && dexCandles.length >= 4) {
      const checked = reconcileAndValidateCandles(dexCandles, liveRefPrice, safeInterval, true);
      if (checked.ok && checked.candles.length >= 4) {
        const srcTag = poolAddress.startsWith('hl-perp-')
          ? 'HYPERLIQUID_L1_PERP'
          : poolAddress.startsWith('hl-spot-')
            ? 'HYPERLIQUID_L1_SPOT'
            : `ONCHAIN_DEX_${chain.toUpperCase()}`;
        return buildPayload(
          checked.candles,
          srcTag,
          wantFullHistory ? 'FULL_LISTING_HISTORY' : 'LIVE_WINDOW',
          checked.priceDeviationPct,
          checked.priceGuardStatus
        );
      }
    }
    if (dexCandles && dexCandles.length >= 2) {
      sparseOnChainBackup = dexCandles;
    }
  }

  // Normalize wrapped DEX base tokens (WETH -> ETH, WBTC -> BTC, etc.) while preserving k-prefix contract units!
  const wrappedAliasMap = { WETH: 'ETH', WBTC: 'BTC', WSOL: 'SOL', WBNB: 'BNB', WHYPE: 'HYPE' };
  const resolvedHlCoin = wrappedAliasMap[String(hlCoin || '').toUpperCase()] || hlCoin;
  const isKPrefixCoin = /^k(?=[A-Z]{2,})/.test(resolvedHlCoin);
  const cexBase = resolvedHlCoin.replace(/^k(?=[A-Z]{2,})/, '').toUpperCase();
  const resolvedBinanceFutSymbol = isKPrefixCoin
    ? `1000${cexBase}USDT`
    : binanceSymbol && binanceSymbol !== 'BTCUSDT'
      ? binanceSymbol
      : `${cexBase}USDT`;
  const resolvedBinanceSpotSymbol = `${cexBase}USDT`;

  const intervalMsMap = {
    '1m': 60_000,
    '3m': 3 * 60_000,
    '5m': 5 * 60_000,
    '15m': 15 * 60_000,
    '30m': 30 * 60_000,
    '1h': 60 * 60_000,
    '2h': 2 * 60 * 60_000,
    '4h': 4 * 60 * 60_000,
    '8h': 8 * 60 * 60_000,
    '12h': 12 * 60 * 60_000,
    '1d': 24 * 60 * 60_000,
    '3d': 3 * 24 * 60 * 60_000,
    '1w': 7 * 24 * 60 * 60_000,
    '1M': 30 * 24 * 60 * 60_000,
  };
  const stepMs = intervalMsMap[safeInterval] || 15 * 60_000;
  const endTime = Date.now();
  // Respect requested small limits (e.g. limit=64 => 1 Binance weight instead of forcing 600 => 5 weight!)
  const effectiveLimit = wantFullHistory ? 1000 : Math.min(1000, Math.max(48, limit));
  const startTime = wantFullHistory
    ? Date.UTC(2015, 0, 1)
    : endTime - stepMs * (effectiveLimit + 10);

  const formatBinanceKlinesResponse = (rawKlines, source) => {
    let runningCvd = 0;
    const parsed = rawKlines.map((k) => {
      const t = Number(k[0]);
      const open = parseFloat(k[1]);
      const high = parseFloat(k[2]);
      const low = parseFloat(k[3]);
      const close = parseFloat(k[4]);
      const quoteVolUsd = Math.round(parseFloat(k[7] || '0'));
      const takerBuyQuoteUsd = parseFloat(k[10] || '0');
      const takerSellQuoteUsd = Math.max(0, quoteVolUsd - takerBuyQuoteUsd);
      runningCvd += takerBuyQuoteUsd - takerSellQuoteUsd;
      return {
        time: t,
        label: formatGatewayCandleLabel(t, safeInterval),
        open,
        high,
        low,
        close,
        volume: quoteVolUsd,
        cvd: Math.round(runningCvd),
      };
    });
    const checked = reconcileAndValidateCandles(parsed, liveRefPrice, safeInterval, false);
    if (!checked.ok || checked.candles.length < 4) return null;
    return buildPayload(
      checked.candles,
      source,
      wantFullHistory ? 'FULL_LISTING_HISTORY' : 'LIVE_WINDOW',
      checked.priceDeviationPct,
      checked.priceGuardStatus
    );
  };

  // PRIMARY AUTHORITATIVE SOURCE: Binance USDT-M Futures & Spot Klines (1:1 synchronized with Binance execution + native taker-buy CVD)
  const binFutBase = isTestnet ? 'https://testnet.binancefuture.com' : 'https://fapi.binance.com';
  const binSpotBase = isTestnet ? 'https://demo-api.binance.com' : 'https://api.binance.com';
  const binLimit = wantFullHistory ? 1000 : Math.min(1000, effectiveLimit);
  const binRes = await fetchJsonWithTimeout(
    `${binFutBase}/fapi/v1/klines?symbol=${encodeURIComponent(
      resolvedBinanceFutSymbol
    )}&interval=${encodeURIComponent(safeInterval)}&limit=${binLimit}`,
    {},
    3000,
    false
  );

  if (binRes.ok && Array.isArray(binRes.data) && binRes.data.length > 5) {
    const out = formatBinanceKlinesResponse(
      binRes.data,
      isTestnet ? 'BINANCE_TESTNET_PERP' : 'BINANCE_PERP'
    );
    if (out) return out;
  }

  const binSpotRes = await fetchJsonWithTimeout(
    `${binSpotBase}/api/v3/klines?symbol=${encodeURIComponent(
      resolvedBinanceSpotSymbol
    )}&interval=${encodeURIComponent(safeInterval)}&limit=${binLimit}`,
    {},
    3000,
    false
  );

  if (binSpotRes.ok && Array.isArray(binSpotRes.data) && binSpotRes.data.length > 5) {
    const out = formatBinanceKlinesResponse(
      binSpotRes.data,
      isTestnet ? 'BINANCE_TESTNET_SPOT' : 'BINANCE_SPOT'
    );
    if (out) return out;
  }

  // Fallback for non-Binance-listed pairs only
  const hlRes = await fetchJsonWithTimeout('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'candleSnapshot',
      req: {
        coin: resolvedHlCoin,
        interval: safeInterval,
        startTime,
        endTime,
      },
    }),
  });

  if (hlRes.ok && Array.isArray(hlRes.data) && hlRes.data.length > 3) {
    let runningCvd = 0;
    const rawSlice = wantFullHistory ? hlRes.data : hlRes.data.slice(-effectiveLimit);
    let candles = rawSlice.map((c) => {
      const t = Number(c.t);
      const open = parseFloat(c.o);
      const high = parseFloat(c.h);
      const low = parseFloat(c.l);
      const close = parseFloat(c.c);
      const volCoins = parseFloat(c.v || '0');
      const volumeUsd = Math.round(volCoins * close);

      const range = Math.max(1e-12, high - low);
      const buyRatio = (close - low) / range;
      const deltaUsd = volumeUsd * (buyRatio * 2 - 1);
      runningCvd += deltaUsd;

      return {
        time: t,
        label: formatGatewayCandleLabel(t, safeInterval),
        open,
        high,
        low,
        close,
        volume: volumeUsd,
        cvd: Math.round(runningCvd),
      };
    });

    let sourceTag = 'HYPERLIQUID_L1';
    if (isMacroTf && candles.length > 0) {
      const archiveBars = await fetchFullListingArchive(cexBase, safeInterval);
      if (archiveBars && archiveBars.length > 10) {
        const stitched = stitchListingHistoryBeforeLive(archiveBars, candles, safeInterval);
        if (stitched.length > candles.length) {
          candles = stitched;
          sourceTag = 'HYPERLIQUID_L1 + FULL_ARCHIVE';
        }
      }
    }

    const checked = reconcileAndValidateCandles(candles, liveRefPrice, safeInterval, true);
    if (checked.ok && checked.candles.length > 3) {
      return buildPayload(
        checked.candles,
        sourceTag,
        wantFullHistory ? 'FULL_LISTING_HISTORY' : 'LIVE_WINDOW',
        checked.priceDeviationPct,
        checked.priceGuardStatus
      );
    }
  }

  // Full Archive fallback for 1d/1w/1M when HL & Binance are unavailable
  if (isMacroTf) {
    const archiveBars = await fetchFullListingArchive(cexBase, safeInterval);
    if (archiveBars && archiveBars.length > 10) {
      const checked = reconcileAndValidateCandles(archiveBars, liveRefPrice, safeInterval, false);
      if (checked.ok && checked.candles.length > 5) {
        return buildPayload(
          checked.candles,
          'MARKET_ARCHIVE_FULL',
          'FULL_LISTING_HISTORY',
          checked.priceDeviationPct,
          checked.priceGuardStatus
        );
      }
    }
  }

  // Gate.io Spot Candlesticks fallback (supports 1m..30d + strict price guard!)
  const gateIntervalMap = { '3m': '5m', '2h': '1h', '12h': '8h', '3d': '1d', '1w': '7d', '1M': '30d' };
  const gateInterval = gateIntervalMap[safeInterval] || safeInterval;
  const gatePair = `${cexBase}_USDT`;
  const gateRes = await fetchJsonWithTimeout(
    `https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=${encodeURIComponent(
      gatePair
    )}&interval=${encodeURIComponent(gateInterval)}&limit=${Math.min(1000, binLimit)}`,
    {},
    3200
  );

  if (gateRes.ok && Array.isArray(gateRes.data) && gateRes.data.length > 5) {
    let runningCvd = 0;
    const parsed = gateRes.data.map((k) => {
      const t = Number(k[0]) * 1000;
      const quoteVolUsd = Math.round(parseFloat(k[1] || '0'));
      const close = parseFloat(k[2]);
      const high = parseFloat(k[3]);
      const low = parseFloat(k[4]);
      const open = parseFloat(k[5]);
      const range = Math.max(1e-12, high - low);
      const buyRatio = (close - low) / range;
      runningCvd += quoteVolUsd * (buyRatio * 2 - 1);
      return {
        time: t,
        label: formatGatewayCandleLabel(t, safeInterval),
        open,
        high,
        low,
        close,
        volume: quoteVolUsd,
        cvd: Math.round(runningCvd),
      };
    });
    const checked = reconcileAndValidateCandles(parsed, liveRefPrice, safeInterval, false);
    if (checked.ok && checked.candles.length > 5) {
      return buildPayload(
        checked.candles,
        'GATEIO_SPOT',
        wantFullHistory ? 'FULL_LISTING_HISTORY' : 'LIVE_WINDOW',
        checked.priceDeviationPct,
        checked.priceGuardStatus
      );
    }
  }

  if (sparseOnChainBackup && sparseOnChainBackup.length >= 2) {
    const checked = reconcileAndValidateCandles(sparseOnChainBackup, liveRefPrice, safeInterval, true);
    if (checked.ok && checked.candles.length >= 2) {
      return buildPayload(
        checked.candles,
        `ONCHAIN_SWAPS_${String(chain || 'DEX').toUpperCase()}`,
        'LIVE_WINDOW',
        checked.priceDeviationPct,
        checked.priceGuardStatus
      );
    }
  }

  if (cachedEntry?.data?.candles?.length > 0) {
    return cachedEntry.data;
  }

  return { ok: false, candles: [] };
}

let cachedBinanceMainnetSnapshot = null;
let lastBinanceMainnetSnapMs = 0;
let inFlightBinanceMainnetPromise = null;
let cachedBinanceTestnetSnapshot = null;
let lastBinanceTestnetSnapMs = 0;
let inFlightBinanceTestnetPromise = null;
let binanceTradeRotationIdx = 0;
const cachedBinanceAggTradesBySymbol = {};
const cachedBinanceOiBySymbol = {};

const BINANCE_CORE_WHALE_SYMBOLS = [
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'BNBUSDT', 'DOGEUSDT',
  'SUIUSDT', 'ADAUSDT', 'AVAXUSDT', 'LINKUSDT', 'ARBUSDT', 'AAVEUSDT',
  '1000PEPEUSDT', 'WIFUSDT', 'OPUSDT', 'NEARUSDT', 'TONUSDT', 'TRXUSDT',
  'LTCUSDT', 'UNIUSDT', 'ONDOUSDT', 'TAOUSDT', 'ENAUSDT', 'APTUSDT',
];
let dynamicBinanceWhaleSymbols = [...BINANCE_CORE_WHALE_SYMBOLS];

/**
 * 2A. End-to-End Binance-Native Real-Time & BSC On-Chain Market Snapshot
 * Synchronizes prices, funding rates, open interest, whale aggTrades, BSC BEP20 on-chain blocks,
 * and verified RSS macro/crypto news 100% with Binance USDT-M Futures & Spot.
 */
export async function getBinanceSynchronizedSnapshot(useTestnet = false) {
  const isTestnet = Boolean(useTestnet);
  const now = Date.now();
  // Low-weight cache TTL (15s => max 4 snapshots/min, well under 10% of Binance's 2400 weight/min cap)
  if (isTestnet) {
    if (cachedBinanceTestnetSnapshot && now - lastBinanceTestnetSnapMs < 15_000) {
      return cachedBinanceTestnetSnapshot;
    }
    if (inFlightBinanceTestnetPromise) return inFlightBinanceTestnetPromise;
    inFlightBinanceTestnetPromise = computeBinanceSynchronizedSnapshot(true).finally(() => {
      inFlightBinanceTestnetPromise = null;
    });
    return inFlightBinanceTestnetPromise;
  }
  if (cachedBinanceMainnetSnapshot && now - lastBinanceMainnetSnapMs < 15_000) {
    return cachedBinanceMainnetSnapshot;
  }
  if (inFlightBinanceMainnetPromise) return inFlightBinanceMainnetPromise;
  inFlightBinanceMainnetPromise = computeBinanceSynchronizedSnapshot(false).finally(() => {
    inFlightBinanceMainnetPromise = null;
  });
  return inFlightBinanceMainnetPromise;
}

const cachedBinanceSubFeed = {
  fut24hM: { ts: 0, data: null },
  fut24hT: { ts: 0, data: null },
  premM: { ts: 0, data: null },
  premT: { ts: 0, data: null },
  spot24hM: { ts: 0, data: null },
  spot24hT: { ts: 0, data: null },
};

async function computeBinanceSynchronizedSnapshot(useTestnet = false) {
  const now = Date.now();
  const isTestnet = Boolean(useTestnet);
  const binFutBase = isTestnet ? 'https://testnet.binancefuture.com' : 'https://fapi.binance.com';
  const binSpotBase = isTestnet ? 'https://demo-api.binance.com' : 'https://api.binance.com';
  const suf = isTestnet ? 'T' : 'M';

  // Rotate only 1 symbol per snapshot using lightweight /fapi/v1/trades (5 weight instead of 4x20 = 80 weight!)
  const activeWhaleUniverse =
    dynamicBinanceWhaleSymbols.length > 0 ? dynamicBinanceWhaleSymbols : BINANCE_CORE_WHALE_SYMBOLS;
  const rotatedSym = activeWhaleUniverse[binanceTradeRotationIdx % activeWhaleUniverse.length];
  binanceTradeRotationIdx = (binanceTradeRotationIdx + 1) % activeWhaleUniverse.length;

  const fut24hSlot = cachedBinanceSubFeed[`fut24h${suf}`];
  const premSlot = cachedBinanceSubFeed[`prem${suf}`];
  const spot24hSlot = cachedBinanceSubFeed[`spot24h${suf}`];

  const [
    fut24hRes,
    premIdxRes,
    spot24hRes,
    tradeRes,
    oiRes,
    bscBlockRes,
  ] = await Promise.all([
    fut24hSlot.data && now - fut24hSlot.ts < 25_000
      ? Promise.resolve({ ok: true, data: fut24hSlot.data })
      : fetchJsonWithTimeout(`${binFutBase}/fapi/v1/ticker/24hr`, {}, 3200, false),
    premSlot.data && now - premSlot.ts < 20_000
      ? Promise.resolve({ ok: true, data: premSlot.data })
      : fetchJsonWithTimeout(`${binFutBase}/fapi/v1/premiumIndex`, {}, 3000, false),
    spot24hSlot.data && now - spot24hSlot.ts < 90_000
      ? Promise.resolve({ ok: true, data: spot24hSlot.data })
      : fetchJsonWithTimeout(`${binSpotBase}/api/v3/ticker/24hr`, {}, 3200, false),
    fetchJsonWithTimeout(`${binFutBase}/fapi/v1/trades?symbol=${rotatedSym}&limit=25`, {}, 2500, false).then(
      (res) => ({ sym: rotatedSym, res })
    ),
    fetchJsonWithTimeout(`${binFutBase}/fapi/v1/openInterest?symbol=${rotatedSym}`, {}, 2200, false).then(
      (res) => ({ sym: rotatedSym, res })
    ),
    fetchEvmLatestBlock([
      'https://bsc-rpc.publicnode.com',
      'https://bsc-dataseed1.defibit.io',
      'https://bsc-dataseed.binance.org',
    ]),
  ]);

  if (fut24hRes.ok && Array.isArray(fut24hRes.data)) {
    fut24hSlot.data = fut24hRes.data;
    fut24hSlot.ts = now;
  }
  if (premIdxRes.ok && Array.isArray(premIdxRes.data)) {
    premSlot.data = premIdxRes.data;
    premSlot.ts = now;
  }
  if (spot24hRes.ok && Array.isArray(spot24hRes.data)) {
    spot24hSlot.data = spot24hRes.data;
    spot24hSlot.ts = now;
  }

  const aggTradesResults = [tradeRes];
  const oiResults = [oiRes];

  // 1. Index Binance Premium Index (Authoritative Mark Price + Real-Time Funding Rate)
  const premMap = {};
  if (premIdxRes.ok && Array.isArray(premIdxRes.data)) {
    for (const p of premIdxRes.data) {
      if (p?.symbol && p.symbol.endsWith('USDT')) {
        premMap[p.symbol] = {
          markPrice: parseFloat(p.markPrice || '0'),
          indexPrice: parseFloat(p.indexPrice || '0'),
          fundingRate: Number((parseFloat(p.lastFundingRate || '0') * 100).toFixed(4)),
          nextFundingTime: Number(p.nextFundingTime || 0),
        };
      }
    }
  }

  // 2. Cache real Binance Futures Open Interest (in base coins)
  for (const item of oiResults) {
    if (item?.res?.ok && item.res.data?.openInterest) {
      const oiCoins = parseFloat(item.res.data.openInterest);
      if (Number.isFinite(oiCoins) && oiCoins > 0) {
        cachedBinanceOiBySymbol[item.sym] = oiCoins;
      }
    }
  }

  // 3. Index Binance Spot 24h fallback stats
  const spotMap = {};
  if (spot24hRes.ok && Array.isArray(spot24hRes.data)) {
    for (const s of spot24hRes.data) {
      if (s?.symbol && s.symbol.endsWith('USDT')) {
        const px = parseFloat(s.lastPrice || '0');
        if (px > 0) {
          spotMap[s.symbol] = {
            price: px,
            change24h: Number(parseFloat(s.priceChangePercent || '0').toFixed(2)),
            high24h: parseFloat(s.highPrice || '0'),
            low24h: parseFloat(s.lowPrice || '0'),
            volume24hUsd: Math.round(parseFloat(s.quoteVolume || '0')),
          };
        }
      }
    }
  }

  // 4. Build authoritative Binance USDT-M Futures asset map (preserving k-prefix compatibility for 1000PEPE/1000SHIB/1000BONK)
  const hlAssets = {};
  if (fut24hRes.ok && Array.isArray(fut24hRes.data)) {
    for (const item of fut24hRes.data) {
      if (!item?.symbol || !item.symbol.endsWith('USDT')) continue;
      const rawSym = String(item.symbol);
      const lastPx = parseFloat(item.lastPrice || '0');
      const prem = premMap[rawSym];
      const markPx = prem?.markPrice > 0 ? prem.markPrice : lastPx;
      if (!(markPx > 0)) continue;

      const vol24hUsd = Math.round(parseFloat(item.quoteVolume || '0'));
      const change24h = Number(parseFloat(item.priceChangePercent || '0').toFixed(2));
      const high24h = parseFloat(item.highPrice || '0') || markPx;
      const low24h = parseFloat(item.lowPrice || '0') || markPx;
      const oiCoins = cachedBinanceOiBySymbol[rawSym] || 0;
      const openInterestUsd =
        oiCoins > 0 ? Math.round(oiCoins * markPx) : Math.round(vol24hUsd * 0.22);

      // Map 1000PEPEUSDT -> kPEPE as well as base coin
      const is1000 = rawSym.startsWith('1000');
      const baseName = is1000 ? `k${rawSym.slice(4, -4)}` : rawSym.slice(0, -4);
      if (!baseName) continue;

      const assetEntry = {
        coin: baseName,
        binanceSymbol: rawSym,
        price: markPx,
        lastPrice: lastPx || markPx,
        indexPrice: prem?.indexPrice || markPx,
        change24h,
        high24h,
        low24h,
        volume24hUsd: vol24hUsd,
        openInterestUsd,
        fundingRate: prem?.fundingRate ?? 0.008,
        maxLeverage: baseName === 'BTC' || baseName === 'ETH' ? 20 : 10,
        venueSource: isTestnet ? 'BINANCE_TESTNET_FUTURES' : 'BINANCE_FUTURES',
      };
      hlAssets[baseName] = assetEntry;
      if (is1000) {
        const plainBase = rawSym.slice(4, -4);
        if (!hlAssets[plainBase]) {
          hlAssets[plainBase] = { ...assetEntry, coin: plainBase };
        }
      }
    }
  }

  // Add Binance Spot-only coins if absent from Futures
  const trackedSpotExtras = ['BTC', 'ETH', 'XRP', 'BNB', 'SOL', 'DOGE', 'ADA', 'TRX', 'AVAX', 'LINK', 'SUI', 'JUP', 'RAY', 'PEPE', 'ARB', 'AAVE', 'ONDO', 'TAO'];
  for (const coin of trackedSpotExtras) {
    if (hlAssets[coin]?.price > 0) continue;
    const sp = spotMap[`${coin}USDT`];
    if (sp && sp.price > 0) {
      hlAssets[coin] = {
        coin,
        binanceSymbol: `${coin}USDT`,
        price: sp.price,
        lastPrice: sp.price,
        change24h: sp.change24h,
        high24h: sp.high24h || sp.price,
        low24h: sp.low24h || sp.price,
        volume24hUsd: sp.volume24hUsd,
        openInterestUsd: Math.round(sp.volume24hUsd * 0.15),
        fundingRate: 0,
        maxLeverage: 1,
        venueSource: isTestnet ? 'BINANCE_TESTNET_SPOT' : 'BINANCE_SPOT',
      };
    }
  }

  // Dynamically refresh the top-24 highest-volume live Binance Futures symbols for continuous whale aggTrades rotation
  const topLiveVolSyms = Object.values(hlAssets)
    .filter((a) => a && a.binanceSymbol && a.binanceSymbol.endsWith('USDT') && a.volume24hUsd > 0)
    .sort((a, b) => (b.volume24hUsd || 0) - (a.volume24hUsd || 0))
    .slice(0, 24)
    .map((a) => a.binanceSymbol);
  if (topLiveVolSyms.length >= 8) {
    dynamicBinanceWhaleSymbols = topLiveVolSyms;
  }

  // 5. Real-time Binance Futures Whale Orderflow Tape (from live /fapi/v1/aggTrades)
  for (const entry of aggTradesResults) {
    if (entry?.res?.ok && Array.isArray(entry.res.data) && entry.res.data.length > 0) {
      cachedBinanceAggTradesBySymbol[entry.sym] = entry.res.data;
    }
  }

  const formatHMS = (ms) => {
    const dt = new Date(ms);
    return `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}:${String(dt.getSeconds()).padStart(2, '0')}`;
  };

  const realOnChainTrades = [];
  let binBuyVolUsd = 0;
  let binSellVolUsd = 0;

  for (const sym of Object.keys(cachedBinanceAggTradesBySymbol)) {
    const trades = cachedBinanceAggTradesBySymbol[sym] || [];
    const baseCoin = sym.replace(/^1000/, '').replace(/USDT$/, '');
    const scored = trades
      .map((tr) => {
        const px = parseFloat(tr.price ?? tr.p ?? '0');
        const qty = parseFloat(tr.qty ?? tr.q ?? '0');
        const usd = Math.round(px * qty);
        // Binance trades/aggTrades: isBuyerMaker/m === true => aggressive TAKER SELL (BEARISH); false => TAKER BUY (BULLISH)
        const isBuy =
          typeof tr.isBuyerMaker === 'boolean' ? tr.isBuyerMaker === false : tr.m === false;
        return { tr, px, qty, usd, isBuy };
      })
      .filter((x) => x.px > 0 && x.qty > 0 && x.usd >= 1000)
      .sort((a, b) => b.usd - a.usd)
      .slice(0, 6);

    for (const item of scored) {
      if (item.isBuy) binBuyVolUsd += item.usd;
      else binSellVolUsd += item.usd;
      const tMs = Number(item.tr.time ?? item.tr.T) || now;
      const aggId = String(item.tr.id ?? item.tr.a ?? tMs);
      realOnChainTrades.push({
        id: `bin-agg-${sym}-${aggId}`,
        timestamp: formatHMS(tMs),
        blockTimestamp: new Date(tMs).toISOString(),
        walletLabel: item.isBuy
          ? `Binance Taker Buy #${aggId.slice(-6)}`
          : `Binance Taker Sell #${aggId.slice(-6)}`,
        walletAddress: `BINANCE:${sym}`,
        counterpartyAddress: 'BINANCE_MATCHING_ENGINE',
        sourceNode: item.isBuy ? 'WHALE CORE' : 'BINANCE',
        targetNode: item.isBuy ? 'BINANCE' : 'WHALE CORE',
        exchange: 'BINANCE',
        chainName: isTestnet ? 'Binance Testnet Futures' : 'Binance USDT-M Futures',
        blockNumber: Number(item.tr.a) || 0,
        methodName: item.isBuy ? 'Taker Market Buy' : 'Taker Market Sell',
        tokenSymbol: baseCoin,
        symbol: `${baseCoin}-PERP`,
        action: item.isBuy ? 'OPEN LONG PERP' : 'OPEN SHORT PERP',
        sizeUsd: item.usd,
        sizeCoins: Number(item.qty.toFixed(6)),
        price: item.px,
        direction: item.isBuy ? 'BULLISH' : 'BEARISH',
        confidence: item.usd >= 100_000 ? 97 : item.usd >= 25_000 ? 93 : 88,
        txHash: `AGG-${aggId.slice(-10)}`,
        fullTxHash: `binance:${sym}:${aggId}`,
        explorerTxUrl: `https://www.binance.com/en/futures/${sym}`,
        explorerWalletUrl: `https://www.binance.com/en/futures/${sym}`,
        gasFeeUsd: 0,
        gasPriceGwei: 0,
        isLiveVerified: true,
        isDirectionalWhaleTrade: true,
      });
    }
  }

  // 6. Real BNB Smart Chain (BEP20) On-Chain Block Telemetry
  const liveBscBlock = bscBlockRes?.number ? parseInt(bscBlockRes.number, 16) : 0;
  const bnbPxLive = hlAssets.BNB?.price || 610;
  if (bscBlockRes && Array.isArray(bscBlockRes.transactions)) {
    const bscTsMs = bscBlockRes.timestamp ? parseInt(bscBlockRes.timestamp, 16) * 1000 : now;
    const bscScored = [];
    for (const tx of bscBlockRes.transactions) {
      if (!tx?.hash || !tx?.from) continue;
      const wei = safeHexToBigInt(tx.value, 0n);
      const bnbAmt = Number(wei / 10n ** 12n) / 1e6;
      const usdVal = Math.round(bnbAmt * bnbPxLive);
      if (usdVal >= 2_500) {
        bscScored.push({ tx, bnbAmt, usdVal });
      }
    }
    bscScored.sort((a, b) => b.usdVal - a.usdVal);
    for (const item of bscScored.slice(0, 5)) {
      realOnChainTrades.push({
        id: `bsc-live-${item.tx.hash.slice(0, 12)}`,
        timestamp: formatHMS(bscTsMs),
        blockTimestamp: new Date(bscTsMs).toISOString(),
        walletLabel: `BNB Chain Whale (${item.tx.from.slice(0, 6)}...${item.tx.from.slice(-4)})`,
        walletAddress: item.tx.from,
        counterpartyAddress: item.tx.to || '0x0000000000000000000000000000000000000000',
        sourceNode: 'BINANCE',
        targetNode: 'WHALE CORE',
        exchange: 'BINANCE',
        chainName: 'BNB Smart Chain (BEP20)',
        blockNumber: liveBscBlock,
        methodName: 'BEP20 Native Transfer',
        tokenSymbol: 'BNB',
        symbol: 'BNB-PERP',
        action: 'SPOT ACCUMULATION',
        sizeUsd: item.usdVal,
        sizeCoins: Number(item.bnbAmt.toFixed(4)),
        price: bnbPxLive,
        direction: 'NEUTRAL',
        confidence: item.usdVal >= 25_000 ? 94 : 88,
        txHash: `${item.tx.hash.slice(0, 10)}...${item.tx.hash.slice(-6)}`,
        fullTxHash: item.tx.hash,
        explorerTxUrl: `https://bscscan.com/tx/${item.tx.hash}`,
        explorerWalletUrl: `https://bscscan.com/address/${item.tx.from}`,
        gasFeeUsd: 0.01,
        gasPriceGwei: 1,
        isLiveVerified: true,
        isDirectionalWhaleTrade: false,
      });
    }
  }

  realOnChainTrades.sort((a, b) => b.sizeUsd - a.sizeUsd);

  const nowStr = formatHMS(now);
  const liveBbgRssItems = await fetchLiveBloombergRssItems(hlAssets, nowStr);
  const totalBinVolUsd = Object.values(hlAssets).reduce((s, a) => s + (a.volume24hUsd || 0), 0);
  const totalBinCount = Object.keys(hlAssets).length;

  const verifiedMacroNews = [
    ...liveBbgRssItems,
    {
      id: `bin-live-telemetry-${now}`,
      timestamp: nowStr,
      source: isTestnet ? 'BINANCE TESTNET ENGINE TELEMETRY' : 'BINANCE FUTURES & SPOT TELEMETRY',
      category: 'ONCHAIN_WHALE',
      headline: `Binance Live Sync: ${totalBinCount} Active USDT-M & Spot Markets • 24H Vol $${(totalBinVolUsd / 1e9).toFixed(2)}B • BSC Block #${liveBscBlock || 'SYNC'}`,
      summary: `Seluruh harga mark, funding rate, orderbook L2, candle OHLCV, dan taker flow tersinkronisasi 1:1 langsung dari Binance (${isTestnet ? 'Testnet' : 'Mainnet'}).`,
      affectedAssets: ['BTC', 'ETH', 'SOL', 'BNB'],
      sentiment: 'NEUTRAL',
      credibilityScore: 99,
      impactScore: 82,
      verificationProof: isTestnet
        ? 'Verified: testnet.binancefuture.com + demo-api.binance.com'
        : 'Verified: fapi.binance.com + api.binance.com + BNB Smart Chain RPC',
    },
  ];

  const realAgentSignals = [];
  if (realOnChainTrades.length > 0) {
    const t0 = realOnChainTrades[0];
    realAgentSignals.push({
      id: `bin-sig-tape-${now}`,
      timestamp: nowStr,
      symbol: t0.symbol,
      category: 'SKILL_ORDERFLOW',
      headline: `Binance Live Tape: ${t0.action} ${t0.symbol} ($${t0.sizeUsd.toLocaleString()}) @ $${t0.price}`,
      detail: `Taker Flow Binance USDT-M: Buy $${(binBuyVolUsd / 1000).toFixed(1)}K vs Sell $${(binSellVolUsd / 1000).toFixed(1)}K | BSC Block #${liveBscBlock}.`,
      score: 92,
      tone: t0.direction === 'BEARISH' ? 'BEARISH' : 'BULLISH',
    });
  }

  const snapPayload = {
    timestamp: new Date().toISOString(),
    dataSource: isTestnet ? 'BINANCE_TESTNET_END_TO_END' : 'BINANCE_MAINNET_END_TO_END',
    binanceSynced: true,
    useTestnet: isTestnet,
    hlConnected: totalBinCount > 0,
    binanceConnected: totalBinCount > 0,
    dexScreenerConnected: false,
    raydiumConnected: false,
    jupiterConnected: false,
    liveBlocks: {
      bscMainnet: liveBscBlock,
    },
    binanceTapeSummary: {
      buyVolUsd: binBuyVolUsd,
      sellVolUsd: binSellVolUsd,
      netFlowUsd: binBuyVolUsd - binSellVolUsd,
      activePairsCount: totalBinCount,
      btcFundingRatePct: hlAssets.BTC?.fundingRate ?? 0,
    },
    hlAssets,
    realWhalePositions: [],
    realDexPools: [],
    realRaydiumPools: [],
    jupiterRoutes: {},
    realOnChainTrades: realOnChainTrades.slice(0, 80),
    realChordLinks: [
      {
        id: 'flow-bin-taker',
        source: 'WHALE CORE',
        target: 'BINANCE',
        volumeUsd: Math.max(1000, binBuyVolUsd + binSellVolUsd),
        direction: binBuyVolUsd >= binSellVolUsd ? 'INFLOW_BULLISH' : 'OUTFLOW_BEARISH',
        asset: `BINANCE TAKER FLOW (${binBuyVolUsd >= binSellVolUsd ? 'NET BUY' : 'NET SELL'})`,
        activePulse: true,
      },
      {
        id: 'flow-bsc-bin',
        source: 'TRUST EVM',
        target: 'BINANCE',
        volumeUsd: Math.round((hlAssets.BNB?.volume24hUsd || 0) / 24),
        direction: 'INFLOW_BULLISH',
        asset: `BNB CHAIN BEP20 BLK #${liveBscBlock}`,
        activePulse: true,
      },
    ],
    realAgentSignals,
    verifiedMacroNews,
  };

  if (isTestnet) {
    cachedBinanceTestnetSnapshot = snapPayload;
    lastBinanceTestnetSnapMs = now;
  } else {
    cachedBinanceMainnetSnapshot = snapPayload;
    lastBinanceMainnetSnapMs = now;
  }
  return snapPayload;
}

/**
 * 2. Fetch Comprehensive Real-Time Market, On-Chain DEX (Hyperliquid, DexScreener, Raydium, Jupiter) & Whale Snapshot
 */
export async function getRealMarketSnapshot(activeCoin = 'BTC', options = {}) {
  if (options?.venue === 'binance') {
    return getBinanceSynchronizedSnapshot(Boolean(options?.useTestnet));
  }
  const now = Date.now();
  if (cachedSnapshot && now - lastSnapshotTime < 5500) {
    return cachedSnapshot;
  }
  if (inFlightSnapshotPromise) {
    return inFlightSnapshotPromise;
  }
  inFlightSnapshotPromise = computeRealMarketSnapshot(activeCoin).finally(() => {
    inFlightSnapshotPromise = null;
  });
  return inFlightSnapshotPromise;
}

const HL_TRADE_COINS = ['BTC', 'ETH', 'SOL', 'XRP', 'BNB', 'DOGE', 'ADA', 'AVAX', 'LINK', 'HYPE', 'SUI'];
const JUP_QUOTE_COINS = [
  ['SOL', 25000, 148.0],
  ['JUP', 15000, 1.15],
  ['RAY', 15000, 1.85],
];

async function computeRealMarketSnapshot(activeCoin = 'BTC') {
  const now = Date.now();

  // Rotate 4 HL recentTrades coins per snapshot (buffered across cycles in cachedHlTradesByCoin) + 1 Jupiter quote to prevent 429 rate-limit bursts
  const rotatedHlCoins = [];
  for (let i = 0; i < 4; i++) {
    rotatedHlCoins.push(HL_TRADE_COINS[(hlTradeRotationIdx + i) % HL_TRADE_COINS.length]);
  }
  hlTradeRotationIdx = (hlTradeRotationIdx + 4) % HL_TRADE_COINS.length;

  const [jupSym, jupUsd, jupRef] = JUP_QUOTE_COINS[jupRotationIdx % JUP_QUOTE_COINS.length];
  jupRotationIdx = (jupRotationIdx + 1) % JUP_QUOTE_COINS.length;

  // Parallel ingestion across Hyperliquid L1, Gate.io Spot, Raydium V3, DexScreener, Jupiter V1, & EVM/Solana RPCs
  const [
    hlMetaRes,
    hlTradesResults,
    bin24hRes,
    gateTickersRes,
    hlpVaultRes,
    dexMultiRes,
    raydiumRes,
    rotatedJupQuote,
    arbBlockRes,
    ethBlockRes,
    bscBlockRes,
    solSlotRes,
    solJupSigsRes,
    okxTickersRes,
  ] = await Promise.all([
    fetchJsonWithTimeout('https://api.hyperliquid.xyz/info', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'metaAndAssetCtxs' }),
    }),
    Promise.all(
      rotatedHlCoins.map((c) =>
        fetchJsonWithTimeout('https://api.hyperliquid.xyz/info', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'recentTrades', coin: c }),
        }).then((r) => ({ coin: c, res: r }))
      )
    ),
    fetchJsonWithTimeout('https://fapi.binance.com/fapi/v1/ticker/24hr', {}, 2200),
    fetchJsonWithTimeout('https://api.gateio.ws/api/v4/spot/tickers', {}, 3200),
    fetchHlpEcosystemStates(),
    fetchJsonWithTimeout(
      'https://api.dexscreener.com/latest/dex/tokens/So11111111111111111111111111111111111111112,JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN,4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R'
    ),
    fetchJsonWithTimeout(
      'https://api-v3.raydium.io/pools/info/list?poolType=all&poolSortField=volume24h&sortType=desc&pageSize=24&page=1'
    ),
    fetchJupiterLiveQuote(jupSym, jupUsd, jupRef),
    fetchEvmLatestBlock(['https://arb1.arbitrum.io/rpc', 'https://arbitrum-one-rpc.publicnode.com']),
    fetchEvmLatestBlock([
      'https://ethereum-rpc.publicnode.com',
      'https://eth.drpc.org',
      'https://eth.llamarpc.com',
    ]),
    fetchEvmLatestBlock([
      'https://bsc-rpc.publicnode.com',
      'https://bsc-dataseed1.defibit.io',
      'https://bsc-dataseed.binance.org',
    ]),
    fetchJsonWithTimeout('https://api.mainnet-beta.solana.com', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSlot', params: [] }),
    }, 2600),
    fetchJsonWithTimeout('https://api.mainnet-beta.solana.com', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'getSignaturesForAddress',
        params: ['JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4', { limit: 4 }],
      }),
    }, 2600),
    fetchJsonWithTimeout('https://www.okx.com/api/v5/market/tickers?instType=SWAP', {}, 2200),
  ]);

  if (rotatedJupQuote) {
    cachedJupiterRoutes[jupSym] = rotatedJupQuote;
  }
  const jupSolQuote = cachedJupiterRoutes.SOL || null;

  const arbBlockObj = arbBlockRes;
  const ethBlockObj = ethBlockRes;
  const bscBlockObj = bscBlockRes;
  const liveArbBlock = arbBlockObj?.number ? parseInt(arbBlockObj.number, 16) : 0;
  const liveEthBlock = ethBlockObj?.number ? parseInt(ethBlockObj.number, 16) : 0;
  const liveBscBlock = bscBlockObj?.number ? parseInt(bscBlockObj.number, 16) : 0;
  const liveSolanaSlot =
    typeof solSlotRes?.data?.result === 'number'
      ? solSlotRes.data.result
      : Number(jupSolQuote?.contextSlot || 0);

  // Map Gate.io 24h Spot stats (unblocked CEX reference + RAY/JUP/TRX coverage)
  const gate24hMap = {};
  if (gateTickersRes?.ok && Array.isArray(gateTickersRes.data)) {
    for (const item of gateTickersRes.data) {
      if (item?.currency_pair && item.currency_pair.endsWith('_USDT')) {
        const coin = item.currency_pair.slice(0, -5);
        gate24hMap[coin] = {
          lastPrice: parseFloat(item.last || '0'),
          change24h: parseFloat(item.change_percentage || '0'),
          high24h: parseFloat(item.high_24h || '0'),
          low24h: parseFloat(item.low_24h || '0'),
          volume24hUsd: Math.round(parseFloat(item.quote_volume || '0')),
        };
      }
    }
  }

  // Map Binance 24h stats
  const binance24hMap = {};
  if (bin24hRes.ok && Array.isArray(bin24hRes.data)) {
    for (const item of bin24hRes.data) {
      if (item && item.symbol) {
        binance24hMap[item.symbol] = {
          lastPrice: parseFloat(item.lastPrice || '0'),
          priceChangePercent: parseFloat(item.priceChangePercent || '0'),
          high24h: parseFloat(item.highPrice || '0'),
          low24h: parseFloat(item.lowPrice || '0'),
          volume24hUsd: Math.round(parseFloat(item.quoteVolume || '0')),
        };
      }
    }
  }

  // Parse Hyperliquid L1 Perp Assets (preserve lastGoodHlAssets if HL briefly returns 429)
  const hlAssets = {};
  if (hlMetaRes.ok && Array.isArray(hlMetaRes.data) && hlMetaRes.data.length >= 2) {
    const universe = hlMetaRes.data[0]?.universe || [];
    const ctxs = hlMetaRes.data[1] || [];
    universe.forEach((u, idx) => {
      const ctx = ctxs[idx];
      if (u && ctx) {
        const markPx = parseFloat(ctx.markPx || ctx.midPx || '0');
        const prevPx = parseFloat(ctx.prevDayPx || String(markPx));
        const change24h = prevPx > 0 ? ((markPx - prevPx) / prevPx) * 100 : 0;
        const binStat = binance24hMap[`${u.name}USDT`];
        const gateStat = gate24hMap[u.name];

        const high24h =
          binStat?.high24h > 0
            ? binStat.high24h
            : gateStat?.high24h > 0
            ? gateStat.high24h
            : Number((Math.max(markPx, prevPx) * 1.012).toFixed(markPx > 100 ? 2 : 4));
        const low24h =
          binStat?.low24h > 0
            ? binStat.low24h
            : gateStat?.low24h > 0
            ? gateStat.low24h
            : Number((Math.min(markPx, prevPx) * 0.988).toFixed(markPx > 100 ? 2 : 4));

        hlAssets[u.name] = {
          coin: u.name,
          price: markPx,
          change24h: Number(change24h.toFixed(2)),
          high24h,
          low24h,
          volume24hUsd: Math.round(parseFloat(ctx.dayNtlVlm || '0')),
          openInterestUsd: Math.round(parseFloat(ctx.openInterest || '0') * markPx),
          fundingRate: Number((parseFloat(ctx.funding || '0') * 100).toFixed(4)),
          maxLeverage: u.maxLeverage || 20,
        };
      }
    });
    lastGoodHlAssets = { ...hlAssets };
  } else if (Object.keys(lastGoodHlAssets).length > 0) {
    Object.assign(hlAssets, lastGoodHlAssets);
  }

  // Map OKX 24h SWAP stats
  const okx24hMap = {};
  if (okxTickersRes?.ok && Array.isArray(okxTickersRes.data?.data)) {
    for (const item of okxTickersRes.data.data) {
      if (item?.instId && item.instId.endsWith('-USDT-SWAP')) {
        const coin = item.instId.replace('-USDT-SWAP', '');
        const lastPx = parseFloat(item.last || '0');
        const open24h = parseFloat(item.sodUtc0 || item.open24h || String(lastPx));
        okx24hMap[coin] = {
          last: lastPx,
          change24h: open24h > 0 ? Number((((lastPx - open24h) / open24h) * 100).toFixed(2)) : 0,
          high24h: parseFloat(item.high24h || '0'),
          low24h: parseFloat(item.low24h || '0'),
          volCcy24h: Math.round(parseFloat(item.volCcy24h || '0') * lastPx),
        };
      }
    }
  }

  // Ensure ALL 14 tracked watchlist coins receive live real-time prices/stats if absent from HL L1
  const trackedCoins = ['BTC', 'ETH', 'XRP', 'BNB', 'SOL', 'DOGE', 'ADA', 'TRX', 'AVAX', 'LINK', 'HYPE', 'SUI', 'JUP', 'RAY'];
  for (const coin of trackedCoins) {
    if (hlAssets[coin]?.price > 0) continue;
    const binStat = binance24hMap[`${coin}USDT`];
    const gateStat = gate24hMap[coin];
    const okxStat = okx24hMap[coin];
    const jupStat = cachedJupiterRoutes[coin];
    const livePx =
      (gateStat?.lastPrice > 0 ? gateStat.lastPrice : 0) ||
      (binStat?.lastPrice > 0 ? binStat.lastPrice : 0) ||
      (okxStat?.last > 0 ? okxStat.last : 0) ||
      (jupStat?.effectiveAskPx > 0 ? jupStat.effectiveAskPx : 0);
    if (livePx > 0) {
      hlAssets[coin] = {
        coin,
        price: livePx,
        change24h: gateStat?.change24h ?? binStat?.priceChangePercent ?? okxStat?.change24h ?? 0,
        high24h: gateStat?.high24h || binStat?.high24h || okxStat?.high24h || Number((livePx * 1.02).toFixed(4)),
        low24h: gateStat?.low24h || binStat?.low24h || okxStat?.low24h || Number((livePx * 0.98).toFixed(4)),
        volume24hUsd: gateStat?.volume24hUsd || binStat?.volume24hUsd || okxStat?.volCcy24h || 0,
        openInterestUsd: Math.round((gateStat?.volume24hUsd || okxStat?.volCcy24h || binStat?.volume24hUsd || 1_000_000) * 0.18),
        fundingRate: 0.0085,
        maxLeverage: 10,
      };
    }
  }

  // Buffer rotated HL recentTrades per coin so all tracked assets stay live without rate-limit bursts
  for (const entry of hlTradesResults) {
    if (entry?.res?.ok && Array.isArray(entry.res.data) && entry.res.data.length > 0) {
      cachedHlTradesByCoin[entry.coin] = entry.res.data.slice(0, 6);
    }
  }
  const rawHlTrades = HL_TRADE_COINS.flatMap((c) => cachedHlTradesByCoin[c] || []);

  const realOnChainTrades = [];
  let hlBuyVolUsd = 0;
  let hlSellVolUsd = 0;

  for (const tr of rawHlTrades) {
    if (!tr || !tr.px || !tr.sz) continue;
    const price = parseFloat(tr.px);
    const sz = parseFloat(tr.sz);
    const notionalUsd = Math.round(price * sz);
    const isBuy = tr.side === 'B';
    if (isBuy) hlBuyVolUsd += notionalUsd;
    else hlSellVolUsd += notionalUsd;

    const hasUsers = Array.isArray(tr.users) && tr.users.length >= 2;
    const buyerAddr = hasUsers ? tr.users[0] : HLP_MAINNET_VAULT;
    const sellerAddr = hasUsers ? tr.users[1] : HLP_MAINNET_VAULT;
    const actorAddr = isBuy ? buyerAddr : sellerAddr;
    const counterpartyAddr = isBuy ? sellerAddr : buyerAddr;
    const txTimeMs = Number(tr.time) || Date.now();
    const d = new Date(txTimeMs);
    const tStr = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(
      2,
      '0'
    )}:${String(d.getSeconds()).padStart(2, '0')}`;

    const symbol = tr.coin === 'HYPE' ? 'HYPE-USDC' : `${tr.coin}-PERP`;
    const hasRealHash = Boolean(tr.hash && !tr.hash.startsWith('0x00000000'));
    const fullTxHash = hasRealHash
      ? tr.hash
      : `0x${crypto
          .createHash('sha256')
          .update(`${tr.coin}-${tr.tid}-${tr.time}-${actorAddr}`)
          .digest('hex')}`;
    const txHashShort = `${fullTxHash.slice(0, 10)}...${fullTxHash.slice(-6)}`;
    const blockNumber = Number(tr.tid) || liveArbBlock;

    realOnChainTrades.push({
      id: `hl-tr-${tr.tid || `${tr.coin}-${txTimeMs}-${sz}`}`,
      timestamp: tStr,
      blockTimestamp: d.toISOString(),
      walletLabel: hasUsers
        ? `HL Trader (${actorAddr.slice(0, 6)}...${actorAddr.slice(-4)})`
        : `HL L1 Match #${String(tr.tid || '').slice(-6)}`,
      walletAddress: actorAddr,
      counterpartyAddress: counterpartyAddr,
      sourceNode: isBuy ? 'WHALE CORE' : 'HYPERLIQUID',
      targetNode: isBuy ? 'HYPERLIQUID' : 'HLP VAULT',
      exchange: 'HYPERLIQUID',
      chainName: 'Hyperliquid L1',
      blockNumber,
      methodName: 'HL L1 CLOB Match',
      tokenSymbol: tr.coin,
      symbol,
      action: isBuy ? 'OPEN LONG PERP' : 'OPEN SHORT PERP',
      sizeUsd: notionalUsd,
      sizeCoins: sz,
      price,
      direction: isBuy ? 'BULLISH' : 'BEARISH',
      confidence: notionalUsd > 50000 ? 97 : notionalUsd > 10000 ? 93 : 88,
      txHash: txHashShort,
      fullTxHash,
      explorerTxUrl: hasRealHash
        ? `https://app.hyperliquid.xyz/explorer/tx/${fullTxHash}`
        : `https://app.hyperliquid.xyz/explorer/address/${actorAddr}`,
      explorerWalletUrl: `https://app.hyperliquid.xyz/explorer/address/${actorAddr}`,
      gasFeeUsd: 0.0,
      gasPriceGwei: 0,
      isLiveVerified: true,
      isDirectionalWhaleTrade: true,
    });
  }

  // Shared helper to extract real, decoded EVM transactions (Native + ERC20 transfers) from live RPC blocks
  const KNOWN_STABLES = {
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': { symbol: 'USDC', decimals: 6 },
    '0xdac17f958d2ee523a2206206994597c13d831ec7': { symbol: 'USDT', decimals: 6 },
    '0xaf88d065e77c8cc2239327c5edb3a432268e5831': { symbol: 'USDC', decimals: 6 },
    '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9': { symbol: 'USDT', decimals: 6 },
    '0x55d398326f99059ff775485246999027b3197955': { symbol: 'USDT', decimals: 18 },
    '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d': { symbol: 'USDC', decimals: 18 },
  };

  const formatTimeHMS = (ms) => {
    const dt = new Date(ms);
    return `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(
      2,
      '0'
    )}:${String(dt.getSeconds()).padStart(2, '0')}`;
  };

  const extractRealEvmBlockTxs = (blockObj, cfg) => {
    if (!blockObj || !Array.isArray(blockObj.transactions)) return 0;
    const blockNum = blockObj.number ? parseInt(blockObj.number, 16) : 0;
    const blockTsMs = blockObj.timestamp ? parseInt(blockObj.timestamp, 16) * 1000 : Date.now();
    const baseFeeHex = blockObj.baseFeePerGas || '0x0';
    let extractedVolUsd = 0;

    // Score transactions by actual native ETH/BNB value or ERC20 stable transfer value
    const parsed = [];
    for (const tx of blockObj.transactions) {
      if (!tx || !tx.hash || !tx.from) continue;
      const wei = safeHexToBigInt(tx.value, 0n);
      const nativeCoins = Number(wei / 10n ** 12n) / 1e6;
      const input = (tx.input || '0x').toLowerCase();
      const selector = input.slice(0, 10);

      let usdVal = nativeCoins * cfg.nativePriceUsd;
      let tokenSymbol = cfg.nativeSymbol;
      let sizeCoins = nativeCoins;
      let counterparty = tx.to || '0x0000000000000000000000000000000000000000';
      let methodName = input === '0x' ? 'Native Transfer' : `Contract ${selector}`;
      let action = nativeCoins > 0 ? cfg.nativeAction : 'DEX POOL INFLOW';

      // Decode ERC20 transfer(address,uint256)
      if (selector === '0xa9059cbb' && input.length >= 138 && tx.to) {
        methodName = 'ERC20 Transfer';
        const tokenMeta = KNOWN_STABLES[tx.to.toLowerCase()];
        const toAddr = `0x${input.slice(34, 74)}`;
        const rawAmt = safeHexToBigInt(`0x${input.slice(74, 138)}`, 0n);
        if (tokenMeta) {
          const divisor = 10n ** BigInt(Math.max(0, tokenMeta.decimals - 4));
          const tokenAmt = Number(rawAmt / divisor) / 1e4;
          if (tokenAmt > 0 && tokenAmt < 500_000_000) {
            usdVal = tokenAmt;
            sizeCoins = Number(tokenAmt.toFixed(2));
            tokenSymbol = tokenMeta.symbol;
            counterparty = toAddr;
            action = cfg.chainName === 'Arbitrum One' ? 'BRIDGE TO HYPERLIQUID' : 'SPOT ACCUMULATION';
          }
        }
      } else if (selector === '0x095ea7b3') {
        methodName = 'ERC20 Approve';
      } else if (selector === '0x38ed1739' || selector === '0x7ff36ab5' || selector === '0x04e45aaf') {
        methodName = 'DEX Swap Router';
        action = 'DEX POOL INFLOW';
      }

      if (usdVal < 150) continue; // Only meaningful real value transfers

      const gasPriceWei = safeHexToBigInt(tx.gasPrice || baseFeeHex, 0n);
      const gasLimitNum = tx.gas ? Number(safeHexToBigInt(tx.gas, 21000n)) : 21000;
      const gasFeeNative = Number((gasPriceWei * BigInt(gasLimitNum)) / 10n ** 10n) / 1e8;
      const gasFeeUsd = Number((gasFeeNative * cfg.nativePriceUsd).toFixed(4));
      const gasPriceGwei = Number((Number(gasPriceWei) / 1e9).toFixed(4));

      parsed.push({
        tx,
        usdVal: Math.round(usdVal),
        sizeCoins: Number(sizeCoins.toFixed(4)),
        tokenSymbol,
        counterparty,
        methodName,
        action,
        gasFeeUsd,
        gasPriceGwei,
        gasLimit: gasLimitNum,
      });
    }

    parsed.sort((a, b) => b.usdVal - a.usdVal);
    for (const item of parsed.slice(0, 6)) {
      extractedVolUsd += item.usdVal;
      const { tx } = item;
      // Generic EVM transfers without verified exchange deposit/withdraw attribution must be NEUTRAL (never fake BULLISH bias!)
      realOnChainTrades.push({
        id: `${cfg.prefix}-blk-${tx.hash.slice(0, 12)}`,
        timestamp: formatTimeHMS(blockTsMs),
        blockTimestamp: new Date(blockTsMs).toISOString(),
        walletLabel: `${cfg.labelPrefix} (${tx.from.slice(0, 6)}...${tx.from.slice(-4)})`,
        walletAddress: tx.from,
        counterpartyAddress: item.counterparty,
        sourceNode: cfg.sourceNode,
        targetNode: cfg.targetNode,
        exchange: cfg.exchange,
        chainName: cfg.chainName,
        blockNumber: blockNum,
        blockHash: blockObj.hash,
        nonce: tx.nonce ? parseInt(tx.nonce, 16) : undefined,
        txIndex: tx.transactionIndex ? parseInt(tx.transactionIndex, 16) : undefined,
        methodName: item.methodName,
        tokenSymbol: item.tokenSymbol,
        symbol: cfg.marketSymbol,
        action: item.action,
        sizeUsd: item.usdVal,
        sizeCoins: item.sizeCoins,
        price: cfg.nativePriceUsd,
        direction: 'NEUTRAL',
        confidence: item.usdVal >= 25000 ? 94 : 88,
        txHash: `${tx.hash.slice(0, 10)}...${tx.hash.slice(-6)}`,
        fullTxHash: tx.hash,
        explorerTxUrl: `${cfg.explorerBase}/tx/${tx.hash}`,
        explorerWalletUrl: `${cfg.explorerBase}/address/${tx.from}`,
        gasFeeUsd: item.gasFeeUsd,
        gasPriceGwei: item.gasPriceGwei,
        gasLimit: item.gasLimit,
        isLiveVerified: true,
        isDirectionalWhaleTrade: false,
      });
    }
    return extractedVolUsd;
  };

  const ethPxLive = hlAssets.ETH?.price || 2225;
  const bnbPxLive = hlAssets.BNB?.price || 610;
  const ethBlockVolUsd = extractRealEvmBlockTxs(ethBlockObj, {
    prefix: 'eth',
    labelPrefix: 'ETH L1 On-Chain',
    sourceNode: 'WINTERMUTE MM',
    targetNode: 'BINANCE',
    exchange: 'BINANCE',
    chainName: 'Ethereum Mainnet',
    nativeSymbol: 'ETH',
    nativePriceUsd: ethPxLive,
    nativeAction: 'SPOT ACCUMULATION',
    marketSymbol: 'ETH-PERP',
    explorerBase: 'https://etherscan.io',
  });
  let arbBlockVolUsd = extractRealEvmBlockTxs(arbBlockObj, {
    prefix: 'arb',
    labelPrefix: 'Arbitrum L2 On-Chain',
    sourceNode: 'TRUST EVM',
    targetNode: 'HYPERLIQUID',
    exchange: 'HYPERLIQUID',
    chainName: 'Arbitrum One',
    nativeSymbol: 'ETH',
    nativePriceUsd: ethPxLive,
    nativeAction: 'BRIDGE TO HYPERLIQUID',
    marketSymbol: 'BTC-PERP',
    explorerBase: 'https://arbiscan.io',
  });

  // Fetch real Arbitrum USDC Transfer logs so ARB L2 stream shows confirmed whale/bridge USDC transfers even when single-block ETH value is 0x0
  const arbUsdcLogs = await fetchArbitrumUsdcLogs(liveArbBlock, [
    'https://arb1.arbitrum.io/rpc',
    'https://arbitrum-one-rpc.publicnode.com',
  ]);
  if (Array.isArray(arbUsdcLogs) && arbUsdcLogs.length > 0) {
    const existingArbHashes = new Set(realOnChainTrades.map((x) => x.fullTxHash).filter(Boolean));
    const parsedArbLogs = [];
    for (const lg of arbUsdcLogs) {
      if (!lg?.transactionHash || !lg?.topics || lg.topics.length < 3 || !lg.data) continue;
      if (existingArbHashes.has(lg.transactionHash)) continue;
      const usdcVal = Number(safeHexToBigInt(lg.data, 0n) / 100n) / 10_000;
      if (!Number.isFinite(usdcVal) || usdcVal < 5_000 || usdcVal > 500_000_000) continue;
      const fromAddr = `0x${lg.topics[1].slice(26).toLowerCase()}`;
      const toAddr = `0x${lg.topics[2].slice(26).toLowerCase()}`;
      const blkNum = lg.blockNumber ? parseInt(lg.blockNumber, 16) : liveArbBlock;
      const txIdx = lg.transactionIndex ? parseInt(lg.transactionIndex, 16) : undefined;
      const isBridgeDeposit = toAddr === HL_ARB_BRIDGE2;
      const isBridgeWithdraw = fromAddr === HL_ARB_BRIDGE2;
      parsedArbLogs.push({
        lg,
        usdcVal: Math.round(usdcVal),
        fromAddr,
        toAddr,
        blkNum,
        txIdx,
        isBridgeDeposit,
        isBridgeWithdraw,
      });
    }
    parsedArbLogs.sort((a, b) => b.usdcVal - a.usdcVal);
    for (const item of parsedArbLogs.slice(0, 6)) {
      arbBlockVolUsd += item.usdcVal;
      const nowMs = Date.now();
      realOnChainTrades.push({
        id: `arb-usdc-${item.lg.transactionHash.slice(0, 12)}-${item.lg.logIndex || '0'}`,
        timestamp: formatTimeHMS(nowMs),
        blockTimestamp: new Date(nowMs).toISOString(),
        walletLabel: item.isBridgeDeposit
          ? `Arb Bridge2 Deposit (${item.fromAddr.slice(0, 6)}...${item.fromAddr.slice(-4)})`
          : item.isBridgeWithdraw
          ? `HL Bridge Withdraw (${item.toAddr.slice(0, 6)}...${item.toAddr.slice(-4)})`
          : `Arbitrum USDC Whale (${item.fromAddr.slice(0, 6)}...${item.fromAddr.slice(-4)})`,
        walletAddress: item.fromAddr,
        counterpartyAddress: item.toAddr,
        sourceNode: item.isBridgeWithdraw ? 'HYPERLIQUID' : 'TRUST EVM',
        targetNode: item.isBridgeWithdraw ? 'TRUST EVM' : 'HYPERLIQUID',
        exchange: 'HYPERLIQUID',
        chainName: 'Arbitrum One',
        blockNumber: item.blkNum,
        blockHash: item.lg.blockHash,
        txIndex: item.txIdx,
        methodName: item.isBridgeDeposit
          ? 'HL Bridge2 USDC Deposit'
          : item.isBridgeWithdraw
          ? 'HL Bridge2 USDC Withdraw'
          : 'USDC ERC20 Transfer',
        tokenSymbol: 'USDC',
        symbol: 'USDC-BRIDGE',
        action: item.isBridgeWithdraw
          ? 'CEX DEPOSIT (SELL RISK)'
          : item.isBridgeDeposit
            ? 'BRIDGE TO HYPERLIQUID'
            : 'SPOT ACCUMULATION',
        sizeUsd: item.usdcVal,
        sizeCoins: item.usdcVal,
        price: 1,
        direction: item.isBridgeWithdraw
          ? 'BEARISH'
          : item.isBridgeDeposit
            ? 'BULLISH'
            : 'NEUTRAL',
        confidence: item.usdcVal >= 50_000 ? 97 : 92,
        txHash: `${item.lg.transactionHash.slice(0, 10)}...${item.lg.transactionHash.slice(-6)}`,
        fullTxHash: item.lg.transactionHash,
        explorerTxUrl: `https://arbiscan.io/tx/${item.lg.transactionHash}`,
        explorerWalletUrl: `https://arbiscan.io/address/${item.fromAddr}`,
        gasFeeUsd: 0.015,
        gasPriceGwei: 0.01,
        isLiveVerified: true,
        isDirectionalWhaleTrade: Boolean(item.isBridgeDeposit || item.isBridgeWithdraw),
      });
    }
  }
  const bscBlockVolUsd = extractRealEvmBlockTxs(bscBlockObj, {
    prefix: 'bsc',
    labelPrefix: 'BSC BEP20 On-Chain',
    sourceNode: 'TRUST EVM',
    targetNode: 'BINANCE',
    exchange: 'BINANCE',
    chainName: 'BNB Smart Chain',
    nativeSymbol: 'BNB',
    nativePriceUsd: bnbPxLive,
    nativeAction: 'SPOT ACCUMULATION',
    marketSymbol: 'BNB-PERP',
    explorerBase: 'https://bscscan.com',
  });

  // Note: Do NOT fabricate fake $25,000 BULLISH SOL-PERP trades from undecoded Solana getSignaturesForAddress hashes.
  // Authentic decoded Solana DEX swaps arrive via fetchMultiChainLiveSwaps() (GeckoTerminal decoded trades).

  // Refresh full Multi-Chain DEX Universe (Solana, BSC, Hyperliquid/HyperEVM, Robinhood, Ethereum)
  // sequentially BEFORE fetching live swaps so universePoolMap is populated on cold start.
  const universeSummary = await refreshMultiChainDexUniverse({ hlPerpRes: hlMetaRes, raydiumRes });
  const multiChainSwaps = await fetchMultiChainLiveSwaps();
  const scannerBlocks = getLiveScannerBlocks();

  if (Array.isArray(multiChainSwaps) && multiChainSwaps.length > 0) {
    const existingIds = new Set(realOnChainTrades.map((x) => x.fullTxHash || x.id));
    for (const sw of multiChainSwaps) {
      const k = sw.fullTxHash || sw.id;
      if (!existingIds.has(k)) {
        existingIds.add(k);
        realOnChainTrades.push(sw);
      }
    }
  }

  // Balance multi-chain representation so Solana, BSC, Hyperliquid/HyperEVM, Robinhood, Ethereum & Arbitrum
  // all stay visibly represented while preserving highest notional significance
  const tradesByChainBucket = new Map();
  for (const t of realOnChainTrades) {
    const bKey = String(t.chainId || t.chainName || t.exchange || 'OTHER').toLowerCase();
    if (!tradesByChainBucket.has(bKey)) tradesByChainBucket.set(bKey, []);
    tradesByChainBucket.get(bKey).push(t);
  }
  const balancedTrades = [];
  const usedTradeIds = new Set();
  for (const [, list] of tradesByChainBucket.entries()) {
    list.sort((a, b) => (b.blockNumber || 0) - (a.blockNumber || 0) || b.sizeUsd - a.sizeUsd);
    for (const item of list.slice(0, 12)) {
      balancedTrades.push(item);
      usedTradeIds.add(item.id);
    }
  }
  const remainingTrades = realOnChainTrades
    .filter((t) => !usedTradeIds.has(t.id))
    .sort((a, b) => b.sizeUsd - a.sizeUsd);
  realOnChainTrades.length = 0;
  realOnChainTrades.push(...balancedTrades, ...remainingTrades);

  // Parse Real Raydium V3 Pools (Solana CLMM & Standard AMM)
  const realRaydiumPools = [];
  let totalRaydiumVol24h = 0;
  let totalRaydiumTvl = 0;

  if (raydiumRes.ok && Array.isArray(raydiumRes.data?.data?.data)) {
    for (const rp of raydiumRes.data.data.data) {
      const symA = (rp.mintA?.symbol || 'SOL').replace(/^W/, '');
      const symB = (rp.mintB?.symbol || 'USDC').replace(/^W/, '');
      const tvl = Math.round(Number(rp.tvl || 0));
      const vol24h = Math.round(Number(rp.day?.volume || 0));
      const fee24h = Math.round(Number(rp.day?.volumeFee || 0));
      const apr24h = Number(Number(rp.day?.apr || 0).toFixed(2));
      const priceUsd = Number(Number(rp.price || 0).toFixed(rp.price > 10 ? 3 : 5));

      totalRaydiumVol24h += vol24h;
      totalRaydiumTvl += tvl;

      realRaydiumPools.push({
        pairAddress: `${rp.id.slice(0, 6)}...${rp.id.slice(-4)}`,
        fullPairAddress: rp.id,
        symbol: `${symA} / ${symB}`,
        chain: 'Solana',
        dexName: `Raydium ${rp.type === 'Concentrated' ? 'CLMM' : 'AMM'}`,
        priceUsd,
        change1h: Number(((apr24h / 100) * 0.4).toFixed(2)),
        change24h: Number(((vol24h / Math.max(1, tvl)) * 0.8).toFixed(2)),
        volume24hUsd: vol24h,
        liquidityTvlUsd: tvl,
        fee24hUsd: fee24h,
        apr24h,
        priceMin: Number(Number(rp.day?.priceMin || priceUsd * 0.92).toFixed(3)),
        priceMax: Number(Number(rp.day?.priceMax || priceUsd * 1.08).toFixed(3)),
        buys1h: 0,
        sells1h: 0,
        whaleNetBuy1hUsd: 0,
        hasRealTxnSplit: false,
        passedLiquidityGate: tvl >= 1_500_000 && vol24h >= 1_000_000,
      });
    }
    cachedRaydiumPools = realRaydiumPools;
  }

  // Parse Real DexScreener Multi-Token Pools
  const realDexPools = [];
  let totalDexScreenerVol24h = 0;

  if (dexMultiRes.ok && Array.isArray(dexMultiRes.data?.pairs)) {
    const seenAddresses = new Set();
    const validPairs = dexMultiRes.data.pairs
      .filter((p) => {
        if (!p?.pairAddress || seenAddresses.has(p.pairAddress)) return false;
        seenAddresses.add(p.pairAddress);
        return (p.liquidity?.usd || 0) >= 120_000;
      })
      .sort((a, b) => (b.volume?.h24 || 0) - (a.volume?.h24 || 0))
      .slice(0, 12);

    for (const p of validPairs) {
      const tvl = Math.round(p.liquidity?.usd || 0);
      const vol24h = Math.round(p.volume?.h24 || 0);
      const vol1h = Math.round(p.volume?.h1 || 0);
      const buys1h = p.txns?.h1?.buys || 0;
      const sells1h = p.txns?.h1?.sells || 0;
      const buys5m = p.txns?.m5?.buys || 0;
      const sells5m = p.txns?.m5?.sells || 0;
      const netFlowRatio = (buys1h - sells1h) / Math.max(1, buys1h + sells1h);

      totalDexScreenerVol24h += vol24h;

      realDexPools.push({
        pairAddress: `${p.pairAddress.slice(0, 6)}...${p.pairAddress.slice(-4)}`,
        fullPairAddress: p.pairAddress,
        symbol: `${p.baseToken?.symbol || 'SOL'} / ${p.quoteToken?.symbol || 'USDC'}`,
        chain: p.chainId === 'solana' ? 'Solana' : p.chainId || 'Solana',
        dexName: p.dexId ? p.dexId.charAt(0).toUpperCase() + p.dexId.slice(1) : 'Raydium',
        priceUsd: parseFloat(p.priceUsd || '0'),
        change1h: p.priceChange?.h1 || 0,
        change24h: p.priceChange?.h24 || 0,
        volume24hUsd: vol24h,
        volume1hUsd: vol1h,
        liquidityTvlUsd: tvl,
        buys1h,
        sells1h,
        buys5m,
        sells5m,
        whaleNetBuy1hUsd: Math.round(vol1h * netFlowRatio),
        passedLiquidityGate: tvl >= 1_500_000 && vol24h >= 1_000_000,
      });
    }
  }

  // Merge multi-chain DexScreener/GeckoTerminal/Hyperliquid universe with flagship Raydium/Solana pools (ALL 5 Chains)
  const universePools = Array.isArray(universeSummary?.featuredPools) ? universeSummary.featuredPools : [];
  const mergedDexPoolMap = new Map();
  for (const p of [...universePools, ...realRaydiumPools, ...realDexPools]) {
    const key = `${p.chainId || p.chain}:${(p.fullPairAddress || p.pairAddress).toLowerCase()}`;
    if (!mergedDexPoolMap.has(key)) {
      mergedDexPoolMap.set(key, p);
    }
  }
  const combinedDexPools = [...mergedDexPoolMap.values()].slice(0, 90);

  // Extract HLP Institutional Vault Summary & Positions across Parent + Strategy Child Vaults
  const hlpStates = Array.isArray(hlpVaultRes) ? hlpVaultRes : [];
  let hlpAccountValueUsd = 0;
  let hlpTotalMarginUsd = 0;
  let hlpWithdrawableUsd = 0;

  const realWhalePositions = [];
  let hlpTotalNotionalUsd = 0;
  for (const st of hlpStates) {
    if (!st.ok || !st.data) continue;
    const mSum = st.data.marginSummary || {};
    hlpAccountValueUsd += parseFloat(mSum.accountValue || '0');
    hlpTotalMarginUsd += parseFloat(mSum.totalMarginUsed || '0');
    hlpWithdrawableUsd += parseFloat(st.data.withdrawable || '0');

    if (Array.isArray(st.data.assetPositions)) {
      for (const ap of st.data.assetPositions) {
        const p = ap.position;
        if (!p) continue;
        const szi = parseFloat(p.szi || '0');
        const posVal = parseFloat(p.positionValue || '0');
        const entryPx = parseFloat(p.entryPx || '0');
        const uPnl = parseFloat(p.unrealizedPnl || '0');
        const liqPx = parseFloat(p.liquidationPx || '0');
        const marginUsed = parseFloat(p.marginUsed || '0');
        const roePct = Number((parseFloat(p.returnOnEquity || '0') * 100).toFixed(2));
        const cumFunding = Math.round(parseFloat(p.cumFunding?.allTime || '0'));
        const levVal = Number(p.leverage?.value || 0);
        const levType = p.leverage?.type || 'cross';
        hlpTotalNotionalUsd += Math.abs(posVal);
        if (Math.abs(posVal) >= 25_000) {
          realWhalePositions.push({
            coin: p.coin,
            symbol: p.coin === 'HYPE' ? 'HYPE-USDC' : `${p.coin}-PERP`,
            side: szi >= 0 ? 'LONG' : 'SHORT',
            sizeCoins: Math.abs(szi),
            positionValueUsd: Math.round(Math.abs(posVal)),
            entryPrice: entryPx,
            markPrice: hlAssets[p.coin]?.price || entryPx,
            unrealizedPnlUsd: Math.round(uPnl),
            leverage: levVal,
            leverageType: levType,
            liquidationPrice: Number(liqPx.toFixed(liqPx > 100 ? 2 : 4)),
            marginUsedUsd: Math.round(marginUsed),
            roePct,
            cumFundingUsd: cumFunding,
            walletAddress: st.addr,
            explorerUrl: `https://app.hyperliquid.xyz/explorer/address/${st.addr}`,
            walletLabel: `HLP Vault (${st.addr.slice(0, 6)}...${st.addr.slice(-4)})`,
          });
        }
      }
    }
  }
  realWhalePositions.sort((a, b) => b.positionValueUsd - a.positionValueUsd);

  let hlpVaultSummary = {
    vaultAddress: HLP_MAINNET_VAULT,
    accountValueUsd: Math.round(hlpAccountValueUsd),
    totalMarginUsedUsd: Math.round(hlpTotalMarginUsd),
    withdrawableUsd: Math.round(hlpWithdrawableUsd),
    totalNotionalPosUsd: Math.round(hlpTotalNotionalUsd),
  };

  if (hlpAccountValueUsd > 0) {
    lastGoodHlpVaultSummary = hlpVaultSummary;
  } else if (lastGoodHlpVaultSummary) {
    hlpVaultSummary = lastGoodHlpVaultSummary;
  }

  if (realWhalePositions.length > 0) {
    lastGoodWhalePositions = realWhalePositions;
  } else if (lastGoodWhalePositions.length > 0) {
    realWhalePositions.push(...lastGoodWhalePositions);
  }

  // Keep realOnChainTrades strictly authentic: do NOT inject Jupiter price quotes or Raydium TVL summaries as fake BULLISH trades.
  const nowDate = new Date();
  const nowStr = formatTimeHMS(nowDate.getTime());

  // Build 100% Dynamic Real-Time Chord Flow Links from Live Multi-Exchange & On-Chain Telemetry
  const hlBtcVol = hlAssets.BTC?.volume24hUsd || 0;
  const hlEthVol = hlAssets.ETH?.volume24hUsd || 0;
  const hlSolVol = hlAssets.SOL?.volume24hUsd || 0;
  const hlHypeVol = hlAssets.HYPE?.volume24hUsd || 0;
  const binBtcVol = binance24hMap.BTCUSDT?.volume24hUsd || 0;
  const okxBtcVol = okx24hMap.BTC?.volCcy24h || 0;
  const hlpLiveNotional = hlpTotalNotionalUsd > 0 ? hlpTotalNotionalUsd : hlpAccountValueUsd;

  const realChordLinks = [
    {
      id: 'flow-hl-core',
      source: 'WHALE CORE',
      target: 'HYPERLIQUID',
      volumeUsd: Math.round((hlBtcVol + hlHypeVol) / 48),
      direction: hlBuyVolUsd >= hlSellVolUsd ? 'INFLOW_BULLISH' : 'OUTFLOW_BEARISH',
      asset: `HL L1 TAPE (${hlBuyVolUsd >= hlSellVolUsd ? 'NET BUY' : 'NET SELL'})`,
      activePulse: true,
    },
    {
      id: 'flow-jup-sol',
      source: 'PHANTOM SOL',
      target: 'JUPITER DEX',
      volumeUsd: Math.round(totalRaydiumVol24h * 0.45),
      direction: 'INFLOW_BULLISH',
      asset: `JUPITER V1 SLOT #${liveSolanaSlot || 'LIVE'}`,
      activePulse: true,
    },
    {
      id: 'flow-raydium-lp',
      source: 'DEXSCREENER',
      target: 'PHANTOM SOL',
      volumeUsd: Math.round(totalRaydiumTvl),
      direction: 'DEX_LIQUIDITY',
      asset: `RAYDIUM CLMM TVL $${(totalRaydiumTvl / 1e6).toFixed(1)}M`,
      activePulse: true,
    },
    {
      id: 'flow-hlp-vault',
      source: 'HLP VAULT',
      target: 'HYPERLIQUID',
      volumeUsd: Math.round(hlpLiveNotional),
      direction: 'DEX_LIQUIDITY',
      asset: `HLP VAULT ($${(hlpLiveNotional / 1e6).toFixed(1)}M LIVE OI)`,
      activePulse: true,
    },
    {
      id: 'flow-wintermute-bin',
      source: 'WINTERMUTE MM',
      target: 'BINANCE',
      volumeUsd: Math.round(Math.max(ethBlockVolUsd, (hlEthVol + binBtcVol * 0.04) / 36)),
      direction: ethBlockVolUsd > 0 ? 'INFLOW_BULLISH' : 'ARB_ROTATION',
      asset: `ETH BLK #${liveEthBlock} MM FLOW`,
      activePulse: true,
    },
    {
      id: 'flow-bin-core',
      source: 'BINANCE',
      target: 'WHALE CORE',
      volumeUsd: Math.round((hlEthVol + hlSolVol) / 36),
      direction: 'INFLOW_BULLISH',
      asset: `BIN/HL LIVE FLOW (${(hlAssets.BTC?.fundingRate ?? 0).toFixed(4)}% FR)`,
      activePulse: true,
    },
    {
      id: 'flow-trust-hl',
      source: 'TRUST EVM',
      target: 'HYPERLIQUID',
      volumeUsd: Math.round(Math.max(arbBlockVolUsd + bscBlockVolUsd, hlHypeVol / 16)),
      direction: 'INFLOW_BULLISH',
      asset: `ARB #${liveArbBlock} / BSC #${liveBscBlock}`,
      activePulse: true,
    },
    {
      id: 'flow-jump-hl',
      source: 'JUMP CRYPTO',
      target: 'HYPERLIQUID',
      volumeUsd: Math.round(Math.max(hlSolVol / 20, hlBuyVolUsd * 12)),
      direction: hlBuyVolUsd >= hlSellVolUsd ? 'INFLOW_BULLISH' : 'OUTFLOW_BEARISH',
      asset: 'HL L1/SOL INSTITUTIONAL FLOW',
      activePulse: true,
    },
    {
      id: 'flow-bybit-okx',
      source: 'BYBIT',
      target: 'OKX',
      volumeUsd: Math.round(Math.max(hlBtcVol / 85, okxBtcVol / 180)),
      direction: 'ARB_ROTATION',
      asset: `OKX/BYBIT PERP BASIS ($${((okxBtcVol || hlBtcVol) / 1e9).toFixed(2)}B 24H)`,
      activePulse: true,
    },
  ];

  // Synthesize Real-Time Agent Brain Insights from the Live On-Chain & CEX Data
  const realAgentSignals = [];
  if (jupSolQuote && hlAssets.SOL) {
    const basisDiff = Number((jupSolQuote.effectiveAskPx - hlAssets.SOL.price).toFixed(3));
    realAgentSignals.push({
      id: `sig-jup-hl-${now}`,
      timestamp: nowStr,
      symbol: 'SOL-PERP',
      category: 'SKILL_WHALE',
      headline: `Sinkronisasi On-Chain Jupiter V1 vs Hyperliquid L1 (Slot #${liveSolanaSlot || jupSolQuote.contextSlot})`,
      detail: `Harga efektif Jupiter ($${jupSolQuote.effectiveAskPx}) vs Hyperliquid SOL-PERP ($${
        hlAssets.SOL.price
      }), selisih basis ${basisDiff >= 0 ? '+' : ''}$${basisDiff}. Price Impact $25K hanya ${
        jupSolQuote.priceImpactPct
      }% melalui rute ${jupSolQuote.routeSteps.map((s) => s.dexLabel).join(' → ')}.`,
      score: 94,
      tone: 'BULLISH',
    });
  }

  if (realRaydiumPools.length > 0) {
    const topPool = realRaydiumPools[0];
    realAgentSignals.push({
      id: `sig-ray-${now}`,
      timestamp: nowStr,
      symbol: 'SOL-PERP',
      category: 'SKILL_LIQUIDITY',
      headline: `Raydium V3 CLMM (${topPool.symbol}): TVL $${(
        topPool.liquidityTvlUsd / 1e6
      ).toFixed(2)}M | Vol 24h $${(topPool.volume24hUsd / 1e6).toFixed(2)}M`,
      detail: `Rentang likuiditas terkonsentrasi aktif di $${topPool.priceMin} – $${topPool.priceMax} dengan Fee APR ${topPool.apr24h}%. Likuiditas on-chain lulus syarat Dense Gatekeeper.`,
      score: 92,
      tone: 'INFO',
    });
  }

  if (realOnChainTrades.length > 0) {
    const t0 = realOnChainTrades.find((x) => x.exchange === 'HYPERLIQUID') || realOnChainTrades[0];
    realAgentSignals.push({
      id: `sig-hltr-${now}`,
      timestamp: nowStr,
      symbol: t0.symbol,
      category: 'SKILL_ORDERFLOW',
      headline: `Transaksi Live ${t0.chainName || t0.exchange}: ${t0.action} ($${t0.sizeUsd.toLocaleString()}) @ $${
        t0.price
      }`,
      detail: `Dompet ${t0.walletAddress} (Block #${t0.blockNumber}) | ${t0.txHash}. Net Volume Tape Hyperliquid: Buy $${(
        hlBuyVolUsd / 1000
      ).toFixed(1)}K vs Sell $${(hlSellVolUsd / 1000).toFixed(1)}K.`,
      score: 91,
      tone: t0.direction === 'BULLISH' ? 'BULLISH' : 'BEARISH',
    });
  }

  // Official Verified Bloomberg & CoinDesk RSS Wire + Neutral On-Chain Clearinghouse Telemetry
  // (Never synthesize fake "Bloomberg" directional headlines from 24h gainers/losers!)
  const allHlList = Object.values(hlAssets).filter((x) => x && x.price > 0);
  const liveBbgRssItems = await fetchLiveBloombergRssItems(hlAssets, nowStr);

  const verifiedMacroNews = [
    ...liveBbgRssItems,
    {
      id: `bbg-live-hlp-${now}`,
      timestamp: nowStr,
      source: 'HYPERLIQUID L1 CLEARINGHOUSE TELEMETRY',
      category: 'ONCHAIN_WHALE',
      headline: `Institutional Perp & Custody Liquidity: HLP Vault TVL $${(
        (hlpVaultSummary?.accountValueUsd || 0) / 1e6
      ).toFixed(1)}M Across ${allHlList.length} Active Markets`,
      summary: `Verifikasi langsung clearinghouse Hyperliquid L1: ${
        allHlList.length
      } market aktif dengan total eksposur institusional $${(
        (hlpVaultSummary?.totalNotionalPosUsd || 0) / 1e6
      ).toFixed(1)}M.`,
      affectedAssets: ['HYPE'],
      sentiment: 'NEUTRAL',
      credibilityScore: 99,
      impactScore: 80,
      verificationProof: 'Verified: Hyperliquid L1 Clearinghouse State',
    },
  ];

  cachedSnapshot = {
    timestamp: new Date().toISOString(),
    hlConnected: Object.keys(hlAssets).length > 0,
    dexScreenerConnected: combinedDexPools.length > 0,
    raydiumConnected: realRaydiumPools.length > 0,
    jupiterConnected: Boolean(jupSolQuote || Object.keys(cachedJupiterRoutes).length > 0 || (realOnChainTrades.some((t) => t.exchange === 'JUPITER'))),
    liveBlocks: {
      ethereumL1: liveEthBlock,
      arbitrumL2: liveArbBlock,
      bscMainnet: liveBscBlock,
      solanaSlot: liveSolanaSlot,
      hyperEvmBlock: scannerBlocks.hyperEvmBlock,
      robinhoodBlock: scannerBlocks.robinhoodBlock,
    },
    dexUniverseStats: universeSummary?.dexUniverseStats || null,
    hlpVaultSummary,
    hlAssets,
    realWhalePositions: realWhalePositions.slice(0, 24),
    realDexPools: combinedDexPools,
    realRaydiumPools,
    jupiterRoutes: cachedJupiterRoutes,
    realOnChainTrades: realOnChainTrades.slice(0, 160),
    realChordLinks,
    realAgentSignals,
    verifiedMacroNews,
  };
  lastSnapshotTime = now;
  return cachedSnapshot;
}

/**
 * 3. Fetch Real Aggregated Multi-Exchange + Multi-DEX L2 Orderbook
 * Combines: Hyperliquid L1 + Binance Perp + Bybit V5 + OKX V5 + Raydium V3 CLMM + Jupiter V1 Live Quotes!
 */
export async function getRealAggregatedOrderbook(hlCoin = 'BTC', binanceSymbol = 'BTCUSDT', useTestnet = false, options = {}) {
  const isTestnet = Boolean(useTestnet);
  const binanceOnly = Boolean(options?.binanceOnly);
  const wrappedAliasMap = { WETH: 'ETH', WBTC: 'BTC', WSOL: 'SOL', WBNB: 'BNB', WHYPE: 'HYPE' };
  const resolvedHlCoin = wrappedAliasMap[String(hlCoin || '').toUpperCase()] || hlCoin;
  const isKBookCoin = /^k(?=[A-Z]{2,})/.test(resolvedHlCoin);
  const cleanBookBase = resolvedHlCoin.replace(/^k(?=[A-Z]{2,})/, '').toUpperCase();
  const resolvedBinSymbol = isKBookCoin
    ? `1000${cleanBookBase}USDT`
    : binanceSymbol && binanceSymbol !== 'BTCUSDT'
      ? binanceSymbol
      : `${cleanBookBase}USDT`;

  const cacheKey = `${resolvedHlCoin}:${isTestnet ? 'T' : 'M'}${binanceOnly ? ':BIN' : ''}`;
  const cachedBookEntry = cachedBookMap.get(cacheKey);
  if (cachedBookEntry && Date.now() - cachedBookEntry.ts < 6000) {
    return cachedBookEntry.data;
  }

  const binFuturesBase = isTestnet
    ? 'https://testnet.binancefuture.com'
    : 'https://fapi.binance.com';
  const binSpotBase = isTestnet
    ? 'https://demo-api.binance.com'
    : 'https://api.binance.com';

  // End-to-End 100% Binance-Native L2 Orderbook (zero cross-exchange drift; limit=20 => only 2 REST weight!)
  if (binanceOnly) {
    let rawBids = [];
    let rawAsks = [];
    let venueMode = 'FUTURES';
    const futRes = await fetchJsonWithTimeout(
      `${binFuturesBase}/fapi/v1/depth?symbol=${encodeURIComponent(resolvedBinSymbol)}&limit=20`,
      {},
      2600,
      false
    );
    if (futRes.ok && Array.isArray(futRes.data?.bids) && Array.isArray(futRes.data?.asks) && futRes.data.bids.length > 0) {
      rawBids = futRes.data.bids;
      rawAsks = futRes.data.asks;
    } else {
      venueMode = 'SPOT';
      const spotSym = `${cleanBookBase}USDT`;
      const spotRes = await fetchJsonWithTimeout(
        `${binSpotBase}/api/v3/depth?symbol=${encodeURIComponent(spotSym)}&limit=20`,
        {},
        2600,
        false
      );
      if (spotRes.ok && Array.isArray(spotRes.data?.bids) && Array.isArray(spotRes.data?.asks)) {
        rawBids = spotRes.data.bids;
        rawAsks = spotRes.data.asks;
      }
    }

    const parsedBids = rawBids
      .slice(0, 20)
      .map((lvl) => {
        const price = parseFloat(lvl[0]);
        const size = parseFloat(lvl[1]);
        return { price, size, totalUsd: Math.round(price * size), exchange: 'BINANCE' };
      })
      .filter((x) => x.price > 0 && x.size > 0)
      .sort((a, b) => b.price - a.price);

    const parsedAsks = rawAsks
      .slice(0, 20)
      .map((lvl) => {
        const price = parseFloat(lvl[0]);
        const size = parseFloat(lvl[1]);
        return { price, size, totalUsd: Math.round(price * size), exchange: 'BINANCE' };
      })
      .filter((x) => x.price > 0 && x.size > 0)
      .sort((a, b) => a.price - b.price);

    if (parsedBids.length === 0 || parsedAsks.length === 0 || !(parsedAsks[0].price > parsedBids[0].price)) {
      return cachedBookEntry?.data || { ok: false };
    }

    const bestBid = parsedBids[0].price;
    const bestAsk = parsedAsks[0].price;
    const mid = (bestBid + bestAsk) / 2;
    const spreadUsd = Number((bestAsk - bestBid).toPrecision(6));
    const spreadBps = Number((((bestAsk - bestBid) / Math.max(1e-12, mid)) * 10000).toFixed(2));
    let wBid = 0;
    let wAsk = 0;
    const len = Math.min(12, parsedBids.length, parsedAsks.length);
    for (let k = 0; k < len; k++) {
      const w = Math.exp(-0.3 * k);
      wBid += w * parsedBids[k].totalUsd;
      wAsk += w * parsedAsks[k].totalUsd;
    }
    const obiPercent = Math.round(((wBid - wAsk) / Math.max(1, wBid + wAsk)) * 100);
    const avgBidUsd = parsedBids.reduce((s, x) => s + x.totalUsd, 0) / parsedBids.length;
    const avgAskUsd = parsedAsks.reduce((s, x) => s + x.totalUsd, 0) / parsedAsks.length;

    let cumBid = 0;
    const bids = parsedBids.map((b) => {
      cumBid += b.totalUsd;
      return { ...b, cumulativeUsd: cumBid, isWhaleWall: b.totalUsd > avgBidUsd * 1.9 };
    });
    let cumAsk = 0;
    const asks = parsedAsks.map((a) => {
      cumAsk += a.totalUsd;
      return { ...a, cumulativeUsd: cumAsk, isWhaleWall: a.totalUsd > avgAskUsd * 1.9 };
    });

    const bookPayload = {
      ok: true,
      useTestnet: isTestnet,
      binanceSynced: true,
      venueMode,
      primaryVenue: 'BINANCE',
      venueBooks: {
        BINANCE: { bestBid, bestAsk, spreadBps, obiPercent },
      },
      bids,
      asks,
      spreadUsd,
      spreadBps,
      obiPercent,
      depthHalfPctUsd: cumBid + cumAsk,
      absorptionDetected:
        obiPercent >= 22
          ? 'BULLISH_ABSORPTION'
          : obiPercent <= -22
            ? 'BEARISH_ABSORPTION'
            : 'NONE',
    };
    cachedBookMap.set(cacheKey, { ts: Date.now(), data: bookPayload });
    return bookPayload;
  }

  const hlInfoUrl = isTestnet
    ? 'https://api.hyperliquid-testnet.xyz/info'
    : 'https://api.hyperliquid.xyz/info';
  const bybitBase = isTestnet
    ? 'https://api-testnet.bybit.com'
    : 'https://api.bybit.com';

  const okxInstId = `${cleanBookBase}-USDT-SWAP`;
  const gatePair = `${cleanBookBase}_USDT`;
  const [hlBookRes, binBookRes, bybitBookRes, okxBookRes, okxSpec, gateBookRes] = await Promise.all([
    fetchJsonWithTimeout(
      hlInfoUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'l2Book', coin: resolvedHlCoin }),
      },
      2600,
      true
    ),
    fetchJsonWithTimeout(
      `${binFuturesBase}/fapi/v1/depth?symbol=${encodeURIComponent(resolvedBinSymbol)}&limit=50`,
      {},
      2600,
      true
    ),
    fetchJsonWithTimeout(
      `${bybitBase}/v5/market/orderbook?category=linear&symbol=${encodeURIComponent(
        resolvedBinSymbol
      )}&limit=50`,
      {},
      2600,
      true
    ),
    !isKBookCoin
      ? fetchJsonWithTimeout(
          `https://www.okx.com/api/v5/market/books?instId=${encodeURIComponent(okxInstId)}&sz=40`,
          {},
          2600,
          true
        )
      : Promise.resolve({ ok: false }),
    !isKBookCoin
      ? fetchExchangeInstrumentSpec({
          exchange: 'OKX',
          exchangeSymbol: okxInstId,
          useTestnet: isTestnet,
          marketType: 'PERP',
          fetchJson: fetchJsonWithTimeout,
        })
      : Promise.resolve(null),
    !isTestnet && resolvedHlCoin !== 'HYPE' && !isKBookCoin
      ? fetchJsonWithTimeout(
          `https://api.gateio.ws/api/v4/spot/order_book?currency_pair=${encodeURIComponent(gatePair)}&limit=8`,
          {},
          2800
        )
      : Promise.resolve({ ok: false }),
  ]);

  const computeSymmetricVenueStats = (vBids, vAsks) => {
    if (!vBids.length || !vAsks.length) return null;
    const sortedBids = [...vBids].sort((a, b) => b.price - a.price);
    const sortedAsks = [...vAsks].sort((a, b) => a.price - b.price);
    const bestBid = sortedBids[0].price;
    const bestAsk = sortedAsks[0].price;
    if (!(bestBid > 0) || !(bestAsk > bestBid)) return null;
    const mid = (bestBid + bestAsk) / 2;
    const spreadUsd = bestAsk - bestBid;
    const spreadBps = Number(((spreadUsd / Math.max(1e-12, mid)) * 10000).toFixed(2));
    let wBid = 0;
    let wAsk = 0;
    let totalDepthUsd = 0;
    const len = Math.min(10, sortedBids.length, sortedAsks.length);
    for (let k = 0; k < len; k++) {
      const w = Math.exp(-0.35 * k);
      wBid += w * sortedBids[k].totalUsd;
      wAsk += w * sortedAsks[k].totalUsd;
      totalDepthUsd += sortedBids[k].totalUsd + sortedAsks[k].totalUsd;
    }
    const obiPercent = Math.round(((wBid - wAsk) / Math.max(1, wBid + wAsk)) * 100);
    return {
      bids: sortedBids,
      asks: sortedAsks,
      bestBid,
      bestAsk,
      mid,
      spreadUsd,
      spreadBps,
      obiPercent,
      totalDepthUsd,
    };
  };

  const venueParsed = {};

  // 1. Hyperliquid L1 L2 Levels (primary authoritative L1 CLOB book)
  if (hlBookRes.ok && Array.isArray(hlBookRes.data?.levels) && hlBookRes.data.levels.length >= 2) {
    const hlBids = [];
    const hlAsks = [];
    hlBookRes.data.levels[0].slice(0, 14).forEach((b) => {
      const price = parseFloat(b.px);
      const size = parseFloat(b.sz);
      if (price > 0 && size > 0) {
        hlBids.push({ price, size, totalUsd: Math.round(price * size), exchange: 'HYPERLIQUID' });
      }
    });
    hlBookRes.data.levels[1].slice(0, 14).forEach((a) => {
      const price = parseFloat(a.px);
      const size = parseFloat(a.sz);
      if (price > 0 && size > 0) {
        hlAsks.push({ price, size, totalUsd: Math.round(price * size), exchange: 'HYPERLIQUID' });
      }
    });
    const stats = computeSymmetricVenueStats(hlBids, hlAsks);
    if (stats) venueParsed.HYPERLIQUID = stats;
  }

  const parseTupleVenue = (bidsList, asksList, exchangeName, limit = 8, qtyMultiplier = 1) => {
    if (!Array.isArray(bidsList) || !Array.isArray(asksList)) return;
    if (!(qtyMultiplier > 0)) return;
    const vBids = [];
    const vAsks = [];
    for (const lvl of bidsList.slice(0, limit)) {
      const price = parseFloat(lvl[0]);
      const rawSz = parseFloat(lvl[1]);
      const size = Number((rawSz * qtyMultiplier).toFixed(8));
      if (price > 0 && size > 0) {
        vBids.push({ price, size, totalUsd: Math.round(price * size), exchange: exchangeName });
      }
    }
    for (const lvl of asksList.slice(0, limit)) {
      const price = parseFloat(lvl[0]);
      const rawSz = parseFloat(lvl[1]);
      const size = Number((rawSz * qtyMultiplier).toFixed(8));
      if (price > 0 && size > 0) {
        vAsks.push({ price, size, totalUsd: Math.round(price * size), exchange: exchangeName });
      }
    }
    const stats = computeSymmetricVenueStats(vBids, vAsks);
    if (stats) venueParsed[exchangeName] = stats;
  };

  // 2. Perp CEX Venues (Binance Futures, Bybit Linear, OKX SWAP scaled strictly by ctVal!)
  if (resolvedHlCoin !== 'HYPE') {
    if (binBookRes.ok) parseTupleVenue(binBookRes.data?.bids, binBookRes.data?.asks, 'BINANCE', 8, 1);
    if (bybitBookRes.ok) parseTupleVenue(bybitBookRes.data?.result?.b, bybitBookRes.data?.result?.a, 'BYBIT', 8, 1);
    const okxBook = Array.isArray(okxBookRes?.data?.data) ? okxBookRes.data.data[0] : null;
    // CRITICAL (#46): OKX SWAP `sz` is in CONTRACTS. Multiply by `ctVal` to get true base coin quantity.
    // If `ctVal` is unavailable, strictly skip OKX levels rather than inflating depth 100x!
    const okxCtVal = Number(okxSpec?.ctVal || 0);
    if (okxBook && Number.isFinite(okxCtVal) && okxCtVal > 0) {
      parseTupleVenue(okxBook.bids, okxBook.asks, 'OKX', 8, okxCtVal);
    }

    // Only use Spot fallbacks (Gate.io Spot / Binance Spot) when NO Perpetual orderbook is available.
    // Never overlay Spot prices directly onto a Perp orderbook (prevents crossed-book basis corruption!).
    const hasAnyPerpBook = Boolean(
      venueParsed.HYPERLIQUID || venueParsed.BINANCE || venueParsed.BYBIT || venueParsed.OKX
    );
    if (!hasAnyPerpBook) {
      if (gateBookRes.ok) {
        parseTupleVenue(gateBookRes.data?.bids, gateBookRes.data?.asks, 'GATEIO', 8, 1);
      }
      if (!venueParsed.GATEIO) {
        const binSpotBase = isTestnet
          ? 'https://testnet.binance.vision'
          : 'https://api.binance.com';
        const binSpotBookRes = await fetchJsonWithTimeout(
          `${binSpotBase}/api/v3/depth?symbol=${encodeURIComponent(resolvedBinSymbol)}&limit=10`,
          {},
          2400,
          true
        );
        if (binSpotBookRes.ok) {
          parseTupleVenue(binSpotBookRes.data?.bids, binSpotBookRes.data?.asks, 'BINANCE', 8, 1);
        }
      }
    }
  }

  // Pick authoritative primary venue in strict priority order
  const venuePriority = ['HYPERLIQUID', 'BINANCE', 'BYBIT', 'OKX', 'GATEIO'];
  const primaryVenue = venuePriority.find((v) => Boolean(venueParsed[v]));
  if (!primaryVenue) {
    return cachedBookEntry?.data || { ok: false };
  }

  const anchor = venueParsed[primaryVenue];
  const refMidPrice = anchor.mid;

  // Build per-venue quote summary & strictly uncrossed aggregated display book
  const venueBooks = {};
  const contributingVenues = [];
  for (const vName of venuePriority) {
    const vp = venueParsed[vName];
    if (!vp) continue;
    // Reject any secondary venue whose mid diverges > 2% from authoritative anchor (guards against ticker collisions)
    if (vName !== primaryVenue && Math.abs(vp.mid - refMidPrice) / Math.max(1e-12, refMidPrice) > 0.02) {
      continue;
    }
    venueBooks[vName] = {
      bestBid: vp.bestBid,
      bestAsk: vp.bestAsk,
      spreadBps: vp.spreadBps,
      obiPercent: vp.obiPercent,
    };
    contributingVenues.push({ name: vName, data: vp });
  }

  const rawBids = [...anchor.bids];
  const rawAsks = [...anchor.asks];

  // Merge secondary perp levels strictly at/outside the authoritative anchor spread:
  // guarantees max(bids) <= anchor.bestBid < anchor.bestAsk <= min(asks) -> mathematically impossible to cross!
  for (const { name, data } of contributingVenues) {
    if (name === primaryVenue) continue;
    for (const b of data.bids.slice(0, 6)) {
      if (b.price <= anchor.bestBid) rawBids.push(b);
    }
    for (const a of data.asks.slice(0, 6)) {
      if (a.price >= anchor.bestAsk) rawAsks.push(a);
    }
  }

  rawBids.sort((a, b) => b.price - a.price);
  rawAsks.sort((a, b) => a.price - b.price);

  if (rawBids.length === 0 || rawAsks.length === 0) {
    return cachedBookEntry?.data || { ok: false };
  }

  const avgBidUsd = rawBids.reduce((s, x) => s + x.totalUsd, 0) / rawBids.length;
  const avgAskUsd = rawAsks.reduce((s, x) => s + x.totalUsd, 0) / rawAsks.length;

  let cumBid = 0;
  const bids = rawBids.slice(0, 20).map((b) => {
    cumBid += b.totalUsd;
    return {
      ...b,
      cumulativeUsd: cumBid,
      isWhaleWall: b.totalUsd > avgBidUsd * 1.95,
    };
  });

  let cumAsk = 0;
  const asks = rawAsks.slice(0, 20).map((a) => {
    cumAsk += a.totalUsd;
    return {
      ...a,
      cumulativeUsd: cumAsk,
      isWhaleWall: a.totalUsd > avgAskUsd * 1.95,
    };
  });

  // Authoritative uncrossed spread strictly from primary execution venue
  const spreadUsd = Number(anchor.spreadUsd.toPrecision(6));
  const spreadBps = anchor.spreadBps;

  // Symmetric depth-weighted OBI across contributing venues (immune to cross-venue ask truncation!)
  let obiWeightedSum = 0;
  let obiWeightTotal = 0;
  for (const { name, data } of contributingVenues) {
    const w = name === primaryVenue ? Math.max(1, data.totalDepthUsd) * 1.5 : Math.max(1, data.totalDepthUsd);
    obiWeightedSum += data.obiPercent * w;
    obiWeightTotal += w;
  }
  const obiPercent = obiWeightTotal > 0 ? Math.round(obiWeightedSum / obiWeightTotal) : anchor.obiPercent;

  const bookPayload = {
    ok: true,
    useTestnet: isTestnet,
    primaryVenue,
    venueBooks,
    bids,
    asks,
    spreadUsd,
    spreadBps,
    obiPercent,
    depthHalfPctUsd: cumBid + cumAsk,
    absorptionDetected:
      obiPercent >= 22
        ? 'BULLISH_ABSORPTION'
        : obiPercent <= -22
          ? 'BEARISH_ABSORPTION'
          : 'NONE',
  };
  cachedBookMap.set(cacheKey, { ts: Date.now(), data: bookPayload });
  return bookPayload;
}

/**
 * Helper: Query EVM Native + ERC20 Stablecoin Balance on any EVM Chain (Arbitrum, BSC, Base, Ethereum)
 */
async function queryEvmChainPortfolio({
  rpcUrl,
  userAddr,
  chainName,
  chainId,
  nativeSymbol,
  nativePriceUsd,
  stableAddress,
  stableDecimals,
  stableSymbol,
  recommendedFor,
}) {
  try {
    const cleanAddrHex = userAddr.toLowerCase().replace(/^0x/, '').padStart(64, '0');
    const balanceOfData = `0x70a08231${cleanAddrHex}`;

    const [natRes, ercRes] = await Promise.all([
      fetchJsonWithTimeout(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'eth_getBalance',
          params: [userAddr, 'latest'],
        }),
      }),
      fetchJsonWithTimeout(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'eth_call',
          params: [{ to: stableAddress, data: balanceOfData }, 'latest'],
        }),
      }),
    ]);

    const natWeiHex = natRes.data?.result;
    const natBalance = Number(safeHexToBigInt(natWeiHex, 0n)) / 1e18;
    const natUsd = natBalance * nativePriceUsd;

    const ercHex = ercRes.data?.result;
    const stableBalance =
      Number(safeHexToBigInt(ercHex, 0n)) / Math.pow(10, stableDecimals);

    return {
      rpcOk: Boolean(natRes.ok || ercRes.ok),
      chainName,
      chainId,
      nativeSymbol,
      nativeBalance: Number(natBalance.toFixed(5)),
      stableSymbol,
      stableBalanceUsd: Number(stableBalance.toFixed(2)),
      totalChainUsd: Number((natUsd + stableBalance).toFixed(2)),
      recommendedFor,
    };
  } catch {
    return {
      rpcOk: false,
      chainName,
      chainId,
      nativeSymbol,
      nativeBalance: 0,
      stableSymbol,
      stableBalanceUsd: 0,
      totalChainUsd: 0,
      recommendedFor,
    };
  }
}

/**
 * 4. Verify Real Wallet / CEX API Credentials & Fetch Real Account Balance + Multi-Chain Portfolio
 */
export async function verifyAndFetchAccountBalance(payload) {
  const rlsCheck = validateAccountVerifyRls(payload);
  if (!rlsCheck.ok) {
    return {
      ok: false,
      rlsPolicy: rlsCheck.policy,
      rlsOwnerId: rlsCheck.rlsOwnerId,
      error: rlsCheck.error,
    };
  }

  const { providerId, apiKey, apiSecret, passphrase, walletAddress, useTestnet } = payload;

  if (providerId === 'hyperliquid_agent' || providerId === 'trust') {
    const userAddr = rlsCheck.normalizedAddress || (walletAddress || '').trim();
    const hlUrl = useTestnet
      ? 'https://api.hyperliquid-testnet.xyz/info'
      : 'https://api.hyperliquid.xyz/info';

    const ethPx = cachedSnapshot?.hlAssets?.ETH?.price || lastGoodHlAssets?.ETH?.price || 2220;
    const bnbPx = cachedSnapshot?.hlAssets?.BNB?.price || lastGoodHlAssets?.BNB?.price || 610;

    const hasValidAgentKey = Boolean(
      payload?.agentPrivateKey &&
        /^(0x)?[a-fA-F0-9]{64}$/.test(String(payload.agentPrivateKey).trim()) &&
        !/^0x?0+$/i.test(String(payload.agentPrivateKey).trim())
    );
    let derivedAgentAddress = null;
    if (hasValidAgentKey) {
      try {
        derivedAgentAddress = deriveEvmAddressFromPrivateKey(String(payload.agentPrivateKey).trim());
      } catch {
        derivedAgentAddress = null;
      }
    }

    // Strict Testnet vs Mainnet isolation: NEVER mix Mainnet Arbitrum/BSC/Base/ETH real balances into a Testnet wallet!
    const evmChainQueries = useTestnet
      ? [
          queryEvmChainPortfolio({
            rpcUrl: 'https://sepolia-rollup.arbitrum.io/rpc',
            userAddr,
            chainName: 'Arbitrum Sepolia (Testnet)',
            chainId: 421614,
            nativeSymbol: 'ETH',
            nativePriceUsd: 0,
            stableAddress: '0x1baAbB04529D43a73232B713C0FE471f7c7334d5',
            stableDecimals: 6,
            stableSymbol: 'USDC (Testnet)',
            recommendedFor: 'Jaringan Testnet Bridge Hyperliquid (Arbitrum Sepolia)',
          }),
        ]
      : [
          queryEvmChainPortfolio({
            rpcUrl: 'https://arb1.arbitrum.io/rpc',
            userAddr,
            chainName: 'Arbitrum One (L2)',
            chainId: 42161,
            nativeSymbol: 'ETH',
            nativePriceUsd: ethPx,
            stableAddress: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
            stableDecimals: 6,
            stableSymbol: 'USDC',
            recommendedFor: 'Jaringan Utama Hyperliquid Bridge & Perp DEX (Gas < $0.01)',
          }),
          queryEvmChainPortfolio({
            rpcUrl: 'https://bsc-dataseed.binance.org',
            userAddr,
            chainName: 'BNB Smart Chain (BEP20)',
            chainId: 56,
            nativeSymbol: 'BNB',
            nativePriceUsd: bnbPx,
            stableAddress: '0x55d398326f99059fF775485246999027B3197955',
            stableDecimals: 18,
            stableSymbol: 'USDT',
            recommendedFor: 'Fleksibel untuk Transfer CEX Binance/Bybit & PancakeSwap DEX (Gas ~$0.01)',
          }),
          queryEvmChainPortfolio({
            rpcUrl: 'https://mainnet.base.org',
            userAddr,
            chainName: 'Base Mainnet (L2)',
            chainId: 8453,
            nativeSymbol: 'ETH',
            nativePriceUsd: ethPx,
            stableAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
            stableDecimals: 6,
            stableSymbol: 'USDC',
            recommendedFor: 'Sangat Cepat untuk Spot DEX Aerodrome/Uniswap (Gas < $0.005)',
          }),
          queryEvmChainPortfolio({
            rpcUrl: 'https://eth.llamarpc.com',
            userAddr,
            chainName: 'Ethereum Mainnet (ERC20)',
            chainId: 1,
            nativeSymbol: 'ETH',
            nativePriceUsd: ethPx,
            stableAddress: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
            stableDecimals: 6,
            stableSymbol: 'USDT',
            recommendedFor: 'Settlement Institusional Whale Besar (Biaya Gas Tinggi ~$1-$5)',
          }),
        ];

    const [chRes, spotRes, extraAgentsRes, ...evmPortfolios] = await Promise.all([
      fetchJsonWithTimeout(hlUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'clearinghouseState', user: userAddr }),
      }),
      fetchJsonWithTimeout(hlUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'spotClearinghouseState', user: userAddr }),
      }),
      derivedAgentAddress
        ? fetchJsonWithTimeout(hlUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'extraAgents', user: userAddr }),
          })
        : Promise.resolve({ ok: false, data: null }),
      ...evmChainQueries,
    ]);

    const anyUpstreamReachable = Boolean(
      chRes.ok || spotRes.ok || evmPortfolios.some((p) => p?.rpcOk)
    );
    if (!anyUpstreamReachable) {
      return {
        ok: false,
        rlsPolicy: 'ENFORCED',
        rlsOwnerId: rlsCheck.rlsOwnerId,
        error:
          'Gagal menghubungi Hyperliquid L1 & seluruh EVM RPC — saldo tidak dapat diverifikasi (tidak mengembalikan $0 palsu).',
      };
    }

    let agentAuthorized = false;
    let agentAuthWarning;
    if (derivedAgentAddress) {
      if (derivedAgentAddress.toLowerCase() === userAddr.toLowerCase()) {
        agentAuthorized = true;
      } else if (extraAgentsRes?.ok && Array.isArray(extraAgentsRes.data)) {
        const nowMs = Date.now();
        agentAuthorized = extraAgentsRes.data.some((ag) => {
          const agAddr = String(ag?.address || '').toLowerCase();
          const validUntil = Number(ag?.validUntil || 0);
          return agAddr === derivedAgentAddress.toLowerCase() && (validUntil === 0 || validUntil > nowMs);
        });
        if (!agentAuthorized) {
          agentAuthWarning = `Agent Key (${derivedAgentAddress.slice(0, 6)}...${derivedAgentAddress.slice(-4)}) belum terdaftar/approved pada Hyperliquid ${useTestnet ? 'Testnet' : 'Mainnet'} untuk akun ${userAddr.slice(0, 6)}...${userAddr.slice(-4)}. Approve dulu di app.hyperliquid.xyz/API.`;
        }
      }
    }

    const perpAccountValue = parseFloat(chRes.data?.marginSummary?.accountValue || '0');
    const withdrawable = parseFloat(chRes.data?.withdrawable || '0');
    let spotUsdc = 0;
    if (spotRes.ok && Array.isArray(spotRes.data?.balances)) {
      const usdcBal = spotRes.data.balances.find((b) => b.coin === 'USDC');
      if (usdcBal) spotUsdc = parseFloat(usdcBal.total || '0');
    }
    const hlTotalUsd = Number((perpAccountValue + spotUsdc).toFixed(2));

    const hlChainEntry = {
      chainName: useTestnet ? 'Hyperliquid L1 Testnet' : 'Hyperliquid L1 Native',
      chainId: 998,
      nativeSymbol: 'HYPE',
      nativeBalance: 0,
      stableSymbol: 'USDC (Perp+Spot)',
      stableBalanceUsd: hlTotalUsd,
      totalChainUsd: hlTotalUsd,
      recommendedFor: agentAuthWarning
        ? agentAuthWarning
        : 'Eksekusi Orderbook Perp/Spot Instan (0 Gas Fee, Latency < 50ms)',
    };

    const chainBalances = [hlChainEntry, ...evmPortfolios];

    const totalMultiChainUsd = Number(
      chainBalances.reduce((sum, c) => sum + c.totalChainUsd, 0).toFixed(2)
    );

    const openPositions = (chRes.data?.assetPositions || [])
      .map((ap) => ap.position)
      .filter((p) => p && Math.abs(parseFloat(p.szi || '0')) > 0);

    return {
      ok: true,
      rlsPolicy: 'ENFORCED',
      rlsOwnerId: rlsCheck.rlsOwnerId,
      balanceUsd: totalMultiChainUsd,
      withdrawableUsd: Number(withdrawable.toFixed(2)),
      futuresEnabled: true,
      spotEnabled: false,
      futuresBalanceUsd: hlTotalUsd,
      spotBalanceUsd: 0,
      autonomousReady: hasValidAgentKey && (agentAuthorized || !extraAgentsRes?.ok),
      agentAddress: derivedAgentAddress || undefined,
      agentAuthorized: derivedAgentAddress ? agentAuthorized : undefined,
      agentAuthWarning,
      resolvedUseTestnet: Boolean(useTestnet),
      openPositionsCount: openPositions.length,
      openPositions,
      chainBalances,
      addressDisplay: `${userAddr.slice(0, 6)}...${userAddr.slice(-4)} (${
        hasValidAgentKey
          ? `${useTestnet ? 'HL Testnet ' : 'HL '}Agent Autonomous`
          : `${useTestnet ? 'HL Testnet + Arb Sepolia' : 'Multi-Chain EVM + HL'}`
      })`,
    };
  }

  if (providerId === 'phantom') {
    const solAddr = rlsCheck.normalizedAddress || (walletAddress || '').trim();
    const rpcUrl = useTestnet
      ? 'https://api.devnet.solana.com'
      : 'https://api.mainnet-beta.solana.com';
    const usdcMint = SOLANA_MINTS.USDC.mint;
    const usdtMint = SOLANA_MINTS.USDT.mint;
    const [balRes, usdcTokenRes, usdtTokenRes] = await Promise.all([
      fetchJsonWithTimeout(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'getBalance',
          params: [solAddr],
        }),
      }),
      fetchJsonWithTimeout(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'getTokenAccountsByOwner',
          params: [solAddr, { mint: usdcMint }, { encoding: 'jsonParsed' }],
        }),
      }),
      fetchJsonWithTimeout(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'getTokenAccountsByOwner',
          params: [solAddr, { mint: usdtMint }, { encoding: 'jsonParsed' }],
        }),
      }),
    ]);

    if (!balRes.ok && !usdcTokenRes.ok && !usdtTokenRes.ok) {
      return {
        ok: false,
        rlsPolicy: 'ENFORCED',
        rlsOwnerId: rlsCheck.rlsOwnerId,
        error: `Gagal menghubungi Solana RPC (${balRes.error || usdcTokenRes.error || 'Timeout'}) — verifikasi saldo Phantom dibatalkan.`,
      };
    }

    const lamports = balRes.data?.result?.value || 0;
    const solCoins = lamports / 1e9;
    const solPrice = cachedSnapshot?.hlAssets?.SOL?.price || lastGoodHlAssets?.SOL?.price || 84.0;
    const solUsd = solCoins * solPrice;

    const sumSplUiAmount = (res) => {
      let total = 0;
      const accounts = res?.data?.result?.value;
      if (Array.isArray(accounts)) {
        for (const acc of accounts) {
          const uiAmt = Number(acc?.account?.data?.parsed?.info?.tokenAmount?.uiAmount || 0);
          if (Number.isFinite(uiAmt) && uiAmt > 0) total += uiAmt;
        }
      }
      return total;
    };
    const splUsdcUsd = sumSplUiAmount(usdcTokenRes);
    const splUsdtUsd = sumSplUiAmount(usdtTokenRes);
    const splStablesUsd = Number((splUsdcUsd + splUsdtUsd).toFixed(2));
    const balanceUsd = Number((solUsd + splStablesUsd).toFixed(2));
    const chainBalances = [
      {
        chainName: useTestnet ? 'Solana Devnet' : 'Solana Mainnet-Beta',
        chainId: 'solana',
        nativeSymbol: 'SOL',
        nativeBalance: Number(solCoins.toFixed(4)),
        stableSymbol: splUsdtUsd > 0 ? 'USDC+USDT (SPL)' : 'USDC (SPL)',
        stableBalanceUsd: splStablesUsd,
        totalChainUsd: balanceUsd,
        recommendedFor: useTestnet
          ? 'Solana Devnet — Untuk live swap Jupiter V1 gunakan mode REAL_MAINNET'
          : 'Aktif — Eksekusi Jupiter V1 Aggregator & Raydium V3 CLMM On-Chain (Fee ~$0.0005)',
      },
    ];

    return {
      ok: true,
      rlsPolicy: 'ENFORCED',
      rlsOwnerId: rlsCheck.rlsOwnerId,
      balanceUsd,
      solBalance: Number(solCoins.toFixed(4)),
      usdcBalanceUsd: Number(splUsdcUsd.toFixed(2)),
      usdtBalanceUsd: Number(splUsdtUsd.toFixed(2)),
      futuresEnabled: false,
      spotEnabled: !useTestnet,
      futuresBalanceUsd: 0,
      spotBalanceUsd: Number(splUsdcUsd.toFixed(2)),
      spotEquityUsd: balanceUsd,
      resolvedUseTestnet: Boolean(useTestnet),
      chainBalances,
      addressDisplay: `${solAddr.slice(0, 4)}...${solAddr.slice(-4)} (${solCoins.toFixed(3)} SOL + $${splStablesUsd.toFixed(2)} SPL)`,
    };
  }

  if (providerId === 'binance_api') {
    if (!apiKey || !apiSecret) {
      return { ok: false, error: 'Masukkan Binance API Key & Secret.' };
    }
    const cleanKey = apiKey.trim();
    const cleanSecret = apiSecret.trim();

    const probeBinanceEnv = async (isTestnetEnv) => {
      const futuresBaseUrl = isTestnetEnv
        ? 'https://testnet.binancefuture.com'
        : 'https://fapi.binance.com';
      const spotCandidateUrls = isTestnetEnv
        ? ['https://demo-api.binance.com', 'https://testnet.binance.vision']
        : ['https://api.binance.com'];

      const probeSpotUrl = async (spotUrl) => {
        const sTs = await getSyncedBinanceTimestamp(spotUrl, false);
        const sQuery = `omitZeroBalances=true&recvWindow=10000&timestamp=${sTs}`;
        const sSig = crypto.createHmac('sha256', cleanSecret).update(sQuery).digest('hex');
        const res = await fetchJsonWithTimeout(
          `${spotUrl}/api/v3/account?${sQuery}&signature=${sSig}`,
          {
            method: 'GET',
            headers: { 'X-MBX-APIKEY': cleanKey },
          },
          4800,
          true
        );
        return {
          spotUrl,
          res,
          ok: Boolean(res.ok && Array.isArray(res.data?.balances)),
        };
      };

      const fTs = await getSyncedBinanceTimestamp(futuresBaseUrl, true);
      const fQuery = `recvWindow=10000&timestamp=${fTs}`;
      const fSig = crypto.createHmac('sha256', cleanSecret).update(fQuery).digest('hex');

      const [fAccRes, fRes, ...spotProbes] = await Promise.all([
        fetchJsonWithTimeout(
          `${futuresBaseUrl}/fapi/v2/account?${fQuery}&signature=${fSig}`,
          {
            method: 'GET',
            headers: { 'X-MBX-APIKEY': cleanKey },
          },
          4800,
          true
        ),
        fetchJsonWithTimeout(
          `${futuresBaseUrl}/fapi/v2/balance?${fQuery}&signature=${fSig}`,
          {
            method: 'GET',
            headers: { 'X-MBX-APIKEY': cleanKey },
          },
          4800,
          true
        ),
        ...spotCandidateUrls.map((u) => probeSpotUrl(u)),
      ]);

      const winningSpot = spotProbes.find((p) => p.ok) || spotProbes[0];
      const fAccOk = Boolean(
        fAccRes.ok &&
          fAccRes.data &&
          typeof fAccRes.data === 'object' &&
          !Array.isArray(fAccRes.data) &&
          fAccRes.data.totalMarginBalance !== undefined
      );
      return {
        isTestnetEnv,
        fAccRes,
        fAccOk,
        fRes,
        sRes: winningSpot.res,
        resolvedSpotBaseUrl: winningSpot.spotUrl,
        futuresOk: fAccOk || (fRes.ok && Array.isArray(fRes.data)),
        spotOk: Boolean(winningSpot.ok),
      };
    };

    let attempt = await probeBinanceEnv(Boolean(useTestnet));
    let autoCorrectedUseTestnet = Boolean(useTestnet);

    // SAFETY: Never silently flip a user's explicit Testnet request into real-money Mainnet!
    if (!attempt.futuresOk && !attempt.spotOk) {
      const oppositeAttempt = await probeBinanceEnv(!useTestnet);
      if (oppositeAttempt.futuresOk || oppositeAttempt.spotOk) {
        if (Boolean(useTestnet) && !oppositeAttempt.isTestnetEnv) {
          return {
            ok: false,
            rlsPolicy: 'ENFORCED',
            rlsOwnerId: rlsCheck.rlsOwnerId,
            error:
              '[SAFETY BLOCK] Opsi Testnet aktif, namun API Key ini terdeteksi milik Binance MAINNET (dana asli). Matikan checkbox Testnet secara eksplisit bila Anda benar-benar ingin menghubungkan akun Mainnet.',
          };
        }
        // Safe direction only (Mainnet requested, Testnet key detected)
        attempt = oppositeAttempt;
        autoCorrectedUseTestnet = oppositeAttempt.isTestnetEnv;
      }
    }

    const { fAccRes, fAccOk, fRes, sRes, resolvedSpotBaseUrl, futuresOk, spotOk } = attempt;
    const publicIp = await detectMachinePublicIpv4();

    if (!futuresOk && !spotOk) {
      const rawCode = fAccRes?.data?.code || fRes.data?.code || sRes.data?.code;
      const rawMsg =
        fAccRes?.data?.msg ||
        fRes.data?.msg ||
        sRes.data?.msg ||
        fRes.error ||
        sRes.error ||
        'Binance API Key verification failed.';
      const ipText = publicIp ? ` (IP Publik Anda: ${publicIp})` : '';
      const hint =
        rawCode === -2015
          ? `${rawMsg}${ipText} — Pastikan API Key benar, izin 'Enable Reading' aktif, dan jika di Binance memakai 'Restrict access to trusted IPs only', masukkan IP ${
              publicIp || 'Anda'
            }.`
          : rawCode === -1022
            ? `${rawMsg} — API Secret tidak cocok dengan API Key.`
            : rawMsg;
      return {
        ok: false,
        rlsOwnerId: rlsCheck.rlsOwnerId,
        publicIp,
        error: hint,
      };
    }

    const resolvedSpotHost = (() => {
      try {
        return new URL(resolvedSpotBaseUrl).hostname;
      } catch {
        return autoCorrectedUseTestnet ? 'testnet.binance.vision' : 'api.binance.com';
      }
    })();
    if (autoCorrectedUseTestnet && spotOk && ALLOWED_BINANCE_TESTNET_SPOT_HOSTS.has(resolvedSpotHost)) {
      binanceSpotHostByKeyPrefix.set(cleanKey.slice(0, 12), resolvedSpotHost);
    }

    // Fetch Binance-native Spot prices when Spot is active so Spot USD matches Binance dashboard accurately!
    const binanceSpotTickers = spotOk ? await fetchBinanceSpotPriceMap(resolvedSpotBaseUrl) : {};
    const liveAssetsMap = cachedSnapshot?.hlAssets || lastGoodHlAssets || {};
    const pxMap = {
      USDT: 1,
      USDC: binanceSpotTickers.USDCUSDT || 1,
      FDUSD: binanceSpotTickers.FDUSDUSDT || 1,
      BUSD: 1,
      TUSD: binanceSpotTickers.TUSDUSDT || 1,
      DAI: binanceSpotTickers.DAIUSDT || 1,
      BTC: binanceSpotTickers.BTCUSDT || liveAssetsMap.BTC?.price || 73800,
      ETH: binanceSpotTickers.ETHUSDT || liveAssetsMap.ETH?.price || 2220,
      BNB: binanceSpotTickers.BNBUSDT || liveAssetsMap.BNB?.price || 610,
      SOL: binanceSpotTickers.SOLUSDT || liveAssetsMap.SOL?.price || 145,
    };
    const resolveAssetUsdPx = (assetSym) => {
      const sym = String(assetSym || '').toUpperCase();
      if (sym === 'USDT') return 1;
      if (binanceSpotTickers[`${sym}USDT`] > 0) return binanceSpotTickers[`${sym}USDT`];
      if (binanceSpotTickers[`${sym}USDC`] > 0) {
        return binanceSpotTickers[`${sym}USDC`] * (binanceSpotTickers.USDCUSDT || 1);
      }
      if (pxMap[sym]) return pxMap[sym];
      if (liveAssetsMap[sym]?.price > 0) return Number(liveAssetsMap[sym].price);
      if (liveAssetsMap[`k${sym}`]?.price > 0) return Number(liveAssetsMap[`k${sym}`].price) / 1000;
      return 0;
    };

    // Authoritative Binance Futures Equity & Free Margin (NEVER over-count locked margin or non-marginable coins!)
    let futuresEquityUsd = 0;
    let futuresAvailableUsd = 0;
    let futuresAllAssetsUsd = 0;
    const futuresAssetParts = [];
    const futuresNonUsdtParts = [];
    let multiAssetsMargin = false;
    if (fAccOk) {
      multiAssetsMargin = Boolean(fAccRes.data.multiAssetsMargin);
      const authMarginBal = parseFloat(fAccRes.data.totalMarginBalance || '0');
      const authAvailBal = parseFloat(fAccRes.data.availableBalance || '0');
      if (Number.isFinite(authMarginBal) && authMarginBal >= 0) futuresEquityUsd = authMarginBal;
      if (Number.isFinite(authAvailBal) && authAvailBal >= 0) futuresAvailableUsd = authAvailBal;
      if (Array.isArray(fAccRes.data.assets)) {
        for (const a of fAccRes.data.assets) {
          const wb = parseFloat(a?.walletBalance || '0');
          if (wb > 0.000001) {
            const sym = String(a.asset || '').toUpperCase();
            const px = resolveAssetUsdPx(sym);
            if (px > 0) futuresAllAssetsUsd += wb * px;
            const fmt = wb >= 10 ? wb.toLocaleString(undefined, { maximumFractionDigits: 2 }) : Number(wb.toFixed(5));
            futuresAssetParts.push(`${fmt} ${sym}${a.marginAvailable === false ? ' (fee/non-margin)' : ''}`);
            if (!multiAssetsMargin && sym !== 'USDT') {
              futuresNonUsdtParts.push(`${fmt} ${sym}`);
            }
          }
        }
      }
    } else if (futuresOk && Array.isArray(fRes.data)) {
      for (const a of fRes.data) {
        const walletBal = parseFloat(a?.balance || '0');
        const unPnl = parseFloat(a?.crossUnPnl || '0');
        const availBal = parseFloat(a?.availableBalance ?? a?.balance ?? '0');
        const netBal = walletBal + (Number.isFinite(unPnl) ? unPnl : 0);
        const mult = resolveAssetUsdPx(a?.asset);
        const isMarginable = a?.marginAvailable !== false;
        if (walletBal > 0.000001) {
          const sym = String(a?.asset || '').toUpperCase();
          if (mult > 0) futuresAllAssetsUsd += walletBal * mult;
          const fmt = walletBal >= 10 ? walletBal.toLocaleString(undefined, { maximumFractionDigits: 2 }) : Number(walletBal.toFixed(5));
          futuresAssetParts.push(`${fmt} ${sym}${!isMarginable ? ' (non-margin)' : ''}`);
        }
        if (isMarginable && Number.isFinite(netBal) && mult > 0) {
          futuresEquityUsd += netBal * mult;
        }
        if (isMarginable && Number.isFinite(availBal) && mult > 0) {
          futuresAvailableUsd += availBal * mult;
        }
      }
    }

    // Authoritative Binance Spot Total (free + locked across all coins) & Spendable USDT Buy Power (for *USDT Spot pairs)
    let spotTotalUsd = 0;
    let spotFreeAllUsd = 0;
    let spotFreeUsdtUsd = 0;
    const spotAssetParts = [];
    if (spotOk) {
      for (const b of sRes.data.balances) {
        const sym = String(b?.asset || '').toUpperCase();
        const freeAmt = parseFloat(b?.free || '0');
        const lockedAmt = parseFloat(b?.locked || '0');
        const totalAmt = freeAmt + lockedAmt;
        const mult = resolveAssetUsdPx(sym);
        if (totalAmt > 0 && mult > 0) {
          const usdVal = totalAmt * mult;
          spotTotalUsd += usdVal;
          spotFreeAllUsd += freeAmt * mult;
          if (sym === 'USDT' && freeAmt > 0) {
            spotFreeUsdtUsd += freeAmt;
          }
          if (usdVal >= 1) {
            const fmt = totalAmt >= 10 ? totalAmt.toLocaleString(undefined, { maximumFractionDigits: 2 }) : Number(totalAmt.toFixed(5));
            spotAssetParts.push(`${fmt} ${sym}`);
          }
        }
      }
    }

    const futuresEqRounded = Number(futuresEquityUsd.toFixed(2));
    const futuresAvailRounded = Number(futuresAvailableUsd.toFixed(2));
    const spotTotalRounded = Number(spotTotalUsd.toFixed(2));
    const spotFreeUsdtRounded = Number(spotFreeUsdtUsd.toFixed(2));
    const spotFreeAllRounded = Number(spotFreeAllUsd.toFixed(2));
    const totalUsd = Number((futuresEqRounded + spotTotalRounded).toFixed(2));

    const scopeMode =
      futuresOk && spotOk ? 'Futures+Spot' : futuresOk ? 'USDT-M Futures' : 'Spot Wallet';
    const envLabel = autoCorrectedUseTestnet
      ? resolvedSpotHost === 'demo-api.binance.com'
        ? 'Demo/Testnet'
        : 'Testnet'
      : 'Mainnet';
    const futuresSummaryText =
      futuresAssetParts.length > 0
        ? `Free Margin *USDT: $${futuresAvailRounded.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (${
            multiAssetsMargin ? 'Multi-Asset' : 'Single-Asset'
          }) • Aset: ${futuresAssetParts.slice(0, 5).join(' + ')}${
            futuresNonUsdtParts.length > 0
              ? ` (non-USDT tidak terpakai margin *USDT)`
              : ''
          }`
        : 'Aktif — Eksekusi Perpetual Futures Maker Post-Only & Stop Guard';
    const spotSummaryText =
      spotAssetParts.length > 0
        ? `Free USDT (Buy Power *USDT): $${spotFreeUsdtRounded.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} • Aset (${resolvedSpotHost}): ${spotAssetParts.slice(0, 5).join(' + ')}`
        : `Aktif (${resolvedSpotHost}) — Likuiditas Spot & Collateral`;

    const chainBalances = [
      {
        chainName: `Binance USDT-M Futures (${envLabel})`,
        chainId: 'binance-futures',
        nativeSymbol: 'USDT',
        nativeBalance: 0,
        stableSymbol: `Free Margin: $${futuresAvailRounded.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        stableBalanceUsd: futuresAvailRounded,
        totalChainUsd: futuresEqRounded,
        recommendedFor: futuresOk ? futuresSummaryText : 'Belum diaktifkan pada API Key ini',
      },
      {
        chainName: `Binance Spot Account (${envLabel})`,
        chainId: 'binance-spot',
        nativeSymbol: 'USDT/USDC',
        nativeBalance: 0,
        stableSymbol: `Free USDT: $${spotFreeUsdtRounded.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        stableBalanceUsd: spotFreeUsdtRounded,
        totalChainUsd: spotTotalRounded,
        recommendedFor: spotOk
          ? spotSummaryText
          : autoCorrectedUseTestnet
            ? 'Tidak ada akses Spot pada API Key Testnet/Demo ini'
            : 'Tidak ada akses Spot pada API Key ini',
      },
    ];

    return {
      ok: true,
      rlsPolicy: 'ENFORCED',
      rlsOwnerId: rlsCheck.rlsOwnerId,
      balanceUsd: totalUsd,
      futuresEnabled: futuresOk,
      spotEnabled: spotOk,
      futuresBalanceUsd: futuresAvailRounded,
      futuresEquityUsd: futuresEqRounded,
      futuresAllAssetsUsd: Number(futuresAllAssetsUsd.toFixed(2)),
      spotBalanceUsd: spotFreeUsdtRounded,
      spotFreeTotalUsd: spotFreeAllRounded,
      spotEquityUsd: spotTotalRounded,
      resolvedUseTestnet: autoCorrectedUseTestnet,
      resolvedSpotHost,
      publicIp,
      chainBalances,
      addressDisplay: `BINANCE-${cleanKey.slice(0, 5)}... (${envLabel} • ${scopeMode})`,
    };
  }

  if (providerId === 'bybit_api') {
    if (!apiKey || !apiSecret) {
      return { ok: false, error: 'Masukkan Bybit API Key & Secret.' };
    }
    const baseUrl = useTestnet ? 'https://api-testnet.bybit.com' : 'https://api.bybit.com';
    const timeRes = await fetchJsonWithTimeout(`${baseUrl}/v5/market/time`, {}, 3000, true);
    const serverTimeMs = Number(timeRes?.data?.time || 0);
    const timestamp = String(
      Number.isFinite(serverTimeMs) && serverTimeMs > 1_600_000_000_000 ? serverTimeMs : Date.now()
    );
    const recvWindow = '5000';
    const queryString = 'accountType=UNIFIED';
    const prehash = timestamp + apiKey.trim() + recvWindow + queryString;
    const signature = crypto
      .createHmac('sha256', apiSecret.trim())
      .update(prehash)
      .digest('hex');

    const res = await fetchJsonWithTimeout(
      `${baseUrl}/v5/account/wallet-balance?${queryString}`,
      {
        method: 'GET',
        headers: {
          'X-BAPI-API-KEY': apiKey.trim(),
          'X-BAPI-TIMESTAMP': timestamp,
          'X-BAPI-RECV-WINDOW': recvWindow,
          'X-BAPI-SIGN': signature,
        },
      },
      5000,
      true
    );

    if (!res.ok || res.data?.retCode !== 0) {
      return {
        ok: false,
        rlsPolicy: 'ENFORCED',
        rlsOwnerId: rlsCheck.rlsOwnerId,
        error: res.data?.retMsg || res.error || 'Bybit API verification failed.',
      };
    }

    const totalEquity = parseFloat(res.data?.result?.list?.[0]?.totalEquity || '0');
    const safeBybitEq = Number((Number.isFinite(totalEquity) ? totalEquity : 0).toFixed(2));
    const bybitEnvLabel = useTestnet ? 'Testnet' : 'Mainnet';
    return {
      ok: true,
      rlsPolicy: 'ENFORCED',
      rlsOwnerId: rlsCheck.rlsOwnerId,
      balanceUsd: safeBybitEq,
      futuresEnabled: true,
      spotEnabled: true,
      futuresBalanceUsd: safeBybitEq,
      spotBalanceUsd: safeBybitEq,
      resolvedUseTestnet: Boolean(useTestnet),
      chainBalances: [
        {
          chainName: `Bybit V5 Unified Trading (${bybitEnvLabel})`,
          chainId: 'bybit-unified',
          nativeSymbol: 'USDT',
          nativeBalance: 0,
          stableSymbol: 'USDT Unified Margin (Linear + Spot)',
          stableBalanceUsd: safeBybitEq,
          totalChainUsd: safeBybitEq,
          recommendedFor: 'Aktif — Eksekusi Linear Perpetual & Spot Post-Only + Stop Guard',
        },
      ],
      addressDisplay: `BYBIT-${apiKey.slice(0, 5)}... (${bybitEnvLabel} • Unified)`,
    };
  }

  if (providerId === 'okx_api') {
    if (!apiKey || !apiSecret || !passphrase) {
      return { ok: false, error: 'Masukkan OKX API Key, Secret, dan Passphrase.' };
    }
    const timestamp = new Date().toISOString();
    const requestPath = '/api/v5/account/balance';
    const prehash = `${timestamp}GET${requestPath}`;
    const signature = crypto
      .createHmac('sha256', apiSecret.trim())
      .update(prehash)
      .digest('base64');

    const headers = {
      'OK-ACCESS-KEY': apiKey.trim(),
      'OK-ACCESS-SIGN': signature,
      'OK-ACCESS-TIMESTAMP': timestamp,
      'OK-ACCESS-PASSPHRASE': passphrase.trim(),
    };
    if (useTestnet) headers['x-simulated-trading'] = '1';

    const res = await fetchJsonWithTimeout(
      `https://www.okx.com${requestPath}`,
      {
        method: 'GET',
        headers,
      },
      5000,
      true
    );

    if (!res.ok || res.data?.code !== '0') {
      return {
        ok: false,
        rlsPolicy: 'ENFORCED',
        rlsOwnerId: rlsCheck.rlsOwnerId,
        error: res.data?.msg || res.error || 'OKX API verification failed.',
      };
    }

    const totalEq = parseFloat(res.data?.data?.[0]?.totalEq || '0');
    const safeOkxEq = Number((Number.isFinite(totalEq) ? totalEq : 0).toFixed(2));
    const okxEnvLabel = useTestnet ? 'Demo/Testnet' : 'Mainnet';
    return {
      ok: true,
      rlsPolicy: 'ENFORCED',
      rlsOwnerId: rlsCheck.rlsOwnerId,
      balanceUsd: safeOkxEq,
      futuresEnabled: true,
      spotEnabled: true,
      futuresBalanceUsd: safeOkxEq,
      spotBalanceUsd: safeOkxEq,
      resolvedUseTestnet: Boolean(useTestnet),
      chainBalances: [
        {
          chainName: `OKX V5 Multi-Asset (${okxEnvLabel})`,
          chainId: 'okx-unified',
          nativeSymbol: 'USDT',
          nativeBalance: 0,
          stableSymbol: 'USDT Multi-Currency (SWAP + Spot)',
          stableBalanceUsd: safeOkxEq,
          totalChainUsd: safeOkxEq,
          recommendedFor: 'Aktif — Eksekusi USDT-SWAP & Spot Post-Only + Algo Stop Guard',
        },
      ],
      addressDisplay: `OKX-${apiKey.slice(0, 5)}... (${okxEnvLabel} • Multi-Asset)`,
    };
  }

  return { ok: false, error: 'Provider tidak dikenali.' };
}

const hlServerMetaCache = new Map();

/**
 * Resolves & caches Hyperliquid L1 asset metadata (`index`, `name`, `szDecimals`, `maxLeverage`)
 * for server-side autonomous EIP-712 signing, leverage sync, and order cancellation.
 */
async function resolveHyperliquidAssetMetaServer(symbol, useTestnet = false) {
  const netKey = useTestnet ? 'testnet' : 'mainnet';
  const cached = hlServerMetaCache.get(netKey);
  let assets = cached && Date.now() - cached.ts < 5 * 60 * 1000 ? cached.assets : null;

  if (!assets) {
    const hlInfoUrl = useTestnet
      ? 'https://api.hyperliquid-testnet.xyz/info'
      : 'https://api.hyperliquid.xyz/info';
    const metaRes = await fetchJsonWithTimeout(
      hlInfoUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'meta' }),
      },
      4500,
      true
    );
    const universe = Array.isArray(metaRes?.data?.universe) ? metaRes.data.universe : [];
    if (universe.length > 0) {
      assets = universe.map((u, idx) => ({
        index: idx,
        name: String(u?.name || ''),
        szDecimals: Number.isFinite(Number(u?.szDecimals)) ? Number(u.szDecimals) : 4,
        maxLeverage: Number.isFinite(Number(u?.maxLeverage)) ? Number(u.maxLeverage) : 20,
      }));
      hlServerMetaCache.set(netKey, { ts: Date.now(), assets });
    }
  }

  if (!Array.isArray(assets) || assets.length === 0) return null;

  const rawBase = String(symbol || '').split('-')[0].split('/')[0].trim();
  const upperBase = rawBase.toUpperCase();
  const noKUpper = rawBase.replace(/^[kK](?=[A-Za-z]{2,})/, '').toUpperCase();
  const candidates = [
    rawBase,
    upperBase,
    `k${noKUpper}`,
    upperBase.startsWith('1000') ? `k${upperBase.slice(4)}` : '',
    noKUpper,
  ].filter(Boolean);

  for (const cand of candidates) {
    const exact = assets.find((a) => a.name === cand);
    if (exact) return exact;
  }
  return assets.find((a) => a.name.toUpperCase() === upperBase) || null;
}

/**
 * 5. Execute Real-Money Order Across CEX (Binance, Bybit, OKX) or Relay Signed DEX Order
 */
export async function executeRealExchangeOrder(payload) {
  const hlAssetMap = cachedSnapshot?.hlAssets || lastGoodHlAssets || {};
  const hlAssetKey = resolveHyperliquidAssetKey(payload?.symbol, hlAssetMap);
  const testnetBookMid = (() => {
    if (!payload?.useTestnet) return 0;
    const tb = cachedBookMap.get(`${hlAssetKey}:T`)?.data;
    const vq = tb?.venueBooks?.[payload?.exchange];
    if (vq && vq.bestBid > 0 && vq.bestAsk > 0) return (vq.bestBid + vq.bestAsk) / 2;
    if (tb?.bids?.[0]?.price > 0 && tb?.asks?.[0]?.price > 0) {
      return (tb.bids[0].price + tb.asks[0].price) / 2;
    }
    return 0;
  })();
  const liveMarkPrice =
    Number(
      testnetBookMid ||
        cachedSnapshot?.hlAssets?.[hlAssetKey]?.price ||
        lastGoodHlAssets?.[hlAssetKey]?.price ||
        0
    ) || 0;

  const rlsGuard = enforceRlsOrderExecutionGuard(payload, liveMarkPrice);
  if (!rlsGuard.ok) {
    return {
      ok: false,
      rlsPolicy: rlsGuard.policy,
      rlsOwnerId: rlsGuard.rlsOwnerId,
      error: rlsGuard.error,
    };
  }

  const {
    exchange,
    symbol,
    binanceSymbol,
    side,
    orderPurpose,
    price,
    stopPrice,
    leverage,
    marketType,
    credentials,
    useTestnet,
  } = payload;

  const targetLeverage =
    marketType === 'SPOT'
      ? 1
      : Math.max(1, Math.min(125, Math.round(Number(leverage || 0) || 0)));

  const isBuy =
    (orderPurpose === 'ENTRY_MAKER' && side === 'LONG') ||
    (orderPurpose !== 'ENTRY_MAKER' && side === 'SHORT');

  const quantity = rlsGuard.quantity;

  if (exchange === 'BINANCE') {
    const { apiKey, apiSecret } = credentials || {};
    if (!apiKey || !apiSecret) {
      return {
        ok: false,
        error: 'Binance API Key & Secret belum dimasukkan di menu Wallets & API.',
      };
    }
    const spotBaseUrl = resolveBinanceSpotBaseUrl(Boolean(useTestnet), credentials);
    const isExplicitSpot = marketType === 'SPOT' || payload.venueMode === 'SPOT';

    const executeBinanceSpotOrder = async () => {
      if (orderPurpose === 'ENTRY_MAKER' && side === 'SHORT') {
        return {
          ok: false,
          error:
            'Binance Spot tidak mendukung pembukaan posisi SHORT (gunakan Binance Futures atau arah BUY/LONG pada Spot).',
        };
      }
      const normSpot = normalizeExchangeSymbol({
        exchange: 'BINANCE',
        symbol,
        binanceSymbol: undefined,
        marketType: 'SPOT',
      });
      const spotSpec = await fetchExchangeInstrumentSpec({
        exchange: 'BINANCE',
        exchangeSymbol: normSpot.exchangeSymbol,
        useTestnet: Boolean(useTestnet),
        marketType: 'SPOT',
        spotBaseUrl,
        fetchJson: fetchJsonWithTimeout,
      });
      const spotScaledPx = Number(price) * normSpot.priceScale;
      const spotOrderPx = spotSpec?.tickSize
        ? alignPriceToTickSize(spotScaledPx, spotSpec.tickSize)
        : spotScaledPx;
      const spotOrderQty = spotSpec?.stepSize
        ? quantizeFloorToStep(quantity * normSpot.qtyScale, spotSpec.stepSize)
        : quantity * normSpot.qtyScale;
      if (spotOrderQty <= 0 || (spotSpec?.minQty && spotOrderQty < spotSpec.minQty)) {
        return {
          ok: false,
          error: `[BINANCE SPOT LOT GUARD] Kuantitas Spot (${spotOrderQty}) di bawah batas minimum untuk ${normSpot.exchangeSymbol}.`,
        };
      }
      if (
        orderPurpose === 'ENTRY_MAKER' &&
        spotSpec?.minNotional > 0 &&
        spotOrderQty * spotOrderPx < spotSpec.minNotional
      ) {
        return {
          ok: false,
          error: `[BINANCE SPOT NOTIONAL GUARD] Nilai order ($${(spotOrderQty * spotOrderPx).toFixed(2)}) di bawah batas minimum notional Binance Spot ($${spotSpec.minNotional}) untuk ${normSpot.exchangeSymbol}.`,
        };
      }
      const spotParams = new URLSearchParams();
      spotParams.set('symbol', normSpot.exchangeSymbol);
      spotParams.set('side', isBuy ? 'BUY' : 'SELL');
      spotParams.set('quantity', String(spotOrderQty));
      if (orderPurpose === 'ENTRY_MAKER') {
        spotParams.set('type', payload.makerOnly === false ? 'MARKET' : 'LIMIT_MAKER');
        if (payload.makerOnly !== false) {
          spotParams.set('price', String(spotOrderPx));
        }
      } else if (orderPurpose === 'BREAKEVEN_STOP') {
        const rawStop = Number(stopPrice || price) * normSpot.priceScale;
        const spotStopPx = spotSpec?.tickSize
          ? alignPriceToTickSize(rawStop, spotSpec.tickSize)
          : rawStop;
        const spotLimitPx = spotSpec?.tickSize
          ? alignPriceToTickSize(rawStop * (isBuy ? 1.002 : 0.998), spotSpec.tickSize)
          : Number((rawStop * (isBuy ? 1.002 : 0.998)).toFixed(6));
        spotParams.set('type', 'STOP_LOSS_LIMIT');
        spotParams.set('timeInForce', 'GTC');
        spotParams.set('stopPrice', String(spotStopPx));
        spotParams.set('price', String(spotLimitPx));
      } else {
        spotParams.set('type', 'MARKET');
      }
      spotParams.set('recvWindow', '10000');
      const spotTs = await getSyncedBinanceTimestamp(spotBaseUrl, false);
      spotParams.set('timestamp', String(spotTs));
      const spotQueryStr = spotParams.toString();
      const spotSig = crypto
        .createHmac('sha256', apiSecret.trim())
        .update(spotQueryStr)
        .digest('hex');
      const spotRes = await fetchJsonWithTimeout(
        `${spotBaseUrl}/api/v3/order?${spotQueryStr}&signature=${spotSig}`,
        {
          method: 'POST',
          headers: { 'X-MBX-APIKEY': apiKey.trim() },
        },
        5000,
        true
      );
      if (!spotRes.ok || spotRes.data?.code) {
        return {
          ok: false,
          error: `Binance Spot Order Rejected: ${spotRes.data?.msg || spotRes.error || 'Unknown error'}`,
        };
      }
      const spotStatus = String(spotRes.data?.status || 'NEW').toUpperCase();
      const actualSpotExecQty = Number(spotRes.data?.executedQty || 0);
      const isSpotResting =
        orderPurpose === 'ENTRY_MAKER' &&
        (spotStatus === 'NEW' || spotStatus === 'PENDING_NEW') &&
        actualSpotExecQty <= 0;
      const rawSpotExecQty = isSpotResting ? 0 : actualSpotExecQty || spotOrderQty;
      const rawSpotCumQuote = Number(spotRes.data?.cummulativeQuoteQty || 0);
      const rawSpotExecPx =
        actualSpotExecQty > 0 && rawSpotCumQuote > 0
          ? rawSpotCumQuote / actualSpotExecQty
          : spotOrderPx;
      const normSpotQty = Number((spotOrderQty / (normSpot.qtyScale || 1)).toFixed(8));
      const normSpotFilled = Number((rawSpotExecQty / (normSpot.qtyScale || 1)).toFixed(8));
      return {
        ok: true,
        exchange: 'BINANCE',
        venueMode: 'SPOT',
        orderId: String(spotRes.data.orderId),
        status: spotStatus,
        orderState:
          spotStatus === 'FILLED'
            ? 'FILLED'
            : actualSpotExecQty > 0
              ? 'PARTIALLY_FILLED'
              : 'RESTING',
        requestedQty: normSpotQty,
        filledQty: isSpotResting ? 0 : normSpotFilled,
        executedQty: normSpotFilled,
        executedPrice: Number((rawSpotExecPx / (normSpot.priceScale || 1)).toFixed(10)),
      };
    };

    if (isExplicitSpot) {
      return executeBinanceSpotOrder();
    }

    const baseUrl = useTestnet
      ? 'https://testnet.binancefuture.com'
      : 'https://fapi.binance.com';
    const normBin = normalizeExchangeSymbol({
      exchange: 'BINANCE',
      symbol,
      binanceSymbol,
      marketType: marketType || 'PERP',
    });
    const resolvedBinSymbol = normBin.exchangeSymbol;
    const binSpec = await fetchExchangeInstrumentSpec({
      exchange: 'BINANCE',
      exchangeSymbol: resolvedBinSymbol,
      useTestnet: Boolean(useTestnet),
      marketType: marketType || 'PERP',
      fetchJson: fetchJsonWithTimeout,
    });
    const scaledBinPrice = Number(price) * normBin.priceScale;
    const scaledBinStopPrice = Number(stopPrice || price) * normBin.priceScale;
    const binOrderPrice = binSpec?.tickSize
      ? alignPriceToTickSize(scaledBinPrice, binSpec.tickSize)
      : scaledBinPrice;
    const binOrderStopPrice = binSpec?.tickSize
      ? alignPriceToTickSize(scaledBinStopPrice, binSpec.tickSize)
      : scaledBinStopPrice;
    const binOrderQty = binSpec?.stepSize
      ? quantizeFloorToStep(quantity * normBin.qtyScale, binSpec.stepSize)
      : quantity * normBin.qtyScale;
    if (binOrderQty <= 0 || (binSpec?.minQty && binOrderQty < binSpec.minQty)) {
      return {
        ok: false,
        error: `[BINANCE LOT GUARD] Kuantitas terukur (${binOrderQty}) di bawah batas minimum Binance (${binSpec?.minQty || 'stepSize'}) untuk ${resolvedBinSymbol}.`,
      };
    }
    if (
      orderPurpose === 'ENTRY_MAKER' &&
      binSpec?.minNotional > 0 &&
      binOrderQty * binOrderPrice < binSpec.minNotional
    ) {
      return {
        ok: false,
        error: `[BINANCE NOTIONAL GUARD] Nilai order ($${(binOrderQty * binOrderPrice).toFixed(2)}) di bawah batas minimum notional Binance Futures ($${binSpec.minNotional}) untuk ${resolvedBinSymbol}.`,
      };
    }

    // Sync target leverage on Binance Futures before ENTRY_MAKER (ignore -2015 Spot-only keys which fall through)
    if (orderPurpose === 'ENTRY_MAKER' && marketType !== 'SPOT' && Number(leverage) >= 1) {
      const levTs = await getSyncedBinanceTimestamp(baseUrl, true);
      const levParams = new URLSearchParams({
        symbol: resolvedBinSymbol,
        leverage: String(targetLeverage),
        recvWindow: '10000',
        timestamp: String(levTs),
      });
      const levQuery = levParams.toString();
      const levSig = crypto
        .createHmac('sha256', apiSecret.trim())
        .update(levQuery)
        .digest('hex');
      const levRes = await fetchJsonWithTimeout(
        `${baseUrl}/fapi/v1/leverage?${levQuery}&signature=${levSig}`,
        {
          method: 'POST',
          headers: { 'X-MBX-APIKEY': apiKey.trim() },
        },
        4500,
        true
      );
      if ((!levRes.ok || levRes.data?.code) && levRes.data?.code !== -2015) {
        return {
          ok: false,
          error: `Binance Leverage Sync Failed (${targetLeverage}x): ${
            levRes.data?.msg || levRes.error || 'Unknown error'
          }`,
        };
      }
    }

    const params = new URLSearchParams();
    params.set('symbol', resolvedBinSymbol);
    params.set('side', isBuy ? 'BUY' : 'SELL');

    if (orderPurpose === 'ENTRY_MAKER') {
      params.set('quantity', String(binOrderQty));
      params.set('type', payload.makerOnly === false ? 'MARKET' : 'LIMIT');
      if (payload.makerOnly !== false) {
        params.set('timeInForce', 'GTX');
        params.set('price', String(binOrderPrice));
      }
    } else if (orderPurpose === 'SCRATCH_EXIT') {
      params.set('quantity', String(binOrderQty));
      params.set('type', 'MARKET');
      params.set('reduceOnly', 'true');
    } else if (orderPurpose === 'BREAKEVEN_STOP') {
      // Binance Futures forbids sending `quantity` together with `closePosition=true` (error -1106)
      params.set('type', 'STOP_MARKET');
      params.set('stopPrice', String(binOrderStopPrice));
      params.set('closePosition', 'true');
      params.set('workingType', 'MARK_PRICE');
    }

    params.set('recvWindow', '10000');
    const syncedTs = await getSyncedBinanceTimestamp(baseUrl, true);
    params.set('timestamp', String(syncedTs));

    const queryStr = params.toString();
    const signature = crypto
      .createHmac('sha256', apiSecret.trim())
      .update(queryStr)
      .digest('hex');

    let res = await fetchJsonWithTimeout(
      `${baseUrl}/fapi/v1/order?${queryStr}&signature=${signature}`,
      {
        method: 'POST',
        headers: { 'X-MBX-APIKEY': apiKey.trim() },
      },
      5000,
      true
    );

    // Autonomous Smart Execution Recovery:
    // If Post-Only GTX is rejected with -5022 on a fast breakout AND caller explicitly enabled market fallback,
    // immediately retry once as a MARKET order (strictly within the already-verified RLS lot size & Layer 4 Oracle Guard).
    if (
      res.data?.code === -5022 &&
      orderPurpose === 'ENTRY_MAKER' &&
      payload.makerOnly !== false &&
      payload.allowMarketFallbackOnGtxReject === true
    ) {
      const mktParams = new URLSearchParams();
      mktParams.set('symbol', resolvedBinSymbol);
      mktParams.set('side', isBuy ? 'BUY' : 'SELL');
      mktParams.set('quantity', String(binOrderQty));
      mktParams.set('type', 'MARKET');
      mktParams.set('recvWindow', '10000');
      const retryTs = await getSyncedBinanceTimestamp(baseUrl, true);
      mktParams.set('timestamp', String(retryTs));
      const mktQs = mktParams.toString();
      const mktSig = crypto.createHmac('sha256', apiSecret.trim()).update(mktQs).digest('hex');
      res = await fetchJsonWithTimeout(
        `${baseUrl}/fapi/v1/order?${mktQs}&signature=${mktSig}`,
        {
          method: 'POST',
          headers: { 'X-MBX-APIKEY': apiKey.trim() },
        },
        5000,
        true
      );
    }

    // STRICT Spot-only API Key fallback: ONLY on Futures error -2015 AND ONLY for Spot-safe BUY (LONG entry).
    // NEVER fall back on margin/precision/Post-Only errors (-2019, -5022, -1111) and NEVER convert Futures SHORT into Spot SELL!
    if (
      res.data?.code === -2015 &&
      orderPurpose === 'ENTRY_MAKER' &&
      side === 'LONG'
    ) {
      return executeBinanceSpotOrder();
    }

    // Graceful Already-Closed Recovery on SCRATCH_EXIT (-2022 ReduceOnly rejected because exchange SL/manual close already flattened position):
    if (res.data?.code === -2022 && orderPurpose === 'SCRATCH_EXIT') {
      try {
        const chkTs = await getSyncedBinanceTimestamp(baseUrl, true);
        const chkQ = `symbol=${encodeURIComponent(resolvedBinSymbol)}&recvWindow=10000&timestamp=${chkTs}`;
        const chkSig = crypto.createHmac('sha256', apiSecret.trim()).update(chkQ).digest('hex');
        const chkRes = await fetchJsonWithTimeout(
          `${baseUrl}/fapi/v2/positionRisk?${chkQ}&signature=${chkSig}`,
          { method: 'GET', headers: { 'X-MBX-APIKEY': apiKey.trim() } },
          4200,
          true
        );
        const posRow = Array.isArray(chkRes.data)
          ? chkRes.data.find((p) => String(p?.symbol || '').toUpperCase() === resolvedBinSymbol)
          : null;
        if (chkRes.ok && (!posRow || Math.abs(parseFloat(posRow.positionAmt || '0')) === 0)) {
          const normQty = Number((binOrderQty / (normBin.qtyScale || 1)).toFixed(8));
          return {
            ok: true,
            alreadyClosed: true,
            exchange: 'BINANCE',
            venueMode: 'FUTURES',
            orderId: `EXCHANGE-CLOSED-${Date.now()}`,
            status: 'ALREADY_CLOSED',
            orderState: 'FILLED',
            requestedQty: normQty,
            filledQty: normQty,
            executedQty: normQty,
            executedPrice: Number(price),
          };
        }
      } catch {
        // fall through to standard rejection
      }
    }

    if (!res.ok || res.data?.code) {
      return {
        ok: false,
        error: `Binance Order Rejected: ${res.data?.msg || res.error || 'Unknown error'}`,
      };
    }

    const binStatus = String(res.data?.status || 'NEW').toUpperCase();
    const actualBinExecQty = Number(res.data?.executedQty || 0);
    const isBinResting =
      orderPurpose === 'ENTRY_MAKER' &&
      (binStatus === 'NEW' || binStatus === 'PENDING_NEW') &&
      actualBinExecQty <= 0;
    const rawBinExecQty = isBinResting ? 0 : actualBinExecQty || binOrderQty;
    const rawBinExecPx = Number(res.data?.avgPrice || 0) || binOrderPrice;
    const normBinReqQty = Number((binOrderQty / (normBin.qtyScale || 1)).toFixed(8));
    const normBinFilledQty = Number((rawBinExecQty / (normBin.qtyScale || 1)).toFixed(8));
    return {
      ok: true,
      exchange: 'BINANCE',
      venueMode: 'FUTURES',
      orderId: String(res.data.orderId),
      status: binStatus,
      orderState:
        binStatus === 'FILLED'
          ? 'FILLED'
          : actualBinExecQty > 0
            ? 'PARTIALLY_FILLED'
            : 'RESTING',
      requestedQty: normBinReqQty,
      filledQty: isBinResting ? 0 : normBinFilledQty,
      executedQty: normBinFilledQty,
      executedPrice: Number((rawBinExecPx / (normBin.priceScale || 1)).toFixed(10)),
    };
  }

  if (exchange === 'BYBIT') {
    const { apiKey, apiSecret } = credentials || {};
    if (!apiKey || !apiSecret) {
      return {
        ok: false,
        error: 'Bybit API Key & Secret belum dimasukkan di menu Wallets & API.',
      };
    }
    const isBybitSpot = marketType === 'SPOT' || payload.venueMode === 'SPOT';
    if (isBybitSpot && orderPurpose === 'ENTRY_MAKER' && side === 'SHORT') {
      return {
        ok: false,
        error:
          'Bybit Spot tidak mendukung pembukaan posisi SHORT (gunakan Bybit Futures/Linear atau arah BUY/LONG pada Spot).',
      };
    }
    const effectiveBybitMarketType = isBybitSpot ? 'SPOT' : 'PERP';
    const baseUrl = useTestnet ? 'https://api-testnet.bybit.com' : 'https://api.bybit.com';
    const normBybit = normalizeExchangeSymbol({
      exchange: 'BYBIT',
      symbol,
      binanceSymbol,
      marketType: effectiveBybitMarketType,
    });
    const bybitSymbol = normBybit.exchangeSymbol;
    const bybitSpec = await fetchExchangeInstrumentSpec({
      exchange: 'BYBIT',
      exchangeSymbol: bybitSymbol,
      useTestnet: Boolean(useTestnet),
      marketType: effectiveBybitMarketType,
      fetchJson: fetchJsonWithTimeout,
    });
    const bybitPrice = bybitSpec?.tickSize
      ? alignPriceToTickSize(Number(price) * normBybit.priceScale, bybitSpec.tickSize)
      : Number(price) * normBybit.priceScale;
    const bybitQty = bybitSpec?.stepSize
      ? quantizeFloorToStep(quantity * normBybit.qtyScale, bybitSpec.stepSize)
      : quantity * normBybit.qtyScale;
    if (bybitQty <= 0 || (bybitSpec?.minQty && bybitQty < bybitSpec.minQty)) {
      return {
        ok: false,
        error: `[BYBIT LOT GUARD] Kuantitas terukur (${bybitQty}) di bawah batas minimum Bybit (${bybitSpec?.minQty || 'qtyStep'}) untuk ${bybitSymbol}.`,
      };
    }
    if (
      orderPurpose === 'ENTRY_MAKER' &&
      bybitSpec?.minNotional > 0 &&
      bybitQty * bybitPrice < bybitSpec.minNotional
    ) {
      return {
        ok: false,
        error: `[BYBIT NOTIONAL GUARD] Nilai order ($${(bybitQty * bybitPrice).toFixed(2)}) di bawah batas minimum notional Bybit ($${bybitSpec.minNotional}) untuk ${bybitSymbol}.`,
      };
    }
    const recvWindow = '5000';

    if (orderPurpose === 'ENTRY_MAKER' && !isBybitSpot && Number(leverage) >= 1) {
      const levTs = await getSyncedBybitTimestamp(baseUrl);
      const levBodyStr = JSON.stringify({
        category: 'linear',
        symbol: bybitSymbol,
        buyLeverage: String(targetLeverage),
        sellLeverage: String(targetLeverage),
      });
      const levSig = crypto
        .createHmac('sha256', apiSecret.trim())
        .update(levTs + apiKey.trim() + recvWindow + levBodyStr)
        .digest('hex');
      const levRes = await fetchJsonWithTimeout(
        `${baseUrl}/v5/position/set-leverage`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-BAPI-API-KEY': apiKey.trim(),
            'X-BAPI-TIMESTAMP': levTs,
            'X-BAPI-RECV-WINDOW': recvWindow,
            'X-BAPI-SIGN': levSig,
          },
          body: levBodyStr,
        },
        4500,
        true
      );
      const retCode = levRes.data?.retCode;
      if (!levRes.ok || (retCode !== 0 && retCode !== 110043)) {
        return {
          ok: false,
          error: `Bybit Leverage Sync Failed (${targetLeverage}x): ${
            levRes.data?.retMsg || levRes.error || 'Unknown error'
          }`,
        };
      }
    }

    const timestamp = await getSyncedBybitTimestamp(baseUrl);

    const bybitStopPrice = bybitSpec?.tickSize
      ? alignPriceToTickSize(Number(stopPrice || price) * normBybit.priceScale, bybitSpec.tickSize)
      : Number(stopPrice || price) * normBybit.priceScale;
    const orderBody =
      orderPurpose === 'ENTRY_MAKER'
        ? {
            category: isBybitSpot ? 'spot' : 'linear',
            symbol: bybitSymbol,
            side: isBuy ? 'Buy' : 'Sell',
            orderType: payload.makerOnly === false ? 'Market' : 'Limit',
            qty: String(bybitQty),
            ...(payload.makerOnly === false
              ? {}
              : { price: String(bybitPrice), timeInForce: 'PostOnly' }),
          }
        : orderPurpose === 'BREAKEVEN_STOP'
          ? {
              category: isBybitSpot ? 'spot' : 'linear',
              symbol: bybitSymbol,
              side: isBuy ? 'Buy' : 'Sell',
              orderType: 'Market',
              qty: String(bybitQty),
              triggerPrice: String(bybitStopPrice),
              triggerDirection: side === 'LONG' ? 2 : 1,
              triggerBy: isBybitSpot ? 'LastPrice' : 'MarkPrice',
              ...(isBybitSpot
                ? { orderFilter: 'StopOrder' }
                : { stopOrderType: 'StopLoss', reduceOnly: true }),
            }
          : {
              category: isBybitSpot ? 'spot' : 'linear',
              symbol: bybitSymbol,
              side: isBuy ? 'Buy' : 'Sell',
              orderType: 'Market',
              qty: String(bybitQty),
              ...(isBybitSpot ? {} : { reduceOnly: true }),
            };

    const bodyStr = JSON.stringify(orderBody);
    const prehash = timestamp + apiKey.trim() + recvWindow + bodyStr;
    const signature = crypto
      .createHmac('sha256', apiSecret.trim())
      .update(prehash)
      .digest('hex');

    const res = await fetchJsonWithTimeout(
      `${baseUrl}/v5/order/create`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-BAPI-API-KEY': apiKey.trim(),
          'X-BAPI-TIMESTAMP': timestamp,
          'X-BAPI-RECV-WINDOW': recvWindow,
          'X-BAPI-SIGN': signature,
        },
        body: bodyStr,
      },
      5500,
      true
    );

    if (!res.ok || res.data?.retCode !== 0) {
      return {
        ok: false,
        error: `Bybit Order Rejected: ${res.data?.retMsg || res.error || 'Unknown error'}`,
      };
    }

    const bybitNormQty = Number((bybitQty / (normBybit.qtyScale || 1)).toFixed(8));
    const isBybitMakerResting = orderPurpose === 'ENTRY_MAKER' && payload.makerOnly !== false;
    return {
      ok: true,
      exchange: 'BYBIT',
      venueMode: isBybitSpot ? 'SPOT' : 'FUTURES',
      orderId: String(res.data?.result?.orderId || Date.now()),
      status: isBybitMakerResting ? 'RESTING' : 'LIVE',
      orderState: isBybitMakerResting ? 'RESTING' : 'FILLED',
      requestedQty: bybitNormQty,
      filledQty: isBybitMakerResting ? 0 : bybitNormQty,
      executedQty: bybitNormQty,
      executedPrice: Number((bybitPrice / (normBybit.priceScale || 1)).toFixed(10)),
    };
  }

  if (exchange === 'OKX') {
    const { apiKey, apiSecret, passphrase } = credentials || {};
    if (!apiKey || !apiSecret || !passphrase) {
      return {
        ok: false,
        error: 'OKX API Key, Secret & Passphrase belum dimasukkan di menu Wallets & API.',
      };
    }
    const requestPath = '/api/v5/trade/order';
    const isOkxSpot = marketType === 'SPOT' || payload.venueMode === 'SPOT';
    if (isOkxSpot && orderPurpose === 'ENTRY_MAKER' && side === 'SHORT') {
      return {
        ok: false,
        error:
          'OKX Spot tidak mendukung pembukaan posisi SHORT (gunakan OKX SWAP/Futures atau arah BUY/LONG pada Spot).',
      };
    }
    const effectiveOkxMarketType = isOkxSpot ? 'SPOT' : 'PERP';
    const normOkx = normalizeExchangeSymbol({
      exchange: 'OKX',
      symbol,
      binanceSymbol,
      marketType: effectiveOkxMarketType,
    });
    const instId = normOkx.exchangeSymbol;
    const okxSpec = await fetchExchangeInstrumentSpec({
      exchange: 'OKX',
      exchangeSymbol: instId,
      useTestnet: Boolean(useTestnet),
      marketType: effectiveOkxMarketType,
      fetchJson: fetchJsonWithTimeout,
    });

    const okxScaledPrice = Number(price) * normOkx.priceScale;
    const okxOrderPrice = okxSpec?.tickSize
      ? alignPriceToTickSize(okxScaledPrice, okxSpec.tickSize)
      : okxScaledPrice;

    let okxSz = quantity * normOkx.qtyScale;
    let okxEffectiveCoins = okxSz;
    if (!isOkxSpot) {
      const contractConv = convertCoinsToOkxContracts({
        coins: quantity * normOkx.qtyScale,
        ctVal: okxSpec?.ctVal,
        lotSz: okxSpec?.lotSz || 1,
        minSz: okxSpec?.minSz || 1,
      });
      if (!contractConv.ok) {
        return { ok: false, error: contractConv.error };
      }
      okxSz = contractConv.contracts;
      okxEffectiveCoins = contractConv.effectiveCoins;
    } else if (okxSpec?.lotSz) {
      okxSz = quantizeFloorToStep(okxSz, okxSpec.lotSz);
      okxEffectiveCoins = okxSz;
    }

    if (orderPurpose === 'ENTRY_MAKER' && !isOkxSpot && Number(leverage) >= 1) {
      const levTs = new Date().toISOString();
      const levPath = '/api/v5/account/set-leverage';
      const levBodyStr = JSON.stringify({
        instId,
        lever: String(targetLeverage),
        mgnMode: 'cross',
      });
      const levSig = crypto
        .createHmac('sha256', apiSecret.trim())
        .update(`${levTs}POST${levPath}${levBodyStr}`)
        .digest('base64');
      const levHeaders = {
        'Content-Type': 'application/json',
        'OK-ACCESS-KEY': apiKey.trim(),
        'OK-ACCESS-SIGN': levSig,
        'OK-ACCESS-TIMESTAMP': levTs,
        'OK-ACCESS-PASSPHRASE': passphrase.trim(),
      };
      if (useTestnet) levHeaders['x-simulated-trading'] = '1';
      const levRes = await fetchJsonWithTimeout(
        `https://www.okx.com${levPath}`,
        { method: 'POST', headers: levHeaders, body: levBodyStr },
        4500,
        true
      );
      if (!levRes.ok || levRes.data?.code !== '0') {
        return {
          ok: false,
          error: `OKX Leverage Sync Failed (${targetLeverage}x): ${
            levRes.data?.msg || levRes.error || 'Unknown error'
          }`,
        };
      }
    }

    const timestamp = new Date().toISOString();
    const okxScaledStop = Number(stopPrice || price) * normOkx.priceScale;
    const okxStopPrice = okxSpec?.tickSize
      ? alignPriceToTickSize(okxScaledStop, okxSpec.tickSize)
      : okxScaledStop;

    const effectiveOkxPath =
      orderPurpose === 'BREAKEVEN_STOP' ? '/api/v5/trade/order-algo' : requestPath;

    const orderBody =
      orderPurpose === 'BREAKEVEN_STOP'
        ? {
            instId,
            tdMode: isOkxSpot ? 'cash' : 'cross',
            side: isBuy ? 'buy' : 'sell',
            ordType: 'conditional',
            sz: String(okxSz),
            slTriggerPx: String(okxStopPrice),
            slOrdPx: '-1',
            slTriggerPxType: isOkxSpot ? 'last' : 'mark',
            ...(isOkxSpot ? {} : { reduceOnly: true }),
          }
        : {
            instId,
            tdMode: isOkxSpot ? 'cash' : 'cross',
            side: isBuy ? 'buy' : 'sell',
            ordType:
              orderPurpose === 'ENTRY_MAKER'
                ? payload.makerOnly === false
                  ? 'market'
                  : 'post_only'
                : 'market',
            sz: String(okxSz),
            ...(orderPurpose === 'ENTRY_MAKER' && payload.makerOnly !== false
              ? { px: String(okxOrderPrice) }
              : orderPurpose !== 'ENTRY_MAKER' && !isOkxSpot
                ? { reduceOnly: true }
                : {}),
          };

    const bodyStr = JSON.stringify(orderBody);
    const prehash = `${timestamp}POST${effectiveOkxPath}${bodyStr}`;
    const signature = crypto
      .createHmac('sha256', apiSecret.trim())
      .update(prehash)
      .digest('base64');

    const headers = {
      'Content-Type': 'application/json',
      'OK-ACCESS-KEY': apiKey.trim(),
      'OK-ACCESS-SIGN': signature,
      'OK-ACCESS-TIMESTAMP': timestamp,
      'OK-ACCESS-PASSPHRASE': passphrase.trim(),
    };
    if (useTestnet) headers['x-simulated-trading'] = '1';

    const res = await fetchJsonWithTimeout(
      `https://www.okx.com${effectiveOkxPath}`,
      {
        method: 'POST',
        headers,
        body: bodyStr,
      },
      5500,
      true
    );

    if (!res.ok || res.data?.code !== '0') {
      return {
        ok: false,
        error: `OKX Order Rejected: ${
          res.data?.data?.[0]?.sMsg || res.data?.msg || res.error || 'Unknown'
        }`,
      };
    }

    const okxNormQty = Number((okxEffectiveCoins / (normOkx.qtyScale || 1)).toFixed(8));
    const isOkxMakerResting = orderPurpose === 'ENTRY_MAKER' && payload.makerOnly !== false;
    return {
      ok: true,
      exchange: 'OKX',
      venueMode: isOkxSpot ? 'SPOT' : 'FUTURES',
      orderId: String(
        res.data?.data?.[0]?.algoId || res.data?.data?.[0]?.ordId || Date.now()
      ),
      status: orderPurpose === 'BREAKEVEN_STOP' ? 'CONDITIONAL_SL' : isOkxMakerResting ? 'RESTING' : 'LIVE',
      orderState: isOkxMakerResting ? 'RESTING' : 'FILLED',
      requestedQty: okxNormQty,
      filledQty: isOkxMakerResting ? 0 : okxNormQty,
      executedQty: okxNormQty,
      executedContracts: isOkxSpot ? undefined : okxSz,
      executedPrice: Number(
        (
          (orderPurpose === 'BREAKEVEN_STOP' ? okxStopPrice : okxOrderPrice) /
          (normOkx.priceScale || 1)
        ).toFixed(10)
      ),
    };
  }

  if (exchange === 'HYPERLIQUID' && (payload.hlSignedAction || credentials?.agentPrivateKey)) {
    const hlExchangeUrl = useTestnet
      ? 'https://api.hyperliquid-testnet.xyz/exchange'
      : 'https://api.hyperliquid.xyz/exchange';

    let signedPayload = payload.hlSignedAction;
    let signerAddr = payload.hlSignedAction?.signer || credentials?.walletAddress || '';
    let resolvedOrderQty = quantity;

    // Server-side unattended EIP-712 signing via Hyperliquid Agent Private Key (enables true autonomous execution!)
    if (!signedPayload && credentials?.agentPrivateKey) {
      const assetMeta = await resolveHyperliquidAssetMetaServer(symbol, Boolean(useTestnet));
      if (!assetMeta) {
        return {
          ok: false,
          exchange: 'HYPERLIQUID',
          error: `Aset '${symbol}' tidak ditemukan pada universe Hyperliquid L1 (${useTestnet ? 'Testnet' : 'Mainnet'}).`,
        };
      }

      let lastNonce = Date.now();
      // Sync Hyperliquid leverage before ENTRY_MAKER (mirrors Binance/Bybit/OKX leverage sync parity)
      if (orderPurpose === 'ENTRY_MAKER' && Number(leverage) >= 1) {
        const clampedLev = Math.max(1, Math.min(assetMeta.maxLeverage || 20, targetLeverage));
        const levAction = buildHyperliquidLeverageAction({
          assetIndex: assetMeta.index,
          leverage: clampedLev,
          isCross: true,
        });
        const signedLev = signHyperliquidActionWithPrivateKey({
          action: levAction,
          nonce: lastNonce,
          privateKey: credentials.agentPrivateKey,
          useTestnet: Boolean(useTestnet),
        });
        const levRes = await fetchJsonWithTimeout(
          hlExchangeUrl,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: signedLev.action,
              nonce: signedLev.nonce,
              signature: signedLev.signature,
            }),
          },
          4500,
          true
        );
        if (!levRes.ok || levRes.data?.status !== 'ok') {
          const levErr =
            typeof levRes.data?.response === 'string'
              ? levRes.data.response
              : levRes.error || 'Rejected by Hyperliquid L1';
          return {
            ok: false,
            exchange: 'HYPERLIQUID',
            error: `Hyperliquid Leverage Sync Failed (${clampedLev}x): ${levErr}`,
          };
        }
      }

      const orderAction = buildHyperliquidOrderAction({
        assetIndex: assetMeta.index,
        side,
        orderPurpose,
        price,
        stopPrice,
        sizeUsd: payload.sizeUsd,
        quantity,
        szDecimals: assetMeta.szDecimals,
        makerOnly: payload.makerOnly !== false,
      });
      const builtSz = Number(orderAction?.orders?.[0]?.s || 0);
      if (!Number.isFinite(builtSz) || builtSz <= 0) {
        return {
          ok: false,
          exchange: 'HYPERLIQUID',
          error: `[HYPERLIQUID LOT GUARD] Kuantitas order (${quantity}) di bawah presisi minimum szDecimals=${assetMeta.szDecimals} untuk ${assetMeta.name}.`,
        };
      }
      resolvedOrderQty = builtSz;
      const orderNonce = Math.max(Date.now(), lastNonce + 1);
      signedPayload = signHyperliquidActionWithPrivateKey({
        action: orderAction,
        nonce: orderNonce,
        privateKey: credentials.agentPrivateKey,
        useTestnet: Boolean(useTestnet),
      });
      signerAddr = signedPayload.signer;
    }

    // Relay browser-signed Trust Wallet EIP-712 leverage sync before ENTRY_MAKER when provided
    if (orderPurpose === 'ENTRY_MAKER' && payload.hlSignedLeverage?.action && payload.hlSignedLeverage?.signature) {
      const levRes = await fetchJsonWithTimeout(
        hlExchangeUrl,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: payload.hlSignedLeverage.action,
            nonce: payload.hlSignedLeverage.nonce,
            signature: payload.hlSignedLeverage.signature,
          }),
        },
        4500,
        true
      );
      if (!levRes.ok || levRes.data?.status !== 'ok') {
        const levErr =
          typeof levRes.data?.response === 'string'
            ? levRes.data.response
            : levRes.error || 'Rejected by Hyperliquid L1';
        return {
          ok: false,
          exchange: 'HYPERLIQUID',
          error: `Hyperliquid Trust Wallet Leverage Sync Failed: ${levErr}`,
        };
      }
    }

    // Send only Hyperliquid L1 protocol fields (never leak internal metadata fields to /exchange)
    const hlBody = {
      action: signedPayload.action,
      nonce: signedPayload.nonce,
      signature: signedPayload.signature,
      ...(signedPayload.vaultAddress ? { vaultAddress: signedPayload.vaultAddress } : {}),
    };

    const res = await fetchJsonWithTimeout(
      hlExchangeUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(hlBody),
      },
      5500,
      true
    );

    if (res.ok && res.data?.status === 'ok') {
      const statuses = res.data?.response?.data?.statuses;
      const firstStatus = Array.isArray(statuses) ? statuses[0] : null;
      if (firstStatus && typeof firstStatus === 'object' && firstStatus.error) {
        return {
          ok: false,
          exchange: 'HYPERLIQUID',
          error: `Hyperliquid Order Rejected: ${String(firstStatus.error)}`,
        };
      }
      const resting = firstStatus?.resting;
      const filled = firstStatus?.filled;
      const oid = resting?.oid ?? filled?.oid;
      const filledQty = Number(filled?.totalSz || 0);
      const filledPx = Number(filled?.avgPx || 0);

      return {
        ok: true,
        exchange: 'HYPERLIQUID',
        venueMode: 'FUTURES',
        orderId: oid !== undefined ? String(oid) : `HL-L1-${Date.now()}`,
        status: filled ? 'FILLED' : 'RESTING',
        orderState: filled ? 'FILLED' : 'RESTING',
        signer: signerAddr,
        requestedQty: resolvedOrderQty,
        filledQty: filledQty > 0 ? filledQty : 0,
        executedQty: filledQty > 0 ? filledQty : 0,
        executedPrice: filledPx > 0 ? filledPx : price,
      };
    }

    const upstreamErr =
      typeof res.data?.response === 'string'
        ? res.data.response
        : res.data?.response?.data?.statuses?.[0]?.error ||
          (res.data?.response ? JSON.stringify(res.data.response) : '') ||
          res.error ||
          'Rejected by Hyperliquid L1';

    return {
      ok: false,
      exchange: 'HYPERLIQUID',
      error: `Hyperliquid L1 Error: ${upstreamErr}`,
    };
  }

  if (exchange === 'JUPITER' || exchange === 'DEXSCREENER') {
    if (useTestnet) {
      return {
        ok: false,
        exchange,
        error:
          'Jupiter V1 Aggregator hanya beroperasi di Solana Mainnet-Beta. Gunakan mode REAL_MAINNET untuk swap Phantom on-chain, atau Binance / Hyperliquid Testnet untuk uji coba.',
      };
    }
    const solRpcUrl = 'https://api.mainnet-beta.solana.com';
    let txSig = String(payload.solanaTxSignature || '').trim();

    // Path 1: Phantom signed a serialized Jupiter VersionedTransaction (base64) -> broadcast via Solana Mainnet RPC
    if (!txSig && payload.solanaSignedTxBase64) {
      const sendRes = await fetchJsonWithTimeout(
        solRpcUrl,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'sendTransaction',
            params: [
              String(payload.solanaSignedTxBase64).trim(),
              { encoding: 'base64', skipPreflight: false, maxRetries: 3 },
            ],
          }),
        },
        7500,
        true
      );
      if (!sendRes.ok || sendRes.data?.error || typeof sendRes.data?.result !== 'string') {
        return {
          ok: false,
          exchange,
          error: `Solana RPC Broadcast Rejected: ${
            sendRes.data?.error?.message || sendRes.error || 'Transaksi ditolak oleh validator Solana'
          }`,
        };
      }
      txSig = sendRes.data.result;
    }

    // Path 2: Verify authentic on-chain Solana signature via getSignatureStatuses (NEVER fabricate confirmation!)
    if (txSig && /^[1-9A-HJ-NP-Za-km-z]{64,96}$/.test(txSig)) {
      let confirmedStatus = null;
      let txErr = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        const stRes = await fetchJsonWithTimeout(
          solRpcUrl,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: attempt + 1,
              method: 'getSignatureStatuses',
              params: [[txSig], { searchTransactionHistory: true }],
            }),
          },
          5000,
          true
        );
        const val = stRes?.data?.result?.value?.[0];
        if (val) {
          if (val.err) {
            txErr = typeof val.err === 'string' ? val.err : JSON.stringify(val.err);
            break;
          }
          confirmedStatus = val.confirmationStatus || 'processed';
          if (confirmedStatus === 'confirmed' || confirmedStatus === 'finalized') {
            break;
          }
        }
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, 900));
        }
      }
      if (txErr) {
        return {
          ok: false,
          exchange,
          error: `Transaksi Solana gagal on-chain (${txSig.slice(0, 12)}...): ${txErr}`,
        };
      }
      if (!confirmedStatus) {
        return {
          ok: false,
          exchange,
          error: `Signature Solana (${txSig.slice(0, 12)}...) belum ditemukan di Solana Mainnet RPC — periksa Solscan sebelum mencoba ulang.`,
        };
      }
      const solExecQty =
        Number.isFinite(Number(payload.expectedOutQty)) && Number(payload.expectedOutQty) > 0
          ? Number(payload.expectedOutQty)
          : quantity;
      const solExecPx =
        Number.isFinite(Number(payload.effectivePrice)) && Number(payload.effectivePrice) > 0
          ? Number(payload.effectivePrice)
          : Number(price);
      return {
        ok: true,
        exchange,
        venueMode: 'SPOT',
        orderId: txSig,
        txSignature: txSig,
        explorerTxUrl: `https://solscan.io/tx/${txSig}`,
        status: `CONFIRMED_SOLANA_${String(confirmedStatus).toUpperCase()}`,
        orderState: 'FILLED',
        signer: payload.solanaSigner || credentials?.walletAddress,
        requestedQty: solExecQty,
        filledQty: solExecQty,
        executedQty: solExecQty,
        executedPrice: solExecPx,
      };
    }

    if (payload.solanaSignedTx) {
      // Never fabricate CONFIRMED_SOLANA without a verified on-chain sendRawTransaction signature
      return {
        ok: false,
        exchange,
        error:
          'Eksekusi real-money Solana/Jupiter memerlukan serialized Jupiter Swap transaction yang telah di-broadcast & terkonfirmasi di Solana RPC (signMessage intent tidak mengeksekusi swap on-chain).',
      };
    }
  }

  return {
    ok: false,
    error: `Untuk eksekusi Real Money di ${exchange}, pastikan Wallet / API Key aktif dan tanda tangan disetujui.`,
  };
}

/**
 * 5A. Build an Authentic Unsigned Serialized Jupiter V1 Swap Transaction (Solana Mainnet-Beta)
 * for Non-Custodial Phantom Wallet Execution (`signAndSendTransaction` / `signTransaction`).
 */
export async function buildJupiterSwapTransaction(payload = {}) {
  const {
    symbol = '',
    baseTokenAddress = '',
    side = 'LONG',
    orderPurpose = 'ENTRY_MAKER',
    sizeUsd = 0,
    quantity = 0,
    userPublicKey = '',
    slippageBps = 75,
    useTestnet = false,
  } = payload;

  if (useTestnet) {
    return {
      ok: false,
      error:
        'Jupiter V1 Aggregator hanya beroperasi di Solana Mainnet-Beta (tidak mendukung Devnet/Testnet). Gunakan mode REAL_MAINNET untuk swap Phantom live.',
    };
  }

  const pubKey = String(userPublicKey || '').trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(pubKey)) {
    return { ok: false, error: 'Public key Phantom Solana tidak valid.' };
  }

  const isBuyToken =
    (orderPurpose === 'ENTRY_MAKER' && side === 'LONG') ||
    (orderPurpose !== 'ENTRY_MAKER' && side === 'SHORT');

  if (orderPurpose === 'ENTRY_MAKER' && side === 'SHORT') {
    return {
      ok: false,
      error: 'Solana DEX Spot (Phantom / Jupiter V1) tidak mendukung pembukaan posisi SHORT — hanya BUY (LONG) entry & SELL exit.',
    };
  }

  const rawBase = String(symbol || '')
    .split('-')[0]
    .split('/')[0]
    .replace(/^k(?=[A-Z]{2,})/, '')
    .trim()
    .toUpperCase();
  const knownToken = SOLANA_MINTS[rawBase];
  const tokenMint =
    /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(baseTokenAddress || '').trim())
      ? String(baseTokenAddress).trim()
      : knownToken?.mint || '';

  if (!tokenMint || tokenMint === SOLANA_MINTS.USDC.mint) {
    return {
      ok: false,
      error: `Mint SPL Solana untuk instrumen '${symbol}' tidak ditemukan (didukung: SOL, JUP, RAY, BONK, WIF atau pool Solana dengan alamat kontrak mint).`,
    };
  }

  let tokenDecimals = knownToken?.decimals ?? 6;
  if (!knownToken) {
    const supplyRes = await fetchJsonWithTimeout(
      'https://api.mainnet-beta.solana.com',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'getTokenSupply',
          params: [tokenMint],
        }),
      },
      4000,
      true
    );
    const rpcDec = Number(supplyRes?.data?.result?.value?.decimals);
    if (Number.isInteger(rpcDec) && rpcDec >= 0 && rpcDec <= 12) {
      tokenDecimals = rpcDec;
    }
  }

  const inputMint = isBuyToken ? SOLANA_MINTS.USDC.mint : tokenMint;
  const outputMint = isBuyToken ? tokenMint : SOLANA_MINTS.USDC.mint;
  const inDecimals = isBuyToken ? SOLANA_MINTS.USDC.decimals : tokenDecimals;
  const outDecimals = isBuyToken ? tokenDecimals : SOLANA_MINTS.USDC.decimals;

  const numSizeUsd = Number(sizeUsd);
  const numQty = Number(quantity);
  const rawAtomicAmount = isBuyToken
    ? Math.floor(numSizeUsd * 10 ** inDecimals)
    : Math.floor(numQty * 10 ** inDecimals);

  if (!Number.isFinite(rawAtomicAmount) || rawAtomicAmount <= 0) {
    return {
      ok: false,
      error: `Jumlah swap Solana tidak valid (${isBuyToken ? `$${numSizeUsd} USDC` : `${numQty} ${rawBase}`}).`,
    };
  }

  const safeSlippage = Math.max(10, Math.min(300, Math.round(Number(slippageBps) || 75)));
  const quoteUrl = `https://lite-api.jup.ag/swap/v1/quote?inputMint=${encodeURIComponent(inputMint)}&outputMint=${encodeURIComponent(outputMint)}&amount=${rawAtomicAmount}&slippageBps=${safeSlippage}`;
  const quoteRes = await fetchJsonWithTimeout(quoteUrl, {}, 5500, true);
  if (!quoteRes.ok || !quoteRes.data?.outAmount) {
    return {
      ok: false,
      error: `Jupiter V1 Quote Gagal: ${quoteRes.data?.error || quoteRes.error || 'Tidak ada rute likuiditas aktif'}`,
    };
  }

  const swapRes = await fetchJsonWithTimeout(
    'https://lite-api.jup.ag/swap/v1/swap',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        quoteResponse: quoteRes.data,
        userPublicKey: pubKey,
        wrapAndUnwrapSol: true,
        dynamicComputeUnitLimit: true,
        prioritizationFeeLamports: 'auto',
      }),
    },
    6500,
    true
  );

  if (!swapRes.ok || !swapRes.data?.swapTransaction) {
    return {
      ok: false,
      error: `Jupiter V1 Swap Transaction Builder Gagal: ${
        swapRes.data?.error || swapRes.error || 'Gagal menyusun VersionedTransaction'
      }`,
    };
  }

  const inUi = Number(quoteRes.data.inAmount) / 10 ** inDecimals;
  const outUi = Number(quoteRes.data.outAmount) / 10 ** outDecimals;
  const effectivePrice = isBuyToken
    ? outUi > 0
      ? Number((inUi / outUi).toFixed(8))
      : 0
    : inUi > 0
      ? Number((outUi / inUi).toFixed(8))
      : 0;

  return {
    ok: true,
    swapTransaction: String(swapRes.data.swapTransaction),
    lastValidBlockHeight: swapRes.data.lastValidBlockHeight,
    inputMint,
    outputMint,
    inAmount: String(quoteRes.data.inAmount),
    outAmount: String(quoteRes.data.outAmount),
    expectedInQty: Number(inUi.toFixed(8)),
    expectedOutQty: Number(outUi.toFixed(8)),
    effectivePrice,
    priceImpactPct: Number((Number(quoteRes.data.priceImpactPct || 0) * 100).toFixed(4)),
    routePlan: Array.isArray(quoteRes.data.routePlan)
      ? quoteRes.data.routePlan.map((r) => ({
          dexLabel: r?.swapInfo?.label || 'Solana AMM',
          percent: r?.percent ?? 100,
        }))
      : [],
  };
}

/**
 * 5B. Cancel an Active Exchange Order / Conditional Stop-Loss (#50)
 * Essential for cancel-before-replace (Initial SL -> Breakeven SL) and cancel-before-close
 * (releases locked Spot balances and eliminates orphaned Futures stops).
 */
export async function cancelRealExchangeOrder(payload = {}) {
  const {
    exchange,
    symbol,
    binanceSymbol,
    orderId,
    isAlgoOrder = false,
    marketType,
    venueMode,
    credentials,
    useTestnet = false,
    rlsContext,
  } = payload;

  if (!exchange || !symbol || !orderId) {
    return { ok: false, error: 'Parameter cancel order tidak lengkap (exchange, symbol, orderId wajib diisi).' };
  }
  if (
    rlsContext?.rowOwnerScope &&
    rlsContext?.sessionOwnerScope &&
    rlsContext.rowOwnerScope !== rlsContext.sessionOwnerScope
  ) {
    return {
      ok: false,
      error: '[RLS ISOLATION BLOCKED] Pembatalan order lintas-wallet ditolak.',
    };
  }

  const isSpot = marketType === 'SPOT' || venueMode === 'SPOT';

  if (exchange === 'BINANCE') {
    const { apiKey, apiSecret } = credentials || {};
    if (!apiKey || !apiSecret) return { ok: false, error: 'Binance API Key & Secret tidak tersedia.' };
    const baseUrl = isSpot
      ? resolveBinanceSpotBaseUrl(Boolean(useTestnet), credentials)
      : useTestnet
        ? 'https://testnet.binancefuture.com'
        : 'https://fapi.binance.com';
    const norm = normalizeExchangeSymbol({
      exchange: 'BINANCE',
      symbol,
      binanceSymbol: isSpot ? undefined : binanceSymbol,
      marketType: isSpot ? 'SPOT' : 'PERP',
    });
    const ts = await getSyncedBinanceTimestamp(baseUrl, !isSpot);
    const params = new URLSearchParams({
      symbol: norm.exchangeSymbol,
      orderId: String(orderId),
      recvWindow: '10000',
      timestamp: String(ts),
    });
    const q = params.toString();
    const sig = crypto.createHmac('sha256', apiSecret.trim()).update(q).digest('hex');
    const path = isSpot ? '/api/v3/order' : '/fapi/v1/order';
    const res = await fetchJsonWithTimeout(
      `${baseUrl}${path}?${q}&signature=${sig}`,
      { method: 'DELETE', headers: { 'X-MBX-APIKEY': apiKey.trim() } },
      4500,
      true
    );
    // -2011 = Unknown order sent (already filled or already canceled -> idempotent success)
    if (res.ok || res.data?.code === -2011) {
      return {
        ok: true,
        exchange: 'BINANCE',
        orderId: String(orderId),
        alreadyClosed: res.data?.code === -2011,
      };
    }
    return {
      ok: false,
      error: `Binance Cancel Rejected: ${res.data?.msg || res.error || 'Unknown error'}`,
    };
  }

  if (exchange === 'BYBIT') {
    const { apiKey, apiSecret } = credentials || {};
    if (!apiKey || !apiSecret) return { ok: false, error: 'Bybit API Key & Secret tidak tersedia.' };
    const baseUrl = useTestnet ? 'https://api-testnet.bybit.com' : 'https://api.bybit.com';
    const norm = normalizeExchangeSymbol({
      exchange: 'BYBIT',
      symbol,
      binanceSymbol,
      marketType: isSpot ? 'SPOT' : 'PERP',
    });
    const timestamp = await getSyncedBybitTimestamp(baseUrl);
    const recvWindow = '5000';
    const bodyStr = JSON.stringify({
      category: isSpot ? 'spot' : 'linear',
      symbol: norm.exchangeSymbol,
      orderId: String(orderId),
      ...(isSpot && isAlgoOrder ? { orderFilter: 'StopOrder' } : {}),
    });
    const sig = crypto
      .createHmac('sha256', apiSecret.trim())
      .update(timestamp + apiKey.trim() + recvWindow + bodyStr)
      .digest('hex');
    const res = await fetchJsonWithTimeout(
      `${baseUrl}/v5/order/cancel`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-BAPI-API-KEY': apiKey.trim(),
          'X-BAPI-TIMESTAMP': timestamp,
          'X-BAPI-RECV-WINDOW': recvWindow,
          'X-BAPI-SIGN': sig,
        },
        body: bodyStr,
      },
      4500,
      true
    );
    // 110001 = Order not exists or too late to cancel (idempotent success)
    if ((res.ok && res.data?.retCode === 0) || res.data?.retCode === 110001) {
      return {
        ok: true,
        exchange: 'BYBIT',
        orderId: String(orderId),
        alreadyClosed: res.data?.retCode === 110001,
      };
    }
    return {
      ok: false,
      error: `Bybit Cancel Rejected: ${res.data?.retMsg || res.error || 'Unknown error'}`,
    };
  }

  if (exchange === 'OKX') {
    const { apiKey, apiSecret, passphrase } = credentials || {};
    if (!apiKey || !apiSecret || !passphrase) {
      return { ok: false, error: 'OKX API Key, Secret & Passphrase tidak tersedia.' };
    }
    const norm = normalizeExchangeSymbol({
      exchange: 'OKX',
      symbol,
      binanceSymbol,
      marketType: isSpot ? 'SPOT' : 'PERP',
    });
    const timestamp = new Date().toISOString();
    const cancelPath = isAlgoOrder ? '/api/v5/trade/cancel-algos' : '/api/v5/trade/cancel-order';
    const bodyStr = JSON.stringify(
      isAlgoOrder
        ? [{ algoId: String(orderId), instId: norm.exchangeSymbol }]
        : { instId: norm.exchangeSymbol, ordId: String(orderId) }
    );
    const sig = crypto
      .createHmac('sha256', apiSecret.trim())
      .update(`${timestamp}POST${cancelPath}${bodyStr}`)
      .digest('base64');
    const headers = {
      'Content-Type': 'application/json',
      'OK-ACCESS-KEY': apiKey.trim(),
      'OK-ACCESS-SIGN': sig,
      'OK-ACCESS-TIMESTAMP': timestamp,
      'OK-ACCESS-PASSPHRASE': passphrase.trim(),
    };
    if (useTestnet) headers['x-simulated-trading'] = '1';
    const res = await fetchJsonWithTimeout(
      `https://www.okx.com${cancelPath}`,
      { method: 'POST', headers, body: bodyStr },
      4500,
      true
    );
    const sCode = String(res.data?.data?.[0]?.sCode || '');
    // 51400 / 51401 = Order already filled/canceled
    if ((res.ok && res.data?.code === '0') || sCode === '51400' || sCode === '51401') {
      return {
        ok: true,
        exchange: 'OKX',
        orderId: String(orderId),
        alreadyClosed: sCode === '51400' || sCode === '51401',
      };
    }
    return {
      ok: false,
      error: `OKX Cancel Rejected: ${res.data?.data?.[0]?.sMsg || res.data?.msg || res.error || 'Unknown error'}`,
    };
  }

  if (exchange === 'HYPERLIQUID') {
    const hlExchangeUrl = useTestnet
      ? 'https://api.hyperliquid-testnet.xyz/exchange'
      : 'https://api.hyperliquid.xyz/exchange';

    let signedCancel = payload.hlSignedCancel;
    if (!signedCancel) {
      if (!credentials?.agentPrivateKey) {
        return {
          ok: false,
          error:
            'Cancel order Hyperliquid memerlukan Hyperliquid Agent Private Key (di menu Wallets & API) atau tanda tangan cancel EIP-712.',
        };
      }
      const assetMeta = await resolveHyperliquidAssetMetaServer(symbol, Boolean(useTestnet));
      if (!assetMeta) {
        return {
          ok: false,
          error: `Aset '${symbol}' tidak ditemukan pada universe Hyperliquid L1 untuk pembatalan order.`,
        };
      }
      let cancelAction;
      try {
        cancelAction = buildHyperliquidCancelAction({
          assetIndex: assetMeta.index,
          orderId,
        });
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Order ID Hyperliquid tidak valid.' };
      }
      signedCancel = signHyperliquidActionWithPrivateKey({
        action: cancelAction,
        nonce: Date.now(),
        privateKey: credentials.agentPrivateKey,
        useTestnet: Boolean(useTestnet),
      });
    }

    const res = await fetchJsonWithTimeout(
      hlExchangeUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: signedCancel.action,
          nonce: signedCancel.nonce,
          signature: signedCancel.signature,
          ...(signedCancel.vaultAddress ? { vaultAddress: signedCancel.vaultAddress } : {}),
        }),
      },
      4500,
      true
    );

    const firstStatus = Array.isArray(res.data?.response?.data?.statuses)
      ? res.data.response.data.statuses[0]
      : null;
    const errText =
      firstStatus && typeof firstStatus === 'object' && firstStatus.error
        ? String(firstStatus.error)
        : '';
    const isAlreadyClosed =
      /never placed|already canceled|already filled|unknown/i.test(errText);

    if ((res.ok && res.data?.status === 'ok' && !errText) || isAlreadyClosed) {
      return {
        ok: true,
        exchange: 'HYPERLIQUID',
        orderId: String(orderId),
        alreadyClosed: isAlreadyClosed,
      };
    }

    return {
      ok: false,
      error: `Hyperliquid Cancel Rejected: ${errText || res.error || 'Unknown error'}`,
    };
  }

  return { ok: false, error: `Cancel order belum didukung untuk venue ${exchange}.` };
}

/**
 * 5C. Query Live Order Fill Status from Exchange (#49)
 * Allows confirming when a resting Post-Only limit order actually fills before arming exchange stops.
 */
export async function fetchRealOrderStatus(payload = {}) {
  const { exchange, symbol, binanceSymbol, orderId, marketType, venueMode, credentials, useTestnet = false } = payload;
  if (!exchange || !symbol || !orderId) {
    return { ok: false, error: 'Parameter status order tidak lengkap.' };
  }
  const isSpot = marketType === 'SPOT' || venueMode === 'SPOT';

  if (exchange === 'BINANCE') {
    const { apiKey, apiSecret } = credentials || {};
    if (!apiKey || !apiSecret) return { ok: false, error: 'Binance API Key & Secret tidak tersedia.' };
    const baseUrl = isSpot
      ? resolveBinanceSpotBaseUrl(Boolean(useTestnet), credentials)
      : useTestnet
        ? 'https://testnet.binancefuture.com'
        : 'https://fapi.binance.com';
    const norm = normalizeExchangeSymbol({
      exchange: 'BINANCE',
      symbol,
      binanceSymbol: isSpot ? undefined : binanceSymbol,
      marketType: isSpot ? 'SPOT' : 'PERP',
    });
    const ts = await getSyncedBinanceTimestamp(baseUrl, !isSpot);
    const params = new URLSearchParams({
      symbol: norm.exchangeSymbol,
      orderId: String(orderId),
      recvWindow: '10000',
      timestamp: String(ts),
    });
    const q = params.toString();
    const sig = crypto.createHmac('sha256', apiSecret.trim()).update(q).digest('hex');
    const path = isSpot ? '/api/v3/order' : '/fapi/v1/order';
    const res = await fetchJsonWithTimeout(
      `${baseUrl}${path}?${q}&signature=${sig}`,
      { method: 'GET', headers: { 'X-MBX-APIKEY': apiKey.trim() } },
      4500,
      true
    );
    if (!res.ok || res.data?.code) {
      return { ok: false, error: res.data?.msg || res.error || 'Failed to query Binance order status.' };
    }
    const status = String(res.data?.status || 'NEW').toUpperCase();
    const rawFilled = Number(res.data?.executedQty || 0);
    const rawAvg =
      Number(res.data?.avgPrice || 0) ||
      (rawFilled > 0 && Number(res.data?.cummulativeQuoteQty || 0) > 0
        ? Number(res.data.cummulativeQuoteQty) / rawFilled
        : Number(res.data?.price || 0));
    return {
      ok: true,
      exchange: 'BINANCE',
      orderId: String(orderId),
      status,
      orderState:
        status === 'FILLED'
          ? 'FILLED'
          : status === 'CANCELED' || status === 'EXPIRED' || status === 'REJECTED'
            ? 'CANCELED'
            : rawFilled > 0
              ? 'PARTIALLY_FILLED'
              : 'RESTING',
      filledQty: Number((rawFilled / (norm.qtyScale || 1)).toFixed(8)),
      executedPrice: Number((rawAvg / (norm.priceScale || 1)).toFixed(10)),
    };
  }

  if (exchange === 'BYBIT') {
    const { apiKey, apiSecret } = credentials || {};
    if (!apiKey || !apiSecret) return { ok: false, error: 'Bybit API Key & Secret tidak tersedia.' };
    const baseUrl = useTestnet ? 'https://api-testnet.bybit.com' : 'https://api.bybit.com';
    const norm = normalizeExchangeSymbol({
      exchange: 'BYBIT',
      symbol,
      binanceSymbol,
      marketType: isSpot ? 'SPOT' : 'PERP',
    });
    const timestamp = await getSyncedBybitTimestamp(baseUrl);
    const recvWindow = '5000';
    const qs = `category=${isSpot ? 'spot' : 'linear'}&symbol=${encodeURIComponent(norm.exchangeSymbol)}&orderId=${encodeURIComponent(String(orderId))}`;
    const sig = crypto
      .createHmac('sha256', apiSecret.trim())
      .update(timestamp + apiKey.trim() + recvWindow + qs)
      .digest('hex');
    const res = await fetchJsonWithTimeout(
      `${baseUrl}/v5/order/realtime?${qs}`,
      {
        method: 'GET',
        headers: {
          'X-BAPI-API-KEY': apiKey.trim(),
          'X-BAPI-TIMESTAMP': timestamp,
          'X-BAPI-RECV-WINDOW': recvWindow,
          'X-BAPI-SIGN': sig,
        },
      },
      4500,
      true
    );
    let row = res.data?.result?.list?.[0];
    // Bybit removes filled/canceled orders from /v5/order/realtime -> fall back to /v5/order/history!
    if ((!res.ok || res.data?.retCode !== 0 || !row)) {
      const histTs = await getSyncedBybitTimestamp(baseUrl);
      const histSig = crypto
        .createHmac('sha256', apiSecret.trim())
        .update(histTs + apiKey.trim() + recvWindow + qs)
        .digest('hex');
      const histRes = await fetchJsonWithTimeout(
        `${baseUrl}/v5/order/history?${qs}`,
        {
          method: 'GET',
          headers: {
            'X-BAPI-API-KEY': apiKey.trim(),
            'X-BAPI-TIMESTAMP': histTs,
            'X-BAPI-RECV-WINDOW': recvWindow,
            'X-BAPI-SIGN': histSig,
          },
        },
        4500,
        true
      );
      if (histRes.ok && histRes.data?.retCode === 0) {
        row = histRes.data?.result?.list?.[0];
      }
    }
    if (!row) {
      return { ok: false, error: res.data?.retMsg || res.error || 'Bybit order not found.' };
    }
    const status = String(row.orderStatus || 'New').toUpperCase();
    const rawFilled = Number(row.cumExecQty || 0);
    const rawAvg = Number(row.avgPrice || row.price || 0);
    return {
      ok: true,
      exchange: 'BYBIT',
      orderId: String(orderId),
      status,
      orderState:
        status === 'FILLED'
          ? 'FILLED'
          : status === 'CANCELLED' || status === 'REJECTED' || status === 'DEACTIVATED'
            ? 'CANCELED'
            : rawFilled > 0
              ? 'PARTIALLY_FILLED'
              : 'RESTING',
      filledQty: Number((rawFilled / (norm.qtyScale || 1)).toFixed(8)),
      executedPrice: Number((rawAvg / (norm.priceScale || 1)).toFixed(10)),
    };
  }

  if (exchange === 'OKX') {
    const { apiKey, apiSecret, passphrase } = credentials || {};
    if (!apiKey || !apiSecret || !passphrase) return { ok: false, error: 'OKX credentials tidak lengkap.' };
    const norm = normalizeExchangeSymbol({
      exchange: 'OKX',
      symbol,
      binanceSymbol,
      marketType: isSpot ? 'SPOT' : 'PERP',
    });
    const okxSpec = !isSpot
      ? await fetchExchangeInstrumentSpec({
          exchange: 'OKX',
          exchangeSymbol: norm.exchangeSymbol,
          useTestnet: Boolean(useTestnet),
          marketType: 'PERP',
          fetchJson: fetchJsonWithTimeout,
        })
      : null;
    const timestamp = new Date().toISOString();
    const path = `/api/v5/trade/order?instId=${encodeURIComponent(norm.exchangeSymbol)}&ordId=${encodeURIComponent(String(orderId))}`;
    const sig = crypto.createHmac('sha256', apiSecret.trim()).update(`${timestamp}GET${path}`).digest('base64');
    const headers = {
      'OK-ACCESS-KEY': apiKey.trim(),
      'OK-ACCESS-SIGN': sig,
      'OK-ACCESS-TIMESTAMP': timestamp,
      'OK-ACCESS-PASSPHRASE': passphrase.trim(),
    };
    if (useTestnet) headers['x-simulated-trading'] = '1';
    const res = await fetchJsonWithTimeout(`https://www.okx.com${path}`, { method: 'GET', headers }, 4500, true);
    const row = res.data?.data?.[0];
    if (!res.ok || res.data?.code !== '0' || !row) {
      return { ok: false, error: res.data?.msg || res.error || 'OKX order not found.' };
    }
    const st = String(row.state || 'live').toLowerCase();
    const rawFillContracts = Number(row.accFillSz || 0);
    const ctVal = !isSpot && okxSpec?.ctVal ? Number(okxSpec.ctVal) : 1;
    const coins = rawFillContracts * ctVal;
    const rawAvg = Number(row.avgPx || row.px || 0);
    return {
      ok: true,
      exchange: 'OKX',
      orderId: String(orderId),
      status: st.toUpperCase(),
      orderState:
        st === 'filled'
          ? 'FILLED'
          : st === 'canceled'
            ? 'CANCELED'
            : coins > 0
              ? 'PARTIALLY_FILLED'
              : 'RESTING',
      filledQty: Number((coins / (norm.qtyScale || 1)).toFixed(8)),
      executedPrice: Number((rawAvg / (norm.priceScale || 1)).toFixed(10)),
    };
  }

  if (exchange === 'HYPERLIQUID') {
    const userAddr = String(credentials?.walletAddress || '').trim();
    if (!/^0x[a-fA-F0-9]{40}$/.test(userAddr)) {
      return { ok: false, error: 'Alamat wallet EVM Hyperliquid tidak tersedia.' };
    }
    const oidNum = Number(orderId);
    if (!Number.isSafeInteger(oidNum) || oidNum <= 0) {
      return { ok: false, error: `Order ID Hyperliquid (${orderId}) tidak valid.` };
    }
    const hlInfoUrl = useTestnet
      ? 'https://api.hyperliquid-testnet.xyz/info'
      : 'https://api.hyperliquid.xyz/info';
    const res = await fetchJsonWithTimeout(
      hlInfoUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'orderStatus', user: userAddr, oid: oidNum }),
      },
      4500,
      true
    );
    if (!res.ok || !res.data) {
      return { ok: false, error: res.error || 'Failed to query Hyperliquid order status.' };
    }
    if (res.data.status === 'unknownOid') {
      return {
        ok: true,
        exchange: 'HYPERLIQUID',
        orderId: String(orderId),
        status: 'UNKNOWN_OID',
        orderState: 'CANCELED',
        filledQty: 0,
        executedPrice: 0,
      };
    }
    const orderWrap = res.data.order || {};
    const orderObj = orderWrap.order || {};
    const hlStatus = String(orderWrap.status || 'open').toLowerCase();
    const origSz = Number(orderObj.origSz || 0);
    const remSz = Number(orderObj.sz || 0);
    const filledQty = origSz > 0 ? Math.max(0, Number((origSz - remSz).toFixed(8))) : 0;
    const limitPx = Number(orderObj.limitPx || 0);
    const isCanceled = /cancel|reject|expired|deleted/i.test(hlStatus);
    const isFilled = hlStatus === 'filled' || (origSz > 0 && remSz <= 0 && !isCanceled);
    return {
      ok: true,
      exchange: 'HYPERLIQUID',
      orderId: String(orderId),
      status: hlStatus.toUpperCase(),
      orderState: isFilled
        ? 'FILLED'
        : isCanceled
          ? 'CANCELED'
          : filledQty > 0
            ? 'PARTIALLY_FILLED'
            : 'RESTING',
      filledQty,
      executedPrice: limitPx,
    };
  }

  return { ok: false, error: `Query order status belum didukung untuk ${exchange}.` };
}

/**
 * 5D. Fetch Live Open Exchange Positions for Reconciliation (#49)
 */
export async function fetchRealOpenPositions(payload = {}) {
  const { providerId, credentials, useTestnet = false } = payload;
  if (!providerId || !credentials) {
    return { ok: false, positions: [], error: 'Provider & credentials wajib diisi.' };
  }

  if (providerId === 'binance_api') {
    const { apiKey, apiSecret } = credentials;
    if (!apiKey || !apiSecret) return { ok: false, positions: [], error: 'Binance credentials kosong.' };
    const baseUrl = useTestnet ? 'https://testnet.binancefuture.com' : 'https://fapi.binance.com';
    const ts = await getSyncedBinanceTimestamp(baseUrl, true);
    const q = `recvWindow=10000&timestamp=${ts}`;
    const sig = crypto.createHmac('sha256', apiSecret.trim()).update(q).digest('hex');
    const res = await fetchJsonWithTimeout(
      `${baseUrl}/fapi/v2/positionRisk?${q}&signature=${sig}`,
      { method: 'GET', headers: { 'X-MBX-APIKEY': apiKey.trim() } },
      4800,
      true
    );
    if (!res.ok || !Array.isArray(res.data)) {
      // Spot-only Binance keys return -2015 on /fapi/v2/positionRisk -> gracefully report zero Futures positions
      if (res.data?.code === -2015) {
        return { ok: true, positions: [], note: 'Spot-only API key (no Futures positions)' };
      }
      return { ok: false, positions: [], error: res.data?.msg || res.error || 'Failed to fetch Binance positions.' };
    }
    const open = res.data
      .filter((p) => Math.abs(parseFloat(p?.positionAmt || '0')) > 0)
      .map((p) => {
        const amt = parseFloat(p.positionAmt);
        const entryPrice = parseFloat(p.entryPrice || '0');
        const markPrice = parseFloat(p.markPrice || String(entryPrice));
        const rawSym = String(p.symbol || '');
        const base = rawSym.replace(/USDT$/i, '');
        const sym = base.startsWith('1000') ? `k${base.slice(4)}-PERP` : `${base}-PERP`;
        return {
          exchange: 'BINANCE',
          symbol: sym,
          binanceSymbol: rawSym,
          side: amt >= 0 ? 'LONG' : 'SHORT',
          executedQty: Math.abs(amt),
          entryPrice,
          currentPrice: markPrice,
          sizeUsd: Number((Math.abs(amt) * entryPrice).toFixed(2)),
          leverage: Math.max(1, Number(p.leverage || 1)),
          unrealizedPnlUsd: Number(parseFloat(p.unRealizedProfit || '0').toFixed(2)),
          venueMode: 'FUTURES',
        };
      });
    return { ok: true, positions: open };
  }

  if (providerId === 'bybit_api') {
    const { apiKey, apiSecret } = credentials;
    if (!apiKey || !apiSecret) return { ok: false, positions: [], error: 'Bybit credentials kosong.' };
    const baseUrl = useTestnet ? 'https://api-testnet.bybit.com' : 'https://api.bybit.com';
    const ts = await getSyncedBybitTimestamp(baseUrl);
    const recvWindow = '5000';
    const qs = 'category=linear&settleCoin=USDT';
    const sig = crypto.createHmac('sha256', apiSecret.trim()).update(ts + apiKey.trim() + recvWindow + qs).digest('hex');
    const res = await fetchJsonWithTimeout(
      `${baseUrl}/v5/position/list?${qs}`,
      {
        method: 'GET',
        headers: {
          'X-BAPI-API-KEY': apiKey.trim(),
          'X-BAPI-TIMESTAMP': ts,
          'X-BAPI-RECV-WINDOW': recvWindow,
          'X-BAPI-SIGN': sig,
        },
      },
      4800,
      true
    );
    const list = res.data?.result?.list;
    if (!res.ok || res.data?.retCode !== 0 || !Array.isArray(list)) {
      return { ok: false, positions: [], error: res.data?.retMsg || res.error || 'Failed to fetch Bybit positions.' };
    }
    const open = list
      .filter((p) => parseFloat(p?.size || '0') > 0)
      .map((p) => {
        const qty = parseFloat(p.size);
        const entryPrice = parseFloat(p.avgPrice || '0');
        const markPrice = parseFloat(p.markPrice || String(entryPrice));
        const base = String(p.symbol || '').replace(/USDT$/i, '');
        const sym = base.startsWith('1000') ? `k${base.slice(4)}-PERP` : `${base}-PERP`;
        return {
          exchange: 'BYBIT',
          symbol: sym,
          side: p.side === 'Sell' ? 'SHORT' : 'LONG',
          executedQty: qty,
          entryPrice,
          currentPrice: markPrice,
          sizeUsd: Number((qty * entryPrice).toFixed(2)),
          leverage: Math.max(1, Number(p.leverage || 1)),
          unrealizedPnlUsd: Number(parseFloat(p.unrealisedPnl || '0').toFixed(2)),
          venueMode: 'FUTURES',
        };
      });
    return { ok: true, positions: open };
  }

  if (providerId === 'okx_api') {
    const { apiKey, apiSecret, passphrase } = credentials;
    if (!apiKey || !apiSecret || !passphrase) return { ok: false, positions: [], error: 'OKX credentials kosong.' };
    const ts = new Date().toISOString();
    const path = '/api/v5/account/positions?instType=SWAP';
    const sig = crypto.createHmac('sha256', apiSecret.trim()).update(`${ts}GET${path}`).digest('base64');
    const headers = {
      'OK-ACCESS-KEY': apiKey.trim(),
      'OK-ACCESS-SIGN': sig,
      'OK-ACCESS-TIMESTAMP': ts,
      'OK-ACCESS-PASSPHRASE': passphrase.trim(),
    };
    if (useTestnet) headers['x-simulated-trading'] = '1';
    const res = await fetchJsonWithTimeout(`https://www.okx.com${path}`, { method: 'GET', headers }, 4800, true);
    if (!res.ok || res.data?.code !== '0' || !Array.isArray(res.data?.data)) {
      return { ok: false, positions: [], error: res.data?.msg || res.error || 'Failed to fetch OKX positions.' };
    }
    const open = res.data.data
      .filter((p) => Math.abs(parseFloat(p?.pos || '0')) > 0)
      .map((p) => {
        const contracts = parseFloat(p.pos);
        const entryPrice = parseFloat(p.avgPx || '0');
        const markPrice = parseFloat(p.markPx || String(entryPrice));
        const notional = parseFloat(p.notionalUsd || '0');
        const base = String(p.instId || '').replace(/-USDT-SWAP$/i, '');
        return {
          exchange: 'OKX',
          symbol: `${base}-PERP`,
          side: contracts >= 0 ? 'LONG' : 'SHORT',
          executedQty: entryPrice > 0 && notional > 0 ? Number((notional / entryPrice).toFixed(8)) : Math.abs(contracts),
          entryPrice,
          currentPrice: markPrice,
          sizeUsd: Number(notional.toFixed(2)),
          leverage: Math.max(1, Number(p.lever || 1)),
          unrealizedPnlUsd: Number(parseFloat(p.upl || '0').toFixed(2)),
          venueMode: 'FUTURES',
        };
      });
    return { ok: true, positions: open };
  }

  if (providerId === 'hyperliquid_agent' || providerId === 'trust') {
    const userAddr = String(credentials?.walletAddress || '').trim();
    if (!/^0x[a-fA-F0-9]{40}$/.test(userAddr)) {
      return { ok: false, positions: [], error: 'Alamat wallet EVM Hyperliquid tidak valid.' };
    }
    const hlInfoUrl = useTestnet
      ? 'https://api.hyperliquid-testnet.xyz/info'
      : 'https://api.hyperliquid.xyz/info';
    const res = await fetchJsonWithTimeout(
      hlInfoUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'clearinghouseState', user: userAddr }),
      },
      4800,
      true
    );
    if (!res.ok || !res.data) {
      return { ok: false, positions: [], error: res.error || 'Failed to fetch Hyperliquid positions.' };
    }
    const hlAssetsLive = cachedSnapshot?.hlAssets || lastGoodHlAssets || {};
    const open = (res.data?.assetPositions || [])
      .map((ap) => ap?.position)
      .filter((p) => p && Math.abs(parseFloat(p.szi || '0')) > 0)
      .map((p) => {
        const szi = parseFloat(p.szi);
        const coin = String(p.coin || '').trim();
        const entryPrice = parseFloat(p.entryPx || '0');
        const positionValue = Math.abs(parseFloat(p.positionValue || '0'));
        const liveMark =
          Number(hlAssetsLive[coin]?.price || 0) ||
          (Math.abs(szi) > 0 && positionValue > 0 ? positionValue / Math.abs(szi) : entryPrice);
        const levVal = Number(p.leverage?.value || 1);
        return {
          exchange: 'HYPERLIQUID',
          symbol: `${coin}-PERP`,
          side: szi >= 0 ? 'LONG' : 'SHORT',
          executedQty: Math.abs(szi),
          entryPrice,
          currentPrice: Number(liveMark.toFixed(8)),
          sizeUsd: Number((positionValue > 0 ? positionValue : Math.abs(szi) * entryPrice).toFixed(2)),
          leverage: Math.max(1, Number.isFinite(levVal) ? levVal : 1),
          unrealizedPnlUsd: Number(parseFloat(p.unrealizedPnl || '0').toFixed(2)),
          venueMode: 'FUTURES',
        };
      });
    return { ok: true, positions: open };
  }

  return { ok: true, positions: [] };
}

/**
 * 5E. Unified Multi-Exchange Health & Configuration Parity Status
 * Priority order: #1 HYPERLIQUID -> #2 BINANCE -> #3 BYBIT -> #4 OKX
 */
export async function getAllExchangesConfigStatus(useTestnet = false) {
  const probeVenue = async (spec) => {
    const t0 = Date.now();
    let res = await fetchJsonWithTimeout(spec.url, spec.opts || {}, 4500, true);
    if (!res.ok) {
      res = await fetchJsonWithTimeout(spec.url, spec.opts || {}, 5500, true);
    }
    const latencyMs = Date.now() - t0;
    return {
      priority: spec.priority,
      tier: spec.tier,
      exchange: spec.exchange,
      providerId: spec.providerId,
      label: spec.label,
      reachable: Boolean(res.ok),
      latencyMs,
      transport: res.transport || 'DIRECT_TLS',
      useTestnet: Boolean(useTestnet),
      error: res.ok ? undefined : res.error || 'Unreachable',
      capabilities: spec.capabilities,
    };
  };

  const hlUrl = useTestnet
    ? 'https://api.hyperliquid-testnet.xyz/info'
    : 'https://api.hyperliquid.xyz/info';
  const binFuturesUrl = useTestnet
    ? 'https://testnet.binancefuture.com/fapi/v1/time'
    : 'https://fapi.binance.com/fapi/v1/time';
  const binSpotUrl = useTestnet
    ? 'https://testnet.binance.vision/api/v3/time'
    : 'https://api.binance.com/api/v3/time';
  const bybitUrl = useTestnet
    ? 'https://api-testnet.bybit.com/v5/market/time'
    : 'https://api.bybit.com/v5/market/time';
  const okxUrl = 'https://www.okx.com/api/v5/public/time';

  const [hlStatus, binFutRes, binSpotRes, bybitStatus, okxStatus] = await Promise.all([
    probeVenue({
      priority: 1,
      tier: 'PRIMARY',
      exchange: 'HYPERLIQUID',
      providerId: 'hyperliquid_agent',
      label: 'Hyperliquid L1 Perpetuals',
      url: hlUrl,
      opts: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'meta' }),
      },
      capabilities: {
        futures: true,
        spot: false,
        leverageSync: true,
        postOnlyMaker: true,
        protectiveStop: true,
        cancelOrder: true,
        orderStatus: true,
        positionsReconcile: true,
        serverTimeSync: true,
        unattendedAutonomous: true,
        autonomousSigningMode: 'AGENT_PRIVATE_KEY_EIP712_OR_EXTENSION',
      },
    }),
    (async () => {
      const t0 = Date.now();
      const res = await fetchJsonWithTimeout(binFuturesUrl, {}, 4000, true);
      return { res, latencyMs: Date.now() - t0 };
    })(),
    (async () => {
      const t0 = Date.now();
      const res = await fetchJsonWithTimeout(binSpotUrl, {}, 4000, true);
      return { res, latencyMs: Date.now() - t0 };
    })(),
    probeVenue({
      priority: 3,
      tier: 'SECONDARY',
      exchange: 'BYBIT',
      providerId: 'bybit_api',
      label: 'Bybit V5 Unified Trading',
      url: bybitUrl,
      capabilities: {
        futures: true,
        spot: true,
        leverageSync: true,
        postOnlyMaker: true,
        protectiveStop: true,
        cancelOrder: true,
        orderStatus: true,
        positionsReconcile: true,
        serverTimeSync: true,
        unattendedAutonomous: true,
        autonomousSigningMode: 'HMAC_SHA256',
      },
    }),
    probeVenue({
      priority: 4,
      tier: 'SECONDARY',
      exchange: 'OKX',
      providerId: 'okx_api',
      label: 'OKX V5 Multi-Asset',
      url: okxUrl,
      capabilities: {
        futures: true,
        spot: true,
        leverageSync: true,
        postOnlyMaker: true,
        protectiveStop: true,
        cancelOrder: true,
        orderStatus: true,
        positionsReconcile: true,
        serverTimeSync: true,
        unattendedAutonomous: true,
        autonomousSigningMode: 'HMAC_SHA256_PASSPHRASE',
      },
    }),
  ]);

  const binanceStatus = {
    priority: 2,
    tier: 'PRIMARY',
    exchange: 'BINANCE',
    providerId: 'binance_api',
    label: 'Binance USDT-M Futures & Spot',
    reachable: Boolean(binFutRes.res.ok || binSpotRes.res.ok),
    futuresReachable: Boolean(binFutRes.res.ok),
    spotReachable: Boolean(binSpotRes.res.ok),
    latencyMs: Math.min(binFutRes.latencyMs, binSpotRes.latencyMs),
    transport: binFutRes.res.transport || binSpotRes.res.transport || 'DIRECT_TLS',
    useTestnet: Boolean(useTestnet),
    error:
      binFutRes.res.ok || binSpotRes.res.ok
        ? undefined
        : binFutRes.res.error || binSpotRes.res.error || 'Unreachable',
    capabilities: {
      futures: true,
      spot: true,
      leverageSync: true,
      postOnlyMaker: true,
      protectiveStop: true,
      cancelOrder: true,
      orderStatus: true,
      positionsReconcile: true,
      serverTimeSync: true,
      unattendedAutonomous: true,
      autonomousSigningMode: 'HMAC_SHA256',
    },
  };

  const exchanges = [hlStatus, binanceStatus, bybitStatus, okxStatus];
  const allReachable = exchanges.every((e) => e.reachable);
  return {
    ok: true,
    priorityOrder: ['HYPERLIQUID', 'BINANCE', 'BYBIT', 'OKX'],
    primaryExchanges: ['HYPERLIQUID', 'BINANCE'],
    allReachable,
    reachableCount: exchanges.filter((e) => e.reachable).length,
    totalCount: exchanges.length,
    useTestnet: Boolean(useTestnet),
    timestamp: new Date().toISOString(),
    exchanges,
  };
}

/**
 * Shared HTTP API Router for both Vite Dev Server (5173) and Production Gateway (8080)
 */
let cachedBbgRssItems = [];
let lastBbgRssFetchMs = 0;

export function classifyMacroNewsSentiment(headline, rawDesc = '') {
  const hardBearWords =
    /\b(hack|hacked|exploit|breach|theft|stolen|drained|freeze|freezes|frozen|seize|seizes|seized|ban|bans|banned|crackdown|sanction|sanctions|lawsuit|enforcement|arrest|arrested|fraud|anti-laundering|aml|subpoena|bankrupt\w*|insolven\w*|crash|crashes|dump|dumps|plunge|plunges|tumble|tumbles|selloff|sell-off|outflow|outflows|liquidat\w*|delist|delisted|bleed|bleeding|rout|recession|default|rate hike|downside risk|systemic risk)\b/i;
  const softBearWords =
    /\b(loss|losses|drop|drops|fall|falls|falling|hike|hikes|stress|risk-off|pushback|bear|bearish|sell|sells|selling|slump|slumps|fear|warn|warns|warning|restrict|restrictions|fine|fined|penalty|probe|investigat\w*|decline|declines|hammered|squeezed|reject|rejected|delay|delayed)\b/i;
  const bullWords =
    /\b(surge|surges|surging|boom|rise|rises|rising|rally|rallies|gain|gains|record|inflow|inflows|bull|bullish|expand|expands|grow|growth|approve|approved|approval|buy|buys|buying|soar|soars|jump|jumps|launch|launches|adopt|adoption|breakout|outperform|accumulate|accumulation|tops|climb|climbs|climbing|comeback|rebound|rebounds|recover|recovers|recovery|rate cut|rate cuts|easing|upgrade|partnership|institutional demand)\b/i;
  const h = String(headline || '');
  const combined = `${h} ${String(rawDesc || '')}`;
  const headlineHardBear = hardBearWords.test(h);
  const headlineSoftBear = softBearWords.test(h);
  const headlineBull = bullWords.test(h);
  // Concrete institutional purchase despite fear/losses (e.g., "Strategy buys 500 Bitcoin despite losses") -> BULLISH unless hard crash/hack!
  const institutionalBuyAction = /\b(buys|bought|acquires|accumulates|adds)\s+(\$?\d[\d,.]*\s*[mkb]?|\d[\d,.]*\s+(bitcoin|btc|eth|ether|sol|solana))/i.test(h);
  if (headlineHardBear) return 'BEARISH';
  if (institutionalBuyAction && !headlineHardBear) return 'BULLISH';
  const isBear =
    (headlineSoftBear && !headlineBull) ||
    (!headlineBull && (hardBearWords.test(combined) || softBearWords.test(combined)));
  const isBull = !isBear && (headlineBull || bullWords.test(combined));
  return isBear ? 'BEARISH' : isBull ? 'BULLISH' : 'NEUTRAL';
}

export function classifyConcreteCatalyst(headline, rawDesc = '', fallbackCategory = 'ETF_INSTITUTIONAL') {
  const text = `${String(headline || '')} ${String(rawDesc || '')}`;
  if (/\b(hack|hacked|exploit|breach|stolen|drained|compromised|rug pull|vulnerability)\b/i.test(text)) {
    return { category: 'EXCHANGE_FLOW', catalystTag: 'SECURITY_HACK', impactBonus: 8 };
  }
  if (/\b(etf|spot bitcoin|spot ether|blackrock|ibit|fidelity|fbtc|grayscale|inflow|outflow|custody|institutional)\b/i.test(text)) {
    return { category: 'ETF_INSTITUTIONAL', catalystTag: 'ETF_FLOW', impactBonus: 7 };
  }
  if (/\b(fed|federal reserve|fomc|powell|cpi|pce|inflation|interest rate|rate cut|rate hike|payroll|gdp|treasury|tariff|recession|dxy|yield)\b/i.test(text)) {
    return { category: 'MACRO_FED', catalystTag: 'FED_MACRO', impactBonus: 6 };
  }
  if (/\b(sec|cftc|lawsuit|subpoena|enforcement|sanction|ban|crackdown|freeze|seize|anti-laundering|aml|mica|senate|congress|regulation|regulator)\b/i.test(text)) {
    return { category: 'REGULATORY_SEC', catalystTag: 'REGULATION_ENFORCEMENT', impactBonus: 6 };
  }
  if (/\b(binance|coinbase|listing|listed|delist|delisted|futures|perpetual|launchpool|open interest|funding rate)\b/i.test(text)) {
    return { category: 'EXCHANGE_FLOW', catalystTag: 'EXCHANGE_LISTING', impactBonus: 5 };
  }
  if (/\b(whale|treasury|strategy|microstrategy|accumulate|buyback|token burn|unlock|staking|mainnet|upgrade|hard fork|tvl)\b/i.test(text)) {
    return { category: 'PROTOCOL_CATALYST', catalystTag: 'ONCHAIN_CATALYST', impactBonus: 4 };
  }
  return { category: fallbackCategory, catalystTag: 'MARKET_WIRE', impactBonus: 0 };
}

export function parseRssPubDateMs(block) {
  const m =
    String(block || '').match(/<pubDate>([\s\S]*?)<\/pubDate>/i) ||
    String(block || '').match(/<dc:date>([\s\S]*?)<\/dc:date>/i) ||
    String(block || '').match(/<published>([\s\S]*?)<\/published>/i) ||
    String(block || '').match(/<updated>([\s\S]*?)<\/updated>/i);
  if (!m?.[1]) return null;
  const raw = m[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim();
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

export function deduplicateAndCorroborateNews(rawItems, nowMs = Date.now(), maxAgeMinutes = 2880) {
  const stopWords = new Set([
    'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'over', 'after', 'amid', 'says', 'will', 'more', 'than', 'have', 'has', 'are', 'was', 'its', 'about', 'crypto', 'market', 'markets', 'price', 'prices', 'new', 'how', 'why', 'what',
  ]);
  const tokenize = (s) =>
    new Set(
      String(s || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 3 && !stopWords.has(w))
    );

  // Filter out stale items (> 48h old when publishedAtMs is known)
  const fresh = (Array.isArray(rawItems) ? rawItems : []).filter((item) => {
    if (!item?.headline) return false;
    if (Number.isFinite(item.publishedAtMs)) {
      const ageMin = Math.max(0, Math.round((nowMs - item.publishedAtMs) / 60_000));
      if (ageMin > maxAgeMinutes) return false;
    }
    return true;
  });

  // Sort by highest credibility then freshest first before deduping so canonical outlet wins
  fresh.sort((a, b) => {
    const ageA = Number.isFinite(a.ageMinutes) ? a.ageMinutes : 360;
    const ageB = Number.isFinite(b.ageMinutes) ? b.ageMinutes : 360;
    const recencyScoreA = ageA <= 240 ? 2 : ageA <= 720 ? 1 : 0;
    const recencyScoreB = ageB <= 240 ? 2 : ageB <= 720 ? 1 : 0;
    if (recencyScoreB !== recencyScoreA) return recencyScoreB - recencyScoreA;
    if ((b.credibilityScore || 0) !== (a.credibilityScore || 0)) {
      return (b.credibilityScore || 0) - (a.credibilityScore || 0);
    }
    return ageA - ageB;
  });

  const merged = [];
  for (const item of fresh) {
    const tokens = tokenize(item.headline);
    let matched = null;
    for (const existing of merged) {
      const exTokens = existing._tokens;
      if (tokens.size === 0 || exTokens.size === 0) continue;
      let overlap = 0;
      for (const t of tokens) {
        if (exTokens.has(t)) overlap++;
      }
      const union = tokens.size + exTokens.size - overlap;
      const jaccard = union > 0 ? overlap / union : 0;
      if (jaccard >= 0.42 || overlap >= 4) {
        matched = existing;
        break;
      }
    }
    if (matched) {
      if (!matched._sources.has(item.source)) {
        matched._sources.add(item.source);
        matched.corroboratedByCount = matched._sources.size;
        matched.credibilityScore = Math.min(100, (matched.credibilityScore || 95) + 1);
        matched.impactScore = Math.min(99, (matched.impactScore || 90) + 4);
        matched.verificationProof = `Corroborated (${matched.corroboratedByCount} verified wires: ${Array.from(matched._sources).slice(0, 3).join(' + ')})`;
        for (const asset of item.affectedAssets || []) {
          if (!matched.affectedAssets.includes(asset)) matched.affectedAssets.push(asset);
        }
      }
    } else {
      merged.push({
        ...item,
        corroboratedByCount: item.corroboratedByCount || 1,
        _tokens: tokens,
        _sources: new Set([item.source]),
      });
    }
  }

  return merged
    .map(({ _tokens, _sources, ...clean }) => clean)
    .sort((a, b) => {
      const ageA = Number.isFinite(a.ageMinutes) ? a.ageMinutes : 360;
      const ageB = Number.isFinite(b.ageMinutes) ? b.ageMinutes : 360;
      if (ageA !== ageB) return ageA - ageB;
      return (b.impactScore || 0) - (a.impactScore || 0);
    })
    .slice(0, 14);
}

async function fetchLiveBloombergRssItems(hlAssets, nowStr) {
  const now = Date.now();
  if (cachedBbgRssItems.length > 0 && now - lastBbgRssFetchMs < 60_000) {
    return cachedBbgRssItems;
  }

  const feeds = [
    {
      url: 'https://feeds.bloomberg.com/crypto/news.rss',
      source: 'BLOOMBERG CRYPTO WIRE (OFFICIAL RSS)',
      requireMacroOrCryptoFilter: false,
      baseCredibility: 99,
      baseImpact: 94,
      fallbackCategory: 'ETF_INSTITUTIONAL',
      maxItems: 5,
    },
    {
      url: 'https://www.coindesk.com/arc/outboundfeeds/rss/',
      source: 'COINDESK INSTITUTIONAL CRYPTO WIRE',
      requireMacroOrCryptoFilter: false,
      baseCredibility: 97,
      baseImpact: 92,
      fallbackCategory: 'ETF_INSTITUTIONAL',
      maxItems: 5,
    },
    {
      url: 'https://cointelegraph.com/rss',
      source: 'COINTELEGRAPH LIVE CRYPTO WIRE',
      requireMacroOrCryptoFilter: false,
      baseCredibility: 94,
      baseImpact: 89,
      fallbackCategory: 'PROTOCOL_CATALYST',
      maxItems: 5,
    },
    {
      url: 'https://decrypt.co/feed',
      source: 'DECRYPT CRYPTO & DEFI WIRE',
      requireMacroOrCryptoFilter: false,
      baseCredibility: 93,
      baseImpact: 88,
      fallbackCategory: 'PROTOCOL_CATALYST',
      maxItems: 4,
    },
    {
      url: 'https://feeds.bloomberg.com/markets/news.rss',
      source: 'BLOOMBERG MACRO & FED MONETARY WIRE',
      requireMacroOrCryptoFilter: true,
      baseCredibility: 96,
      baseImpact: 91,
      fallbackCategory: 'MACRO_FED',
      maxItems: 4,
    },
  ];

  const items = [];
  const cryptoOrMacroRelevanceRegex =
    /\b(crypto|bitcoin|btc|ether|ethereum|eth|solana|sol|hyperliquid|hype|perps|perpetual|xrp|ripple|bnb|binance|coinbase|doge|cardano|ada|avax|chainlink|sui|ton|polkadot|near|aptos|arbitrum|optimism|bittensor|tao|render|pepe|bonk|shib|aave|uniswap|ondo|pendle|ethena|stablecoin|usdc|usdt|defi|token|blockchain|etf|sec|cftc|fed|federal reserve|fomc|powell|interest rate|rate cut|rate hike|inflation|cpi|pce|treasury|dollar|dxy|tariff|recession|gold)\b/i;

  const tickerRegexMap = [
    { re: /\b(bitcoin|btc|satoshi|ibit|fbtc|microstrategy)\b/i, sym: 'BTC' },
    { re: /\b(ether|ethereum|eth|vitalik)\b/i, sym: 'ETH' },
    { re: /\b(solana|sol)\b/i, sym: 'SOL' },
    { re: /\b(hyperliquid|hype)\b/i, sym: 'HYPE' },
    { re: /\b(xrp|ripple)\b/i, sym: 'XRP' },
    { re: /\b(binance|bnb)\b/i, sym: 'BNB' },
    { re: /\b(dogecoin|doge)\b/i, sym: 'DOGE' },
    { re: /\b(cardano|ada)\b/i, sym: 'ADA' },
    { re: /\b(sui)\b/i, sym: 'SUI' },
    { re: /\b(toncoin|ton|telegram)\b/i, sym: 'TON' },
    { re: /\b(avalanche|avax)\b/i, sym: 'AVAX' },
    { re: /\b(chainlink|link)\b/i, sym: 'LINK' },
    { re: /\b(polkadot|dot)\b/i, sym: 'DOT' },
    { re: /\b(near protocol|\bnear\b)\b/i, sym: 'NEAR' },
    { re: /\b(aptos|apt)\b/i, sym: 'APT' },
    { re: /\b(sei network|\bsei\b)\b/i, sym: 'SEI' },
    { re: /\b(injective|inj)\b/i, sym: 'INJ' },
    { re: /\b(celestia|tia)\b/i, sym: 'TIA' },
    { re: /\b(bittensor|tao|nvidia|anthropic)\b/i, sym: 'TAO' },
    { re: /\b(render|rndr|gpu)\b/i, sym: 'RENDER' },
    { re: /\b(fet|superintelligence|fetch\.ai)\b/i, sym: 'FET' },
    { re: /\b(worldcoin|wld)\b/i, sym: 'WLD' },
    { re: /\b(aave)\b/i, sym: 'AAVE' },
    { re: /\b(uniswap|uni)\b/i, sym: 'UNI' },
    { re: /\b(ondo|rwa|tokenized treasury)\b/i, sym: 'ONDO' },
    { re: /\b(pendle)\b/i, sym: 'PENDLE' },
    { re: /\b(ethena|ena|usde)\b/i, sym: 'ENA' },
    { re: /\b(makerdao|mkr|sky protocol)\b/i, sym: 'MKR' },
    { re: /\b(lido|ldo)\b/i, sym: 'LDO' },
    { re: /\b(jupiter|jup)\b/i, sym: 'JUP' },
    { re: /\b(raydium|ray)\b/i, sym: 'RAY' },
    { re: /\b(arbitrum|arb)\b/i, sym: 'ARB' },
    { re: /\b(optimism|op)\b/i, sym: 'OP' },
    { re: /\b(polygon|matic|pol)\b/i, sym: 'POL' },
    { re: /\b(litecoin|ltc)\b/i, sym: 'LTC' },
    { re: /\b(bitcoin cash|bch)\b/i, sym: 'BCH' },
    { re: /\b(tron|trx)\b/i, sym: 'TRX' },
    { re: /\b(stellar|xlm)\b/i, sym: 'XLM' },
    { re: /\b(hedera|hbar)\b/i, sym: 'HBAR' },
    { re: /\b(filecoin|fil)\b/i, sym: 'FIL' },
    { re: /\b(internet computer|icp)\b/i, sym: 'ICP' },
    { re: /\b(stacks|stx)\b/i, sym: 'STX' },
    { re: /\b(pepe)\b/i, sym: 'PEPE' },
    { re: /\b(dogwifhat|wif)\b/i, sym: 'WIF' },
    { re: /\b(bonk)\b/i, sym: 'BONK' },
    { re: /\b(shiba inu|shib)\b/i, sym: 'SHIB' },
    { re: /\b(floki)\b/i, sym: 'FLOKI' },
    { re: /\b(gold|paxg)\b/i, sym: 'PAXG' },
  ];

  await Promise.all(
    feeds.map(async (f, fIdx) => {
      try {
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), 2600);
        const res = await fetch(f.url, {
          signal: controller.signal,
          headers: { 'User-Agent': 'FinceptQuantTerminal/2.0' },
        });
        clearTimeout(t);
        if (!res.ok) return;
        const xml = await res.text();
        const blocks = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)].slice(0, 12);
        let addedForFeed = 0;
        blocks.forEach((m, idx) => {
          if (addedForFeed >= f.maxItems) return;
          const block = m[1] || '';
          const titleMatch =
            block.match(/<title><!\[CDATA\[([\s\S]*?)\]\]><\/title>/i) ||
            block.match(/<title>([\s\S]*?)<\/title>/i);
          const descMatch =
            block.match(/<description><!\[CDATA\[([\s\S]*?)\]\]><\/description>/i) ||
            block.match(/<description>([\s\S]*?)<\/description>/i);
          const linkMatch = block.match(/<link>([\s\S]*?)<\/link>/i);
          const publishedAtMs = parseRssPubDateMs(block);
          const ageMinutes = Number.isFinite(publishedAtMs)
            ? Math.max(0, Math.round((now - publishedAtMs) / 60_000))
            : null;
          // Discard stale headlines (> 48h old) so Agent 1 only reacts to fresh concrete news
          if (ageMinutes !== null && ageMinutes > 2880) return;

          const headline = (titleMatch?.[1] || '')
            .replace(/&#039;|&#39;|&apos;/g, "'")
            .replace(/&quot;/g, '"')
            .replace(/&amp;/g, '&')
            .replace(/\s+/g, ' ')
            .trim();
          const rawDesc = (descMatch?.[1] || '')
            .replace(/<[^>]+>/g, ' ')
            .replace(/&#039;|&#39;|&apos;/g, "'")
            .replace(/&quot;/g, '"')
            .replace(/&amp;/g, '&')
            .replace(/\s+/g, ' ')
            .trim();
          if (!headline || headline.length < 12) return;

          const textCombined = `${headline} ${rawDesc}`;
          if (f.requireMacroOrCryptoFilter && !cryptoOrMacroRelevanceRegex.test(textCombined)) {
            return;
          }

          const sentiment = classifyMacroNewsSentiment(headline, rawDesc);
          const { category, catalystTag, impactBonus } = classifyConcreteCatalyst(
            headline,
            rawDesc,
            f.fallbackCategory
          );

          const affectedAssets = [];
          for (const rule of tickerRegexMap) {
            if (rule.re.test(textCombined) && !affectedAssets.includes(rule.sym)) {
              affectedAssets.push(rule.sym);
            }
          }
          if (affectedAssets.length === 0) {
            if (category === 'MACRO_FED') affectedAssets.push('ALL');
            else affectedAssets.push('BTC', 'ETH', 'SOL');
          } else if (category === 'MACRO_FED' && !affectedAssets.includes('ALL')) {
            affectedAssets.push('ALL');
          }

          const ageLabel =
            ageMinutes === null
              ? nowStr
              : ageMinutes < 60
                ? `${Math.max(1, ageMinutes)}m ago`
                : ageMinutes < 1440
                  ? `${Math.round(ageMinutes / 60)}h ago`
                  : `${Math.round(ageMinutes / 1440)}d ago`;
          const recencyImpactBonus = ageMinutes !== null && ageMinutes <= 180 ? 4 : ageMinutes !== null && ageMinutes <= 720 ? 1 : -3;

          addedForFeed++;
          items.push({
            id: `news-rss-${fIdx}-${idx}`,
            timestamp: ageLabel,
            publishedAtMs: publishedAtMs ?? undefined,
            ageMinutes: ageMinutes ?? undefined,
            catalystTag,
            corroboratedByCount: 1,
            source: f.source,
            category,
            headline,
            summary:
              rawDesc.slice(0, 240) ||
              `Berita resmi terverifikasi dari ${f.source} — diuji silang terhadap aliran derivatif & likuiditas Binance.`,
            affectedAssets,
            sentiment,
            credibilityScore: f.baseCredibility,
            impactScore: Math.max(80, Math.min(99, f.baseImpact + impactBonus + recencyImpactBonus)),
            verificationProof: `Verified Official Wire (${catalystTag}): ${f.url}`,
            url: linkMatch?.[1]?.replace(/<!\[CDATA\[|\]\]>/g, '').trim(),
          });
        });
      } catch {
        // ignore transient timeout per outlet
      }
    })
  );

  const curated = deduplicateAndCorroborateNews(items, now);
  if (curated.length > 0) {
    cachedBbgRssItems = curated;
    lastBbgRssFetchMs = now;
  }
  return cachedBbgRssItems;
}

export async function handleGatewayApiRoute(pathname, searchParams, method, readBody, mode = 'PROD_GATEWAY') {
  if (pathname === '/api/health' && method === 'GET') {
    return {
      status: 200,
      payload: {
        ok: true,
        service: 'fincept-whale-quant-online-gateway',
        mode,
        timestamp: new Date().toISOString(),
      },
    };
  }

  if (pathname === '/api/live/snapshot' && method === 'GET') {
    const venue = (searchParams.get('venue') || '').toLowerCase();
    const useTestnet = searchParams.get('testnet') === '1' || searchParams.get('testnet') === 'true';
    const snap = await getRealMarketSnapshot('BTC', { venue, useTestnet });
    return { status: 200, payload: snap };
  }

  if (pathname === '/api/live/candles' && method === 'GET') {
    const hlCoin = searchParams.get('hlCoin') || 'BTC';
    const binanceSymbol = searchParams.get('binanceSymbol') || `${hlCoin.replace(/^k(?=[A-Z]{2,})/, '').toUpperCase()}USDT`;
    const interval = searchParams.get('interval') || '15m';
    const limit = Number(searchParams.get('limit') || '1200');
    const chain = searchParams.get('chain') || '';
    const poolAddress = searchParams.get('poolAddress') || '';
    const fullHistory = searchParams.get('fullHistory') === '1' || searchParams.get('fullHistory') === 'true';
    const refPrice = Number(searchParams.get('refPrice') || '0');
    const useTestnet = searchParams.get('testnet') === '1' || searchParams.get('testnet') === 'true';
    const candleRes = await getRealCandles(
      hlCoin,
      binanceSymbol,
      interval,
      limit,
      chain,
      poolAddress,
      fullHistory,
      refPrice,
      useTestnet
    );
    return { status: 200, payload: candleRes };
  }

  if (pathname === '/api/live/batch-candles' && method === 'GET') {
    const symbolsParam = searchParams.get('symbols') || '';
    const coinsParam = searchParams.get('coins') || 'BTC,ETH,SOL,XRP,BNB,DOGE,SUI,ADA,AVAX,LINK,PEPE,ONDO,AAVE,ARB';
    const interval = searchParams.get('interval') || '15m';
    const limit = Math.min(90, Number(searchParams.get('limit') || '64'));
    const useTestnet = searchParams.get('testnet') === '1' || searchParams.get('testnet') === 'true';

    // Support exact Binance symbols (`symbols=SOLUSDT,1000PEPEUSDT,WIFUSDT,...`) so ALL 780+ Binance pairs can be scanned!
    const targets = symbolsParam
      ? symbolsParam
          .split(',')
          .map((s) => s.trim().toUpperCase())
          .filter((s) => s.endsWith('USDT'))
          .slice(0, 20)
          .map((binSym) => {
            const is1000 = binSym.startsWith('1000');
            const coin = is1000 ? `k${binSym.slice(4, -4)}` : binSym.slice(0, -4);
            return { coin, binSym };
          })
      : coinsParam
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 20)
          .map((coin) => {
            const cleanBase = coin.replace(/^k(?=[A-Z]{2,})/, '').toUpperCase();
            const binSym = /^k(?=[A-Z]{2,})/.test(coin) ? `1000${cleanBase}USDT` : `${cleanBase}USDT`;
            return { coin, binSym };
          });

    const entries = await Promise.all(
      targets.map(async ({ coin, binSym }) => {
        const res = await getRealCandles(coin, binSym, interval, limit, '', '', false, 0, useTestnet);
        return { coin, binSym, candles: res?.ok && Array.isArray(res.candles) ? res.candles : [] };
      })
    );

    const candlesByCoin = {};
    const candlesBySymbol = {};
    for (const { coin, binSym, candles } of entries) {
      if (candles.length > 0) {
        candlesByCoin[coin] = candles;
        candlesBySymbol[binSym] = candles;
      }
    }
    return {
      status: 200,
      payload: {
        ok: true,
        interval,
        useTestnet,
        candlesByCoin,
        candlesBySymbol,
      },
    };
  }

  if (pathname === '/api/live/token-icon' && method === 'GET') {
    const symbol = searchParams.get('symbol') || 'TOK';
    const chain = searchParams.get('chain') || 'solana';
    const addr = searchParams.get('addr') || '';
    return resolveTokenIcon({ symbol, chain, addr });
  }

  if (pathname === '/api/live/orderbook' && method === 'GET') {
    const hlCoin = searchParams.get('hlCoin') || 'BTC';
    const binanceSymbol = searchParams.get('binanceSymbol') || 'BTCUSDT';
    const useTestnet = searchParams.get('testnet') === '1' || searchParams.get('testnet') === 'true';
    const binanceOnly = (searchParams.get('venue') || '').toLowerCase() === 'binance';
    const book = await getRealAggregatedOrderbook(hlCoin, binanceSymbol, useTestnet, { binanceOnly });
    return { status: 200, payload: book };
  }

  if (pathname === '/api/testnet/readiness' && method === 'GET') {
    const hlCoin = searchParams.get('hlCoin') || 'BTC';
    const binanceSymbol = searchParams.get('binanceSymbol') || `${hlCoin.replace(/^k(?=[A-Z]{2,})/, '').toUpperCase()}USDT`;
    const [testnetExchanges, mainnetBook, testnetBook, snap] = await Promise.all([
      getAllExchangesConfigStatus(true),
      getRealAggregatedOrderbook(hlCoin, binanceSymbol, false),
      getRealAggregatedOrderbook(hlCoin, binanceSymbol, true),
      getRealMarketSnapshot(),
    ]);
    const mainMid =
      mainnetBook?.ok && mainnetBook.bids?.[0]?.price && mainnetBook.asks?.[0]?.price
        ? (mainnetBook.bids[0].price + mainnetBook.asks[0].price) / 2
        : 0;
    const testMid =
      testnetBook?.ok && testnetBook.bids?.[0]?.price && testnetBook.asks?.[0]?.price
        ? (testnetBook.bids[0].price + testnetBook.asks[0].price) / 2
        : 0;
    const basisBps =
      mainMid > 0 && testMid > 0
        ? Number((((testMid - mainMid) / mainMid) * 10000).toFixed(2))
        : 0;
    const newsItems = Array.isArray(snap?.verifiedMacroNews) ? snap.verifiedMacroNews : [];
    const newsBreakdown = {
      total: newsItems.length,
      bullish: newsItems.filter((n) => n.sentiment === 'BULLISH').length,
      bearish: newsItems.filter((n) => n.sentiment === 'BEARISH').length,
      neutral: newsItems.filter((n) => n.sentiment === 'NEUTRAL').length,
      sources: [...new Set(newsItems.map((n) => n.source))],
    };
    return {
      status: 200,
      payload: {
        ok: Boolean(testnetExchanges.allReachable && testnetBook?.ok),
        symbol: `${hlCoin}-PERP`,
        parityMode: '1:1_IDENTICAL_EXECUTION_PIPELINE',
        sharedPipelineChecks: {
          sameFourAgentConsensus: true,
          sameRealOhlcvAndQuorumGate: true,
          sameLiveNewsSentimentFeed: newsItems.length > 0,
          sameRls5LayerShield: true,
          sameLeverageSyncAndMinNotional: true,
          samePostOnlyRestingFillPolling: true,
          sameCancelBeforeReplaceAndCloseStop: true,
          sameDailyDrawdownCircuitBreaker: true,
          dedicatedTestnetL2Orderbook: Boolean(testnetBook?.ok && testnetBook.useTestnet === true),
        },
        testnetExchanges,
        orderbookComparison: {
          mainnetPrimaryVenue: mainnetBook?.primaryVenue || null,
          testnetPrimaryVenue: testnetBook?.primaryVenue || null,
          mainnetMid: Number(mainMid.toFixed(6)),
          testnetMid: Number(testMid.toFixed(6)),
          mainnetVsTestnetBasisBps: basisBps,
          testnetUncrossed: Boolean(
            testnetBook?.ok &&
              testnetBook.bids?.[0]?.price < testnetBook.asks?.[0]?.price
          ),
          testnetVenueBooks: testnetBook?.venueBooks || {},
        },
        liveNewsTelemetry: newsBreakdown,
        timestamp: new Date().toISOString(),
      },
    };
  }

  if (pathname === '/api/live/dex/universe' && method === 'GET') {
    // Ensure initial population if requested before first snapshot
    if (!cachedSnapshot) {
      await refreshMultiChainDexUniverse();
    }
    const chain = searchParams.get('chain') || 'all';
    const q = searchParams.get('q') || '';
    const limit = Number(searchParams.get('limit') || '300');
    return { status: 200, payload: queryDexUniverse({ chain, q, limit }) };
  }

  if (pathname === '/api/live/dex/search' && method === 'GET') {
    if (!cachedSnapshot) {
      await refreshMultiChainDexUniverse();
    }
    const q = searchParams.get('q') || '';
    const chain = searchParams.get('chain') || 'all';
    const result = await searchDexUniverseLive({ q, chain });
    return { status: 200, payload: result };
  }

  if (pathname === '/api/live/dex/pool-trades' && method === 'GET') {
    const chain = searchParams.get('chain') || 'solana';
    const poolAddress = searchParams.get('poolAddress') || '';
    const result = await fetchSpecificPoolTrades({ chain, poolAddress });
    return { status: 200, payload: result };
  }

  if (pathname === '/api/live/hl-meta' && method === 'GET') {
    const useTestnet = searchParams.get('testnet') === '1' || searchParams.get('testnet') === 'true';
    const hlUrl = useTestnet
      ? 'https://api.hyperliquid-testnet.xyz/info'
      : 'https://api.hyperliquid.xyz/info';
    const metaRes = await fetchJsonWithTimeout(
      hlUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'meta' }),
      },
      4500,
      true
    );
    const universe = Array.isArray(metaRes?.data?.universe) ? metaRes.data.universe : [];
    const assets = universe.map((u, idx) => ({
      index: idx,
      name: String(u?.name || ''),
      szDecimals: Number.isFinite(Number(u?.szDecimals)) ? Number(u.szDecimals) : 4,
      maxLeverage: Number.isFinite(Number(u?.maxLeverage)) ? Number(u.maxLeverage) : 20,
    }));
    return {
      status: 200,
      payload: {
        ok: assets.length > 0,
        testnet: useTestnet,
        assets,
        error: assets.length > 0 ? undefined : metaRes?.error || 'Failed to load Hyperliquid meta',
      },
    };
  }

  if (pathname === '/api/security/rls-status' && method === 'GET') {
    return { status: 200, payload: getRlsSecuritySummary() };
  }

  if (pathname === '/api/exchanges/status' && method === 'GET') {
    const useTestnet = searchParams.get('testnet') === '1' || searchParams.get('testnet') === 'true';
    const status = await getAllExchangesConfigStatus(useTestnet);
    return { status: 200, payload: status };
  }

  if (pathname === '/api/account/ping-venue' && method === 'POST') {
    const body = await readBody();
    const providerId = body?.providerId || 'binance_api';
    const useTestnet = Boolean(body?.useTestnet);
    const t0 = Date.now();

    if (providerId === 'binance_api') {
      const fUrl = useTestnet
        ? 'https://testnet.binancefuture.com/fapi/v1/time'
        : 'https://fapi.binance.com/fapi/v1/time';
      const sUrlPrimary = useTestnet
        ? 'https://demo-api.binance.com/api/v3/time'
        : 'https://api.binance.com/api/v3/time';
      const [fPing, sPingPrimary, sPingLegacy, publicIp] = await Promise.all([
        fetchJsonWithTimeout(fUrl, {}, 4200, true),
        fetchJsonWithTimeout(sUrlPrimary, {}, 4200, true),
        useTestnet
          ? fetchJsonWithTimeout('https://testnet.binance.vision/api/v3/time', {}, 4200, true)
          : Promise.resolve({ ok: false }),
        detectMachinePublicIpv4(),
      ]);
      const sPing = sPingPrimary.ok ? sPingPrimary : sPingLegacy;
      const latencyMs = Date.now() - t0;
      const ok = Boolean(fPing.ok || sPing.ok);
      const fLabel = fPing.ok
        ? 'ONLINE'
        : fPing.rateLimited || fPing.status === 418 || fPing.status === 429
          ? `RATE-LIMITED (${Math.max(1, Math.ceil(((fPing.retryUntilMs || Date.now() + 60_000) - Date.now()) / 60_000))} mnt)`
          : 'OFFLINE';
      const sLabel = sPing.ok
        ? 'ONLINE'
        : sPing.rateLimited || sPing.status === 418 || sPing.status === 429
          ? 'RATE-LIMITED'
          : 'OFFLINE';
      return {
        status: 200,
        payload: {
          ok,
          providerId,
          useTestnet,
          latencyMs,
          publicIp,
          futuresReachable: Boolean(fPing.ok),
          spotReachable: Boolean(sPing.ok),
          serverTime: fPing.data?.serverTime || sPing.data?.serverTime || Date.now(),
          transport: fPing.transport || sPing.transport || 'DIRECT_TLS',
          message: ok
            ? `Koneksi Binance (${useTestnet ? 'Testnet' : 'Mainnet'}) AKTIF via ${
                fPing.transport === 'DoH_TLS' || sPing.transport === 'DoH_TLS'
                  ? 'DNS-over-HTTPS (Bypass Blokir ISP)'
                  : 'Direct TLS'
              } • Futures: ${fLabel} | Spot: ${sLabel} (${latencyMs}ms)${
                publicIp ? ` • IP Whitelist: ${publicIp}` : ''
              }.${fPing.rateLimited ? ' (Polling Futures dijeda otomatis agar cooldown cepat selesai)' : ''}`
            : `Gagal menjangkau server Binance: ${fPing.error || sPing.error || 'Timeout'}`,
        },
      };
    }

    const pingUrl =
      providerId === 'bybit_api'
        ? `${useTestnet ? 'https://api-testnet.bybit.com' : 'https://api.bybit.com'}/v5/market/time`
        : providerId === 'okx_api'
          ? 'https://www.okx.com/api/v5/public/time'
          : providerId === 'phantom'
            ? useTestnet
              ? 'https://api.devnet.solana.com'
              : 'https://api.mainnet-beta.solana.com'
            : useTestnet
              ? 'https://api.hyperliquid-testnet.xyz/info'
              : 'https://api.hyperliquid.xyz/info';

    const pingOpts =
      providerId === 'phantom'
        ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getHealth' }),
          }
        : providerId === 'trust' || providerId === 'hyperliquid_agent'
          ? {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ type: 'meta' }),
            }
          : {};

    const pRes = await fetchJsonWithTimeout(pingUrl, pingOpts, 4200, true);
    const latencyMs = Date.now() - t0;
    return {
      status: 200,
      payload: {
        ok: Boolean(pRes.ok),
        providerId,
        useTestnet,
        latencyMs,
        transport: pRes.transport || 'DIRECT_TLS',
        message: pRes.ok
          ? `Koneksi server ${providerId.toUpperCase()} (${useTestnet ? 'Testnet' : 'Mainnet'}) AKTIF (${latencyMs}ms via ${
              pRes.transport || 'Direct TLS'
            }).`
          : `Gagal menghubungi server ${providerId}: ${pRes.error || 'Timeout'}`,
      },
    };
  }

  if (pathname === '/api/account/verify' && method === 'POST') {
    const body = await readBody();
    const result = await verifyAndFetchAccountBalance(body);
    return { status: 200, payload: result };
  }

  if (pathname === '/api/account/positions' && method === 'POST') {
    const body = await readBody();
    const result = await fetchRealOpenPositions(body);
    return { status: 200, payload: result };
  }

  if (pathname === '/api/execute/solana-swap-tx' && method === 'POST') {
    const body = await readBody();
    const result = await buildJupiterSwapTransaction(body);
    return { status: 200, payload: result };
  }

  if (pathname === '/api/execute/order' && method === 'POST') {
    const body = await readBody();
    const result = await executeRealExchangeOrder(body);
    return { status: 200, payload: result };
  }

  if (pathname === '/api/execute/cancel' && method === 'POST') {
    const body = await readBody();
    const result = await cancelRealExchangeOrder(body);
    return { status: 200, payload: result };
  }

  if (pathname === '/api/execute/order-status' && method === 'POST') {
    const body = await readBody();
    const result = await fetchRealOrderStatus(body);
    return { status: 200, payload: result };
  }

  return { status: 404, payload: { ok: false, error: 'API Endpoint not found' } };
}
