import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeClosedTradeSettlement,
  computeDailyRealizedPnlUsd,
  resolveRecordExecutionEnv,
} from '../backend/positionMath.mjs';
import {
  computeBalanceTieredPositionPolicy,
  computeSafeAutonomousRealOrderSizeUsd,
  estimateVenueMinNotionalUsd,
  getWalletMarketCapabilities,
  resolveExecutableRealVenue,
} from '../backend/realExecutionRouter.mjs';
import {
  buildJupiterSwapTransaction,
  classifyConcreteCatalyst,
  classifyMacroNewsSentiment,
  deduplicateAndCorroborateNews,
  executeRealExchangeOrder,
  fetchRealOpenPositions,
  getBinanceSynchronizedSnapshot,
  getRealAggregatedOrderbook,
  parseRssPubDateMs,
  resetBinanceRateLimitForTest,
  verifyAndFetchAccountBalance,
} from '../backend/exchangeGateway.mjs';
import { enforceRlsOrderExecutionGuard, resetRlsRateLimitersForTest } from '../backend/rlsSecurityGuard.mjs';
import { deriveEvmAddressFromPrivateKey } from '../backend/hyperliquidSigner.mjs';

const VALID_SOL_WALLET = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const VALID_SOL_TX_SIG =
  '5j7s6NiJS3JAkvgkoc18WVAsiSaci2pxB2A6ueCJP4tprA2TFg9wSyTLeYouxPBJEMzJinENTkpA52YStRW5Dia7';
const VALID_EVM_WALLET = '0x1111111111111111111111111111111111111111';
const TEST_AGENT_PK = '0x0000000000000000000000000000000000000000000000000000000000000001';

test('3-Way Isolation: resolveRecordExecutionEnv & computeDailyRealizedPnlUsd strictly separate Paper, Testnet, and Mainnet', () => {
  assert.equal(resolveRecordExecutionEnv({ executionEnv: 'PAPER_SANDBOX', isRealMoney: false }), 'PAPER_SANDBOX');
  assert.equal(resolveRecordExecutionEnv({ executionEnv: 'EXCHANGE_TESTNET', isRealMoney: true }), 'EXCHANGE_TESTNET');
  assert.equal(resolveRecordExecutionEnv({ executionEnv: 'REAL_MAINNET', isRealMoney: true }), 'REAL_MAINNET');
  // Legacy fallback
  assert.equal(resolveRecordExecutionEnv({ isRealMoney: false }), 'PAPER_SANDBOX');
  assert.equal(resolveRecordExecutionEnv({ isRealMoney: true }), 'REAL_MAINNET');

  const day = '2026-11-26';
  const trades = [
    { id: 'cl-paper-1', isRealMoney: false, executionEnv: 'PAPER_SANDBOX', closedDateKey: day, realizedPnlUsd: -500 },
    { id: 'cl-test-1', isRealMoney: true, executionEnv: 'EXCHANGE_TESTNET', closedDateKey: day, realizedPnlUsd: -240 },
    { id: 'cl-real-1', isRealMoney: true, executionEnv: 'REAL_MAINNET', closedDateKey: day, realizedPnlUsd: 120 },
  ];

  // Testnet loss (-240) MUST NOT contaminate Real Mainnet (+120) or Paper (-500)!
  assert.equal(computeDailyRealizedPnlUsd({ closedTrades: trades, executionEnv: 'PAPER_SANDBOX', tradingDayKey: day }), -500);
  assert.equal(computeDailyRealizedPnlUsd({ closedTrades: trades, executionEnv: 'EXCHANGE_TESTNET', tradingDayKey: day }), -240);
  assert.equal(computeDailyRealizedPnlUsd({ closedTrades: trades, executionEnv: 'REAL_MAINNET', tradingDayKey: day }), 120);
});

test('Truthful Settlement: computeClosedTradeSettlement preserves real Solana Tx signature and never fabricates hashes', () => {
  const solSettle = computeClosedTradeSettlement({
    side: 'LONG',
    entryPrice: 1.1,
    exitPrice: 1.21,
    sizeUsd: 110,
    leverage: 1,
    executedQty: 100,
    isRealMoney: true,
    solanaTxSignature: VALID_SOL_TX_SIG,
  });
  assert.equal(solSettle.realizedPnlUsd, 11);
  assert.equal(solSettle.realizedPnlPct, 10);
  assert.equal(solSettle.settlementTxHash, VALID_SOL_TX_SIG);
  assert.equal(solSettle.allowLocalBalanceMutation, false);

  const paperSettle = computeClosedTradeSettlement({
    side: 'LONG',
    entryPrice: 100,
    exitPrice: 105,
    sizeUsd: 100,
    leverage: 1,
    isRealMoney: false,
  });
  assert.equal(paperSettle.settlementTxHash, undefined);
  assert.equal(paperSettle.allowLocalBalanceMutation, true);
});

test('Phantom Routing Parity: routes Solana Spot LONG to Phantom on Mainnet, blocks Spot SHORT, Testnet, and unattended autonomous popup', () => {
  const phantomWallet = {
    id: 'phantom',
    name: 'Phantom Wallet (Solana)',
    connected: true,
    verifiedReal: true,
    autoSignEnabled: true,
    balanceUsd: 520,
    spotBalanceUsd: 350,
    credentials: { walletAddress: VALID_SOL_WALLET, useTestnet: false },
    chainBalances: [{ chainId: 'solana', chainName: 'Solana Mainnet-Beta', stableBalanceUsd: 350, totalChainUsd: 520 }],
  };
  const jupMarket = {
    symbol: 'JUP-SOL',
    baseAsset: 'JUP',
    marketType: 'SPOT',
    primaryExchange: 'JUPITER',
    supportedExchanges: ['JUPITER', 'DEXSCREENER'],
    price: 1.15,
  };

  const caps = getWalletMarketCapabilities(phantomWallet);
  assert.equal(caps.supportsSpot, true);
  assert.equal(caps.supportsFutures, false);
  assert.equal(caps.availableSpotUsd, 350);

  const mainLong = resolveExecutableRealVenue({
    market: jupMarket,
    side: 'LONG',
    wallets: [phantomWallet],
    useTestnet: false,
    isAutonomous: false,
  });
  assert.equal(mainLong.ok, true);
  assert.equal(mainLong.exchange, 'JUPITER');
  assert.equal(mainLong.marketType, 'SPOT');
  assert.equal(mainLong.wallet.id, 'phantom');

  const mainShort = resolveExecutableRealVenue({
    market: jupMarket,
    side: 'SHORT',
    wallets: [phantomWallet],
    useTestnet: false,
    isAutonomous: false,
  });
  assert.equal(mainShort.ok, false);
  assert.match(mainShort.error, /Spot tidak mendukung/i);

  const testnetAttempt = resolveExecutableRealVenue({
    market: jupMarket,
    side: 'LONG',
    wallets: [phantomWallet],
    useTestnet: true,
    isAutonomous: false,
  });
  assert.equal(testnetAttempt.ok, false);
  assert.match(testnetAttempt.error, /Solana Mainnet-Beta/i);

  const autoAttempt = resolveExecutableRealVenue({
    market: jupMarket,
    side: 'LONG',
    wallets: [phantomWallet],
    useTestnet: false,
    isAutonomous: true,
  });
  assert.equal(autoAttempt.ok, false);
  assert.match(autoAttempt.error, /persetujuan transaksi on-chain/i);
});

test('Phantom Jupiter V1 Builder + Solana RPC On-Chain Confirmation verifies real signature and rejects failed/unconfirmed txs', async () => {
  resetRlsRateLimitersForTest();
  const origFetch = globalThis.fetch;

  try {
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('lite-api.jup.ag/swap/v1/quote')) {
        return new Response(
          JSON.stringify({
            inputMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
            outputMint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
            inAmount: '50000000',
            outAmount: '43478260',
            priceImpactPct: '0.0008',
            routePlan: [{ swapInfo: { label: 'Raydium CLMM' }, percent: 100 }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (u.includes('lite-api.jup.ag/swap/v1/swap')) {
        return new Response(
          JSON.stringify({
            swapTransaction: Buffer.from('mock-versioned-tx-bytes').toString('base64'),
            lastValidBlockHeight: 350000000,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (u.includes('api.mainnet-beta.solana.com')) {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.method === 'getSignatureStatuses') {
          const sig = body.params?.[0]?.[0];
          if (sig === VALID_SOL_TX_SIG) {
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: { value: [{ slot: 474162200, confirmationStatus: 'confirmed', err: null }] },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { value: [{ slot: 474162201, confirmationStatus: 'confirmed', err: 'InstructionError' }] },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    const built = await buildJupiterSwapTransaction({
      symbol: 'JUP-SOL',
      side: 'LONG',
      orderPurpose: 'ENTRY_MAKER',
      sizeUsd: 50,
      userPublicKey: VALID_SOL_WALLET,
      useTestnet: false,
    });
    assert.equal(built.ok, true);
    assert.ok(built.swapTransaction.length > 10);
    assert.ok(built.expectedOutQty > 43);

    const testnetBlocked = await buildJupiterSwapTransaction({
      symbol: 'JUP-SOL',
      side: 'LONG',
      orderPurpose: 'ENTRY_MAKER',
      sizeUsd: 50,
      userPublicKey: VALID_SOL_WALLET,
      useTestnet: true,
    });
    assert.equal(testnetBlocked.ok, false);

    // Real confirmed Solana signature succeeds with Solscan explorer link
    const confirmed = await executeRealExchangeOrder({
      exchange: 'JUPITER',
      symbol: 'JUP-SOL',
      side: 'LONG',
      orderPurpose: 'ENTRY_MAKER',
      sizeUsd: 50,
      price: 1.15,
      marketType: 'SPOT',
      credentials: { walletAddress: VALID_SOL_WALLET },
      useTestnet: false,
      solanaTxSignature: VALID_SOL_TX_SIG,
      solanaSigner: VALID_SOL_WALLET,
      expectedOutQty: built.expectedOutQty,
      effectivePrice: built.effectivePrice,
    });
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.orderId, VALID_SOL_TX_SIG);
    assert.equal(confirmed.explorerTxUrl, `https://solscan.io/tx/${VALID_SOL_TX_SIG}`);
    assert.equal(confirmed.venueMode, 'SPOT');

    // Failed on-chain tx must be rejected
    const failedSig = '4j7s6NiJS3JAkvgkoc18WVAsiSaci2pxB2A6ueCJP4tprA2TFg9wSyTLeYouxPBJEMzJinENTkpA52YStRW5Dia8';
    const failed = await executeRealExchangeOrder({
      exchange: 'JUPITER',
      symbol: 'JUP-SOL',
      side: 'LONG',
      orderPurpose: 'ENTRY_MAKER',
      sizeUsd: 50,
      price: 1.15,
      marketType: 'SPOT',
      credentials: { walletAddress: VALID_SOL_WALLET },
      useTestnet: false,
      solanaTxSignature: failedSig,
      solanaSigner: VALID_SOL_WALLET,
    });
    assert.equal(failed.ok, false);
    assert.match(failed.error, /gagal on-chain/i);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Trust Wallet & Hyperliquid Testnet Isolation: NEVER mixes Mainnet EVM balances into Testnet and verifies Agent Key extraAgents authorization', async () => {
  const origFetch = globalThis.fetch;
  const calledUrls = [];
  const derivedAgent = deriveEvmAddressFromPrivateKey(TEST_AGENT_PK);

  try {
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      calledUrls.push(u);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (u.includes('api.hyperliquid-testnet.xyz/info')) {
        if (body.type === 'clearinghouseState') {
          return new Response(
            JSON.stringify({ marginSummary: { accountValue: '250.50' }, withdrawable: '250.50', assetPositions: [] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (body.type === 'spotClearinghouseState') {
          return new Response(JSON.stringify({ balances: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (body.type === 'extraAgents') {
          return new Response(
            JSON.stringify([{ address: derivedAgent, name: 'fincept-bot', validUntil: Date.now() + 86_400_000 }]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
      }
      if (u.includes('sepolia-rollup.arbitrum.io')) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x0' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Mainnet RPC must NOT be queried in Testnet mode! Got: ${u}`);
    };

    const res = await verifyAndFetchAccountBalance({
      providerId: 'hyperliquid_agent',
      walletAddress: VALID_EVM_WALLET,
      agentPrivateKey: TEST_AGENT_PK,
      useTestnet: true,
    });
    assert.equal(res.ok, true);
    assert.equal(res.balanceUsd, 250.5);
    assert.equal(res.agentAddress, derivedAgent);
    assert.equal(res.agentAuthorized, true);
    assert.equal(res.agentAuthWarning, undefined);
    assert.ok(calledUrls.every((u) => !u.includes('arb1.arbitrum.io') && !u.includes('bsc-dataseed') && !u.includes('mainnet.base.org')));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Phantom Balance Verification sums SOL + SPL USDC + SPL USDT cleanly', async () => {
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      if (body.method === 'getBalance') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: 2_000_000_000 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (body.method === 'getTokenAccountsByOwner') {
        const mint = body.params?.[1]?.mint;
        const amount = mint === 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' ? 120.5 : 80.25;
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              value: [{ account: { data: { parsed: { info: { tokenAmount: { uiAmount: amount } } } } } }],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const res = await verifyAndFetchAccountBalance({
      providerId: 'phantom',
      walletAddress: VALID_SOL_WALLET,
      useTestnet: false,
    });
    assert.equal(res.ok, true);
    assert.equal(res.solBalance, 2);
    assert.equal(res.usdcBalanceUsd, 120.5);
    assert.equal(res.usdtBalanceUsd, 80.25);
    assert.equal(res.spotEnabled, true);
    assert.equal(res.futuresEnabled, false);
    assert.equal(res.spotBalanceUsd, 120.5);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Balance-Tiered Position Policy (<$10 => 1 Pos, $50 => 2 Pos, $100+ => 3 Pos) & $8 Binance Futures Micro-Capital Routing', () => {
  // Exact balance tier verification
  const micro8 = computeBalanceTieredPositionPolicy(8);
  assert.equal(micro8.maxPositions, 1);
  assert.equal(micro8.tier, 'MICRO_UNDER_10');
  assert.equal(micro8.maxLeverage, 5);
  assert.equal(micro8.nextTierUsd, 50);

  const starter35 = computeBalanceTieredPositionPolicy(35);
  assert.equal(starter35.maxPositions, 1);
  assert.equal(starter35.tier, 'STARTER_10_TO_49');

  const growth50 = computeBalanceTieredPositionPolicy(50);
  assert.equal(growth50.maxPositions, 2);
  assert.equal(growth50.tier, 'GROWTH_50_TO_99');
  assert.equal(growth50.nextTierUsd, 100);

  const growth99 = computeBalanceTieredPositionPolicy(99.99);
  assert.equal(growth99.maxPositions, 2);

  const scale100 = computeBalanceTieredPositionPolicy(100);
  assert.equal(scale100.maxPositions, 3);
  assert.equal(scale100.tier, 'SCALE_100_PLUS');
  assert.equal(scale100.nextTierUsd, null);

  // $8 Binance Futures wallet MUST route to FUTURES (never misrouted to Spot even if Spot holds $20!)
  const binanceMicroWallet = {
    id: 'binance_api',
    name: 'Binance Futures & Spot',
    connected: true,
    verifiedReal: true,
    autoSignEnabled: true,
    balanceUsd: 28,
    futuresEnabled: true,
    spotEnabled: true,
    futuresBalanceUsd: 8,
    spotBalanceUsd: 20,
    credentials: { apiKey: 'microKey12345', apiSecret: 'microSec12345', useTestnet: false },
  };
  const solMarket = {
    symbol: 'SOL-PERP',
    baseAsset: 'SOL',
    marketType: 'PERP',
    primaryExchange: 'BINANCE',
    supportedExchanges: ['BINANCE', 'HYPERLIQUID'],
    price: 71,
  };
  const routed = resolveExecutableRealVenue({
    market: solMarket,
    side: 'SHORT',
    wallets: [binanceMicroWallet],
    useTestnet: false,
    isAutonomous: true,
  });
  assert.equal(routed.ok, true);
  assert.equal(routed.exchange, 'BINANCE');
  assert.equal(routed.venueMode, 'FUTURES');
  assert.equal(routed.availableUsd, 8);

  // Safe tiered sizing for $8 @ 5x = $8 * 0.70 * 5 = $28 notional (keeps 30% = $2.40 liquidation buffer)
  const microSize = computeSafeAutonomousRealOrderSizeUsd({
    requestedSizeUsd: 500,
    availableUsd: 8,
    verifiedReal: true,
    marketType: 'PERP',
    leverage: 5,
    applyBalanceTierCap: true,
  });
  assert.equal(microSize.ok, true);
  assert.equal(microSize.sizeUsd, 28);

  // MinNotional filter: $28 notional cleanly trades SOL/DOGE/XRP ($5.50) and skips BTC ($100)
  assert.ok(microSize.sizeUsd >= estimateVenueMinNotionalUsd('BINANCE', 'SOL-PERP'));
  assert.ok(microSize.sizeUsd < estimateVenueMinNotionalUsd('BINANCE', 'BTC-PERP'));
});

test('Macro News Sentiment Classifier accurately flags regulatory freezes/breaches/bleeding as BEARISH and risk-asset rallies as BULLISH', () => {
  assert.equal(
    classifyMacroNewsSentiment('Spain gives anti-laundering unit power to freeze crypto accounts without a judge'),
    'BEARISH'
  );
  assert.equal(
    classifyMacroNewsSentiment("Standard Chartered's Zodia Custody suffers data breach, exposing client information"),
    'BEARISH'
  );
  assert.equal(
    classifyMacroNewsSentiment('Bitcoin ETFs are bleeding cash and the Fed is unlikely to help'),
    'BEARISH'
  );
  assert.equal(
    classifyMacroNewsSentiment('Bitcoin Miners Hammered Again as Price Rout Squeezes Margins'),
    'BEARISH'
  );
  assert.equal(
    classifyMacroNewsSentiment('Bitcoin Tops $60,000 as Risk Assets Rise in Holiday Trading'),
    'BULLISH'
  );
  assert.equal(
    classifyMacroNewsSentiment('Global Stocks Climb as AI Trade Mounts a Comeback: Markets Wrap'),
    'BULLISH'
  );
  assert.equal(
    classifyMacroNewsSentiment("Spain's De Cos Set to Succeed Lagarde as ECB President"),
    'NEUTRAL'
  );
});

test('End-to-End Binance-Only Sync: binanceOnly L2 orderbook and Binance snapshot query ONLY Binance & BSC without cross-exchange drift', async () => {
  const origFetch = globalThis.fetch;
  const calledUrls = [];

  try {
    globalThis.fetch = async (url) => {
      const u = String(url);
      calledUrls.push(u);
      if (u.includes('fapi.binance.com/fapi/v1/depth')) {
        const bids = Array.from({ length: 25 }, (_, i) => [String(60500 - i * 1.5), String(1.2 + i * 0.1)]);
        const asks = Array.from({ length: 25 }, (_, i) => [String(60501 + i * 1.5), String(1.1 + i * 0.1)]);
        return new Response(JSON.stringify({ bids, asks }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.includes('fapi.binance.com/fapi/v1/ticker/24hr')) {
        return new Response(
          JSON.stringify([
            {
              symbol: 'SOLUSDT',
              lastPrice: '148.50',
              priceChangePercent: '4.25',
              highPrice: '151.00',
              lowPrice: '141.20',
              quoteVolume: '1850000000',
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (u.includes('fapi.binance.com/fapi/v1/premiumIndex')) {
        return new Response(
          JSON.stringify([
            {
              symbol: 'SOLUSDT',
              markPrice: '148.52',
              indexPrice: '148.51',
              lastFundingRate: '0.00010000',
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (u.includes('api.binance.com/api/v3/ticker/24hr')) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.includes('fapi.binance.com/fapi/v1/aggTrades') || u.includes('fapi.binance.com/fapi/v1/trades')) {
        return new Response(
          JSON.stringify([
            { id: 9912345, price: '148.52', qty: '450', time: Date.now(), isBuyerMaker: false },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (u.includes('fapi.binance.com/fapi/v1/openInterest')) {
        return new Response(JSON.stringify({ openInterest: '2500000' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.includes('bsc')) {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { number: '0x2b10000', timestamp: '0x692a0000', transactions: [] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      // RSS feeds
      return new Response('<rss><channel></channel></rss>', {
        status: 200,
        headers: { 'Content-Type': 'application/xml' },
      });
    };

    const book = await getRealAggregatedOrderbook('SOL', 'SOLUSDT', false, { binanceOnly: true });
    assert.equal(book.ok, true);
    assert.equal(book.primaryVenue, 'BINANCE');
    assert.equal(book.binanceSynced, true);
    assert.equal(book.bids.length, 20);
    assert.equal(book.asks.length, 20);
    assert.ok(book.bids[0].price < book.asks[0].price);
    assert.ok(book.bids.every((b) => b.exchange === 'BINANCE'));

    const snap = await getBinanceSynchronizedSnapshot(false);
    assert.equal(snap.binanceSynced, true);
    assert.equal(snap.dataSource, 'BINANCE_MAINNET_END_TO_END');
    assert.equal(snap.hlAssets.SOL.price, 148.52);
    assert.equal(snap.hlAssets.SOL.fundingRate, 0.01);
    assert.ok(snap.realOnChainTrades.some((t) => t.exchange === 'BINANCE' && t.direction === 'BULLISH'));
    // Strictly never hit Hyperliquid, Bybit, OKX, or DexScreener during Binance-only sync!
    assert.ok(
      calledUrls.every(
        (u) => !u.includes('hyperliquid') && !u.includes('bybit') && !u.includes('okx') && !u.includes('dexscreener')
      )
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Autonomous Binance Execution: recovers cleanly from -5022 Post-Only GTX rejection on fast breakout and executes arbitrary altcoins (1000BONKUSDT)', async () => {
  resetRlsRateLimitersForTest();
  const origFetch = globalThis.fetch;
  let orderAttempts = 0;

  try {
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/fapi/v1/time')) {
        return new Response(JSON.stringify({ serverTime: Date.now() }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.includes('/fapi/v1/exchangeInfo')) {
        return new Response(
          JSON.stringify({
            symbols: [
              {
                symbol: '1000BONKUSDT',
                filters: [
                  { filterType: 'LOT_SIZE', stepSize: '1', minQty: '1' },
                  { filterType: 'PRICE_FILTER', tickSize: '0.00001' },
                  { filterType: 'MIN_NOTIONAL', notional: '5' },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (u.includes('/fapi/v1/leverage')) {
        return new Response(JSON.stringify({ leverage: 5, symbol: '1000BONKUSDT' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.includes('/fapi/v1/ticker/price') || u.includes('/fapi/v1/premiumIndex')) {
        return new Response(JSON.stringify({ symbol: '1000BONKUSDT', price: '0.02500', markPrice: '0.02500' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.includes('/fapi/v1/order') && init?.method === 'POST') {
        orderAttempts++;
        if (u.includes('timeInForce=GTX')) {
          return new Response(
            JSON.stringify({ code: -5022, msg: 'Due to the order could not be executed as maker, the Post Only order will be rejected.' }),
            { status: 400, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            orderId: 778899001,
            symbol: '1000BONKUSDT',
            status: 'FILLED',
            executedQty: '1120',
            avgPrice: '0.02500',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    // 1. Without allowMarketFallbackOnGtxReject, -5022 stays rejected cleanly
    const strictReject = await executeRealExchangeOrder({
      exchange: 'BINANCE',
      symbol: 'BONK-PERP',
      binanceSymbol: '1000BONKUSDT',
      side: 'LONG',
      orderPurpose: 'ENTRY_MAKER',
      sizeUsd: 28,
      price: 0.025,
      leverage: 5,
      makerOnly: true,
      allowMarketFallbackOnGtxReject: false,
      marketType: 'PERP',
      venueMode: 'FUTURES',
      credentials: { apiKey: 'testKey12345', apiSecret: 'testSecret12345' },
      useTestnet: false,
    });
    assert.equal(strictReject.ok, false);
    assert.match(strictReject.error, /Post Only/i);

    // 2. With allowMarketFallbackOnGtxReject: true (autonomous agent), recovers via MARKET and fills cleanly
    resetRlsRateLimitersForTest();
    orderAttempts = 0;
    const autoFill = await executeRealExchangeOrder({
      exchange: 'BINANCE',
      symbol: 'BONK-PERP',
      binanceSymbol: '1000BONKUSDT',
      side: 'LONG',
      orderPurpose: 'ENTRY_MAKER',
      sizeUsd: 28,
      price: 0.025,
      leverage: 5,
      makerOnly: true,
      allowMarketFallbackOnGtxReject: true,
      marketType: 'PERP',
      venueMode: 'FUTURES',
      credentials: { apiKey: 'testKey12345', apiSecret: 'testSecret12345' },
      useTestnet: false,
    });
    assert.equal(autoFill.ok, true);
    assert.equal(orderAttempts, 2);
    assert.equal(autoFill.orderState, 'FILLED');
    assert.equal(autoFill.orderId, '778899001');
    assert.equal(autoFill.executedQty, 1120);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Binance 418/429 Rate-Limit Guard immediately halts further requests to banned host and prevents extending ban', async () => {
  resetBinanceRateLimitForTest();
  const origFetch = globalThis.fetch;
  let fapiCalls = 0;

  try {
    const bannedUntil = Date.now() + 600_000;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('fapi.binance.com')) {
        fapiCalls++;
        return new Response(
          JSON.stringify({
            code: -1003,
            msg: `Way too many requests; IP(140.213.190.156) banned until ${bannedUntil}. Please use the websocket for live updates to avoid bans.`,
          }),
          { status: 418, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (u.includes('api.binance.com')) {
        return new Response(JSON.stringify({ bids: [['100', '1']], asks: [['101', '1']] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    // First call triggers 418 from fapi.binance.com -> records ban timestamp & falls back cleanly to Spot
    const book1 = await getRealAggregatedOrderbook('UNI', 'UNIUSDT', false, { binanceOnly: true });
    assert.equal(book1.ok, true);
    assert.equal(fapiCalls, 1);

    // Second call for a different symbol MUST NOT hit fapi.binance.com while 418 ban is active!
    const book2 = await getRealAggregatedOrderbook('LINK', 'LINKUSDT', false, { binanceOnly: true });
    assert.equal(book2.ok, true);
    assert.equal(fapiCalls, 1);
  } finally {
    globalThis.fetch = origFetch;
    resetBinanceRateLimitForTest();
  }
});

test('Verified Live News Pipeline: parses pubDate recency, rejects stale (>48h), tags concrete catalysts, and boosts cross-outlet corroboration', () => {
  const nowMs = Date.UTC(2026, 11, 7, 14, 0, 0);
  const freshMs = nowMs - 30 * 60_000; // 30 minutes ago
  const staleMs = nowMs - 72 * 3600_000; // 72 hours ago (>48h)

  assert.equal(
    parseRssPubDateMs(`<pubDate>${new Date(freshMs).toUTCString()}</pubDate>`),
    freshMs
  );
  assert.equal(parseRssPubDateMs('<title>No Date</title>'), null);

  assert.equal(
    classifyConcreteCatalyst('BlackRock Spot Bitcoin ETF Records $620M Institutional Inflow').catalystTag,
    'ETF_FLOW'
  );
  assert.equal(
    classifyConcreteCatalyst('Major DeFi Protocol Suffers $45M Bridge Exploit and Hack').catalystTag,
    'SECURITY_HACK'
  );
  assert.equal(
    classifyConcreteCatalyst('Federal Reserve FOMC Signals Faster Interest Rate Cut Amid Cooling CPI').catalystTag,
    'FED_MACRO'
  );
  assert.equal(
    classifyConcreteCatalyst('SEC Launches Enforcement Lawsuit Against Unregistered Token Issuer').catalystTag,
    'REGULATION_ENFORCEMENT'
  );
  assert.equal(
    classifyMacroNewsSentiment("Strategy Buys $24M in Bitcoin, Says the 'Fear Is Louder Than the Threat'"),
    'BULLISH'
  );
  assert.equal(
    classifyMacroNewsSentiment('Strategy buys 500 Bitcoin despite $24B in unrealized losses'),
    'BULLISH'
  );

  const curated = deduplicateAndCorroborateNews(
    [
      {
        id: 'n1',
        source: 'BLOOMBERG CRYPTO WIRE (OFFICIAL RSS)',
        headline: 'BlackRock Bitcoin ETF Surges With Record $620M Net Institutional Inflow',
        publishedAtMs: freshMs,
        ageMinutes: 30,
        affectedAssets: ['BTC'],
        sentiment: 'BULLISH',
        credibilityScore: 99,
        impactScore: 94,
      },
      {
        id: 'n2',
        source: 'COINDESK INSTITUTIONAL CRYPTO WIRE',
        headline: 'BlackRock Bitcoin ETF Surges on Record $620M Institutional Inflow Wave',
        publishedAtMs: freshMs - 5 * 60_000,
        ageMinutes: 35,
        affectedAssets: ['BTC', 'ETH'],
        sentiment: 'BULLISH',
        credibilityScore: 97,
        impactScore: 92,
      },
      {
        id: 'n-stale',
        source: 'COINTELEGRAPH LIVE CRYPTO WIRE',
        headline: 'Three Day Old Stale Bitcoin Rumor From Last Week',
        publishedAtMs: staleMs,
        ageMinutes: 4320,
        affectedAssets: ['BTC'],
        sentiment: 'BEARISH',
        credibilityScore: 94,
        impactScore: 90,
      },
    ],
    nowMs
  );

  assert.equal(curated.length, 1, 'Stale >48h item rejected and duplicate corroborated headline merged into 1');
  assert.equal(curated[0].corroboratedByCount, 2);
  assert.equal(curated[0].credibilityScore, 100);
  assert.equal(curated[0].impactScore, 98);
  assert.ok(curated[0].affectedAssets.includes('ETH'));
  assert.match(curated[0].verificationProof, /Corroborated \(2 verified wires/);
});

test('Mainnet Real-Money Hardening: allows micro-capital exits (<$10), recovers -2022 already-closed positions, and preserves binanceSymbol on reconciliation', async () => {
  resetRlsRateLimitersForTest();

  // 1. Micro-capital ENTRY_MAKER (<$10) stays blocked by RLS_CAPITAL_CAP_GUARD,
  //    but SCRATCH_EXIT and BREAKEVEN_STOP on a $6.50 position MUST NEVER be blocked!
  const blockedEntry = enforceRlsOrderExecutionGuard(
    {
      exchange: 'BINANCE',
      symbol: 'SOL-PERP',
      side: 'LONG',
      orderPurpose: 'ENTRY_MAKER',
      sizeUsd: 6.5,
      price: 65,
      credentials: { apiKey: 'testKey12345', apiSecret: 'testSecret12345' },
    },
    65
  );
  assert.equal(blockedEntry.ok, false);
  assert.equal(blockedEntry.policy, 'RLS_CAPITAL_CAP_GUARD');

  const allowedExit = enforceRlsOrderExecutionGuard(
    {
      exchange: 'BINANCE',
      symbol: 'SOL-PERP',
      side: 'LONG',
      orderPurpose: 'SCRATCH_EXIT',
      sizeUsd: 6.5,
      quantity: 0.1,
      price: 65,
      credentials: { apiKey: 'testKey12345', apiSecret: 'testSecret12345' },
    },
    65
  );
  assert.equal(allowedExit.ok, true);

  const allowedStop = enforceRlsOrderExecutionGuard(
    {
      exchange: 'BINANCE',
      symbol: 'SOL-PERP',
      side: 'LONG',
      orderPurpose: 'BREAKEVEN_STOP',
      sizeUsd: 6.5,
      quantity: 0.1,
      price: 65,
      stopPrice: 65.1,
      credentials: { apiKey: 'testKey12345', apiSecret: 'testSecret12345' },
    },
    65
  );
  assert.equal(allowedStop.ok, true);

  // 2. Binance Futures -2022 ReduceOnly rejected on already-closed position -> confirms positionAmt=0 and returns ok:true, alreadyClosed:true
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/fapi/v1/time')) {
        return new Response(JSON.stringify({ serverTime: Date.now() }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.includes('/fapi/v1/exchangeInfo')) {
        return new Response(
          JSON.stringify({
            symbols: [
              {
                symbol: '1000BONKUSDT',
                filters: [
                  { filterType: 'LOT_SIZE', stepSize: '1', minQty: '1' },
                  { filterType: 'PRICE_FILTER', tickSize: '0.00001' },
                  { filterType: 'MIN_NOTIONAL', notional: '5' },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (u.includes('/fapi/v1/order') && init?.method === 'POST') {
        return new Response(JSON.stringify({ code: -2022, msg: 'ReduceOnly Order is rejected.' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.includes('/fapi/v2/positionRisk') && u.includes('symbol=1000BONKUSDT')) {
        return new Response(JSON.stringify([{ symbol: '1000BONKUSDT', positionAmt: '0' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.includes('/fapi/v2/positionRisk')) {
        return new Response(
          JSON.stringify([
            {
              symbol: '1000BONKUSDT',
              positionAmt: '500',
              entryPrice: '0.025',
              markPrice: '0.026',
              leverage: '5',
              unRealizedProfit: '0.50',
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    const alreadyClosedRes = await executeRealExchangeOrder({
      exchange: 'BINANCE',
      symbol: 'kBONK-PERP',
      binanceSymbol: '1000BONKUSDT',
      side: 'LONG',
      orderPurpose: 'SCRATCH_EXIT',
      sizeUsd: 8.0,
      quantity: 320,
      price: 0.025,
      marketType: 'PERP',
      venueMode: 'FUTURES',
      credentials: { apiKey: 'testKey12345', apiSecret: 'testSecret12345' },
      useTestnet: false,
    });
    assert.equal(alreadyClosedRes.ok, true);
    assert.equal(alreadyClosedRes.alreadyClosed, true);
    assert.equal(alreadyClosedRes.status, 'ALREADY_CLOSED');

    const recon = await fetchRealOpenPositions({
      providerId: 'binance_api',
      credentials: { apiKey: 'testKey12345', apiSecret: 'testSecret12345' },
      useTestnet: false,
    });
    assert.equal(recon.ok, true);
    assert.equal(recon.positions.length, 1);
    assert.equal(recon.positions[0].symbol, 'kBONK-PERP');
    assert.equal(recon.positions[0].binanceSymbol, '1000BONKUSDT');
  } finally {
    globalThis.fetch = origFetch;
  }
});
