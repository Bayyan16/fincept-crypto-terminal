import { test, expect } from '@playwright/test';

/**
 * Post-Fix E2E Regression Suite for Issues #46-#51:
 * Verifies real-time/on-chain data integrity, independent 4-agent consensus,
 * stop-loss cancel/reconcile endpoints, real-money auto-disarm, and safe risk calibration.
 */
test.describe('Issues #46-#51 End-to-End Real-Money Integrity & Automation Controls', () => {
  test('#46 POSITIVE: Live /api/live/orderbook is strictly uncrossed, excludes Spot basis over Perp, and scales OKX contracts cleanly', async ({
    request,
  }) => {
    const res = await request.get('/api/live/orderbook?hlCoin=BTC&binanceSymbol=BTCUSDT');
    expect(res.status()).toBe(200);
    const ob = await res.json();
    expect(ob.ok).toBe(true);
    expect(ob.bids.length).toBeGreaterThan(0);
    expect(ob.asks.length).toBeGreaterThan(0);
    // Strict uncrossed invariant: bestBid < bestAsk!
    expect(ob.bids[0].price).toBeLessThan(ob.asks[0].price);
    expect(ob.primaryVenue).toBeTruthy();
    expect(ob.venueBooks).toBeTruthy();
    // Gate.io Spot must not overlay Hyperliquid Perp book
    expect(ob.bids.some((b: any) => b.exchange === 'GATEIO')).toBe(false);
    // OKX bids (if present) must be scaled by ctVal (never 100x inflated > $10M for normal top levels)
    const okxBids = ob.bids.filter((b: any) => b.exchange === 'OKX');
    for (const b of okxBids) {
      expect(b.totalUsd).toBeLessThan(10_000_000);
    }
  });

  test('#47 POSITIVE: Live snapshot has zero fake quote/TVL/undecoded trades & engines never fabricate OBI, whale flow, or sine-wave TA', async ({
    request,
    page,
  }) => {
    const snapRes = await request.get('/api/live/snapshot');
    expect(snapRes.status()).toBe(200);
    const snap = await snapRes.json();
    const trades = snap.realOnChainTrades || [];
    expect(trades.some((t: any) => String(t.id).startsWith('jup-live-'))).toBe(false);
    expect(trades.some((t: any) => String(t.id).startsWith('ray-live-'))).toBe(false);
    expect(trades.some((t: any) => String(t.id).startsWith('sol-rpc-'))).toBe(false);

    await page.goto('/pro/', { waitUntil: 'domcontentloaded' });
    const zeroSynth = await page.evaluate(async () => {
      const lc: any = await import('/src/engine/liveConnectors.ts');
      const maf: any = await import('/src/engine/multiAgentForum.ts');
      const merged = lc.mergeDynamicAllCryptoMarkets([], {
        FAKECOIN: { coin: 'FAKECOIN', price: 10, change24h: 7.0, volume24hUsd: 20_000_000, openInterestUsd: 8_000_000, fundingRate: 0.01 },
      });
      const m = merged[0];
      const ta = maf.computeTechnicalAnalysisSnapshot(m, undefined);
      return {
        obiScore: m.obiScore,
        whaleNetFlow1hUsd: m.whaleNetFlow1hUsd,
        cvdDelta15mUsd: m.cvdDelta15mUsd,
        hasRealOrderbook: m.hasRealOrderbook,
        hasRealCandles: ta.hasRealCandles,
        taRecommendedSide: ta.recommendedSide,
      };
    });
    expect(zeroSynth.obiScore).toBe(0);
    expect(zeroSynth.whaleNetFlow1hUsd).toBe(0);
    expect(zeroSynth.cvdDelta15mUsd).toBe(0);
    expect(zeroSynth.hasRealOrderbook).toBe(false);
    expect(zeroSynth.hasRealCandles).toBe(false);
    expect(zeroSynth.taRecommendedSide).toBe('WAIT');
  });

  test('#48 POSITIVE: Agents 1-3 genuinely vote WAIT on flat/neutral market & scanner strictly enforces minLiquidityGate + real candles', async ({
    page,
  }) => {
    await page.goto('/pro/', { waitUntil: 'domcontentloaded' });
    const verified = await page.evaluate(async () => {
      const maf: any = await import('/src/engine/multiAgentForum.ts');
      const skills: any = await import('/src/engine/agentSkills.ts');
      const flatPair = {
        symbol: 'FLAT-PERP',
        baseAsset: 'FLAT',
        quoteAsset: 'USDC',
        hlCoin: 'FLAT',
        binanceSymbol: 'FLATUSDT',
        marketType: 'PERP',
        primaryExchange: 'HYPERLIQUID',
        supportedExchanges: ['HYPERLIQUID'],
        price: 100,
        change24h: 0.01,
        high24h: 100.1,
        low24h: 99.9,
        volume24hUsd: 50_000_000,
        openInterestUsd: 10_000_000,
        fundingRate: 0,
        spreadBps: 0.5,
        depthPlusMinusHalfPctUsd: 5_000_000,
        dexPoolTvlUsd: 5_000_000,
        liquidityScore: 62,
        obiScore: 0,
        cvdDelta15mUsd: 0,
        whaleNetFlow1hUsd: 0,
        whaleBias: 'NEUTRAL',
        hasRealWhaleFlow: false,
        hasRealOrderbook: true,
      };
      const flatCandles = Array.from({ length: 40 }, (_, i) => ({
        time: Date.now() - (40 - i) * 900_000,
        label: `${i}`,
        open: 100,
        high: 100.05,
        low: 99.95,
        close: 100,
        volume: 100000,
        cvd: 0,
      }));
      const flatBook = {
        bids: [{ price: 99.99, size: 10, totalUsd: 1000, cumulativeUsd: 1000, exchange: 'HYPERLIQUID' }],
        asks: [{ price: 100.01, size: 10, totalUsd: 1000, cumulativeUsd: 1000, exchange: 'HYPERLIQUID' }],
        spreadUsd: 0.02,
        spreadBps: 2.0,
        obiPercent: 0,
        absorptionDetected: 'NONE',
        spoofingAlert: null,
        isLiveBook: true,
      };
      const consensus = maf.runMultiAgentForumConsensus(flatPair, flatBook, [], flatCandles, [], [], 500);
      const scannedGate85 = skills.scanAllMarketMultiAgentCandidates([flatPair], [], null, 85, 500, [], {
        'FLAT-PERP_15m': flatCandles,
      });
      const scannedNoCandles = skills.scanAllMarketMultiAgentCandidates(
        [{ ...flatPair, liquidityScore: 95 }],
        [],
        null,
        65,
        500,
        [],
        {},
        { requireRealCandles: true, requireConsensusQuorum: true }
      );
      return {
        votes: consensus.votes.map((v: any) => v.vote),
        finalVerdict: consensus.finalVerdict,
        scannedGate85Count: scannedGate85.length,
        scannedNoCandlesCount: scannedNoCandles.length,
      };
    });
    expect(verified.votes).toEqual(['WAIT', 'WAIT', 'WAIT', 'WAIT']);
    expect(verified.finalVerdict).toBe('WAIT_CONFIRMATION');
    expect(verified.scannedGate85Count).toBe(0);
    expect(verified.scannedNoCandlesCount).toBe(0);
  });

  test('#49 & #50 POSITIVE: Switching to REAL MONEY auto-disarms AUTO-AGENT, and /api/execute/cancel + /api/execute/order-status + /api/account/positions routes exist', async ({
    page,
    request,
  }) => {
    await page.goto('/pro/', { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('app-root')).toBeVisible();

    // Switch execution mode to REAL MONEY -> AUTO-AGENT MUST automatically disarm to OFF!
    await page.locator('button:has-text("REAL MONEY")').first().click();
    await expect(page.locator('button:has-text("AUTO-AGENT: OFF")').first()).toBeVisible();

    // Verify lifecycle API endpoints exist (return HTTP 200 structured validation JSON, not 404!)
    const cancelRes = await request.post('/api/execute/cancel', { data: {} });
    expect(cancelRes.status()).toBe(200);
    const cancelJson = await cancelRes.json();
    expect(cancelJson.ok).toBe(false);

    const statusRes = await request.post('/api/execute/order-status', { data: {} });
    expect(statusRes.status()).toBe(200);
    const statusJson = await statusRes.json();
    expect(statusJson.ok).toBe(false);

    const posRes = await request.post('/api/account/positions', { data: {} });
    expect(posRes.status()).toBe(200);
    const posJson = await posRes.json();
    expect(posJson.ok).toBe(false);
  });

  test('#51 POSITIVE: User TP setting (<50%) is honored and hair-trigger -0.05% tick does not trigger cut under -2.5% default scratch cap', async ({
    page,
  }) => {
    await page.goto('/pro/', { waitUntil: 'domcontentloaded' });
    const verified = await page.evaluate(async () => {
      const skills: any = await import('/src/engine/agentSkills.ts');
      const strongMkt = {
        symbol: 'BTC-PERP',
        obiScore: 0.35,
        cvdDelta15mUsd: 5_000_000,
        depthPlusMinusHalfPctUsd: 20_000_000,
        whaleNetFlow1hUsd: 8_000_000,
        change24h: 2.0,
        fundingRate: 0.005,
      };
      const holdTinyLoss = skills.evaluateActivePositionDeepIntelligence(
        {
          id: 'pos-1',
          symbol: 'BTC-PERP',
          side: 'LONG',
          entryPrice: 60000,
          currentPrice: 59996,
          sizeUsd: 500,
          leverage: 8,
          unrealizedPnlPct: -0.05,
          unrealizedPnlUsd: -0.03,
          peakPnlPct: 0,
        },
        strongMkt,
        [],
        50,
        -2.5
      );
      const weakMkt = { ...strongMkt, obiScore: -0.2, cvdDelta15mUsd: -2_000_000, whaleNetFlow1hUsd: -2_000_000, change24h: -1 };
      const honorUser15Tp = skills.evaluateActivePositionDeepIntelligence(
        {
          id: 'pos-2',
          symbol: 'BTC-PERP',
          side: 'LONG',
          entryPrice: 60000,
          currentPrice: 62625,
          sizeUsd: 500,
          leverage: 8,
          unrealizedPnlPct: 35,
          unrealizedPnlUsd: 21.88,
          peakPnlPct: 40,
        },
        weakMkt,
        [],
        15,
        -2.5
      );
      return {
        tinyLossDecision: holdTinyLoss.decision,
        user15TpDecisionAt35Pct: honorUser15Tp.decision,
      };
    });
    expect(verified.tinyLossDecision).toBe('HOLD_FLOATING_LOSS');
    expect(verified.user15TpDecisionAt35Pct).toBe('AUTO_TAKE_PROFIT_NOW');
  });

  test('MULTI-EXCHANGE PARITY: All 4 exchanges (#1 HYPERLIQUID, #2 BINANCE, #3 BYBIT, #4 OKX) are online, prioritized, and have zero config gaps', async ({
    request,
    page,
  }) => {
    const statusRes = await request.get('/api/exchanges/status?testnet=0');
    expect(statusRes.status()).toBe(200);
    const data = await statusRes.json();
    expect(data.ok).toBe(true);
    expect(data.priorityOrder).toEqual(['HYPERLIQUID', 'BINANCE', 'BYBIT', 'OKX']);
    expect(data.primaryExchanges).toEqual(['HYPERLIQUID', 'BINANCE']);
    expect(data.exchanges.length).toBe(4);
    expect(data.allReachable).toBe(true);

    for (const ex of data.exchanges) {
      expect(ex.reachable).toBe(true);
      expect(ex.capabilities.futures).toBe(true);
      expect(ex.capabilities.leverageSync).toBe(true);
      expect(ex.capabilities.postOnlyMaker).toBe(true);
      expect(ex.capabilities.protectiveStop).toBe(true);
      expect(ex.capabilities.cancelOrder).toBe(true);
      expect(ex.capabilities.orderStatus).toBe(true);
      expect(ex.capabilities.positionsReconcile).toBe(true);
      expect(ex.capabilities.serverTimeSync).toBe(true);
      expect(ex.capabilities.unattendedAutonomous).toBe(true);
    }

    // Open dedicated single-wallet Binance API modal and verify RLS security shield & Binance Spot/Futures controls
    await page.goto('/pro/', { waitUntil: 'domcontentloaded' });
    await page.getByTestId('wallet-modal-trigger').click();
    await expect(page.getByTestId('wallet-modal-panel')).toBeVisible();
    await expect(page.getByTestId('wallet-rls-enforced-badge')).toBeVisible();
    await expect(page.getByText(/Binance Spot & Futures API Vault/i)).toBeVisible();
    await expect(page.getByRole('button', { name: /Tes Koneksi Binance/i })).toBeVisible();
    await expect(page.getByRole('button', { name: /Verifikasi & Sinkron Saldo Real/i })).toBeVisible();
  });

  test('TESTNET 1:1 PARITY & LIVE NEWS SENTIMENT: Dedicated Testnet L2 orderbook, 4/4 Testnet venues online, and breaking news integrated into position defense', async ({
    request,
    page,
  }) => {
    const readyRes = await request.get('/api/testnet/readiness?hlCoin=BTC&binanceSymbol=BTCUSDT');
    expect(readyRes.status()).toBe(200);
    const ready = await readyRes.json();
    expect(ready.ok).toBe(true);
    expect(ready.parityMode).toBe('1:1_IDENTICAL_EXECUTION_PIPELINE');
    expect(ready.testnetExchanges.allReachable).toBe(true);
    expect(ready.orderbookComparison.testnetUncrossed).toBe(true);
    expect(ready.orderbookComparison.testnetMid).toBeGreaterThan(0);
    expect(ready.sharedPipelineChecks.dedicatedTestnetL2Orderbook).toBe(true);
    expect(ready.sharedPipelineChecks.sameLiveNewsSentimentFeed).toBe(true);
    expect(ready.liveNewsTelemetry.total).toBeGreaterThan(0);

    await page.goto('/pro/', { waitUntil: 'domcontentloaded' });
    const newsDefense = await page.evaluate(async () => {
      const skills: any = await import('/src/engine/agentSkills.ts');
      const mkt = {
        symbol: 'BTC-PERP',
        baseAsset: 'BTC',
        obiScore: 0,
        cvdDelta15mUsd: 0,
        depthPlusMinusHalfPctUsd: 5_000_000,
        whaleNetFlow1hUsd: 0,
        change24h: -0.5,
        fundingRate: 0.005,
      };
      const posLong = {
        id: 'pos-news-1',
        symbol: 'BTC-PERP',
        side: 'LONG',
        entryPrice: 60000,
        currentPrice: 59700,
        sizeUsd: 500,
        leverage: 5,
        unrealizedPnlPct: -2.0,
        unrealizedPnlUsd: -10,
        peakPnlPct: 0,
      };
      const bearishNews = [
        {
          id: 'n1',
          timestamp: 'LIVE',
          source: 'BLOOMBERG CRYPTO WIRE',
          category: 'ETF_INSTITUTIONAL',
          headline: 'Bitcoin ETFs Set for Worst Month as Outflows Near $5 Billion',
          summary: 'Heavy institutional outflows',
          affectedAssets: ['BTC'],
          sentiment: 'BEARISH',
          credibilityScore: 99,
          impactScore: 95,
          verificationProof: 'Bloomberg RSS',
        },
        {
          id: 'n2',
          timestamp: 'LIVE',
          source: 'COINDESK',
          category: 'MACRO_FED',
          headline: 'Bitcoin and Ether plunge as selloff resumes',
          summary: 'Broad crypto selloff',
          affectedAssets: ['BTC', 'ETH'],
          sentiment: 'BEARISH',
          credibilityScore: 97,
          impactScore: 92,
          verificationProof: 'CoinDesk RSS',
        },
      ];
      const withoutNews = skills.evaluateActivePositionDeepIntelligence(posLong, mkt, [], 15, -2.5, []);
      const withBearNews = skills.evaluateActivePositionDeepIntelligence(posLong, mkt, [], 15, -2.5, bearishNews);
      return {
        sentimentWithoutNews: withoutNews.sentimentScore,
        sentimentWithBearNews: withBearNews.sentimentScore,
      };
    });
    expect(newsDefense.sentimentWithBearNews).toBeLessThan(newsDefense.sentimentWithoutNews - 10);
  });

  test('3-WAY ISOLATION (PAPER / TESTNET / REAL MONEY), ZERO STATIC NEWS LEAKAGE & PHANTOM JUPITER V1 SWAP BUILDER', async ({
    request,
    page,
  }) => {
    await page.goto('/pro/', { waitUntil: 'domcontentloaded' });

    // 1. In PAPER mode: seeded paper positions exist (3/3) and simulator buttons are visible
    await expect(page.getByText(/ACTIVE POSITIONS \[PAPER\] \(3\/3 SLOTS\)/)).toBeVisible();
    await expect(page.getByRole('button', { name: /WHALE INFLOW/ })).toBeVisible();

    // 2. Switch to TESTNET: Paper positions MUST NOT bleed into TESTNET (0/3 slots), simulator buttons hidden, AUTO-AGENT OFF
    await page.getByRole('button', { name: /^Testnet$/i }).click();
    await expect(page.getByText(/ACTIVE POSITIONS \[TESTNET\] \(0\/3 SLOTS\)/)).toBeVisible();
    await expect(page.getByRole('button', { name: /WHALE INFLOW/ })).toHaveCount(0);
    await expect(page.getByTestId('kill-switch')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /AUTO-AGENT: OFF/ })).toBeVisible();

    // 3. Switch to REAL MONEY: strictly isolated (0/3 slots), simulator buttons hidden, AUTO-AGENT OFF
    await page.getByRole('button', { name: /Real Money/i }).click();
    await expect(page.getByText(/ACTIVE POSITIONS \[🔥 REAL MONEY\] \(0\/3 SLOTS\)/)).toBeVisible();
    await expect(page.getByRole('button', { name: /WHALE INFLOW/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /AUTO-AGENT: OFF/ })).toBeVisible();

    // 4. Switch back to PAPER: Paper positions are still intact (zero cross-mode data loss!)
    await page.getByRole('button', { name: /^Paper$/i }).click();
    await expect(page.getByText(/ACTIVE POSITIONS \[PAPER\] \(3\/3 SLOTS\)/)).toBeVisible();

    // 5. Verify strictLiveOnly news guard never injects static INITIAL_VERIFIED_NEWS
    const strictNewsCount = await page.evaluate(async () => {
      const forum: any = await import('/src/engine/multiAgentForum.ts');
      const items = forum.buildVerifiedMacroNewsFeed([], [], [], { strictLiveOnly: true });
      return items.length;
    });
    expect(strictNewsCount).toBe(0);

    // 6. Verify live Phantom Jupiter V1 Swap Transaction Builder returns an authentic serialized VersionedTransaction
    const swapRes = await request.post('/api/execute/solana-swap-tx', {
      data: {
        symbol: 'SOL-PERP',
        side: 'LONG',
        orderPurpose: 'ENTRY_MAKER',
        sizeUsd: 25,
        userPublicKey: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin',
        useTestnet: false,
      },
    });
    expect(swapRes.status()).toBe(200);
    const swapJson = await swapRes.json();
    expect(swapJson.ok).toBe(true);
    expect(typeof swapJson.swapTransaction).toBe('string');
    expect(swapJson.swapTransaction.length).toBeGreaterThan(200);
    expect(swapJson.expectedOutQty).toBeGreaterThan(0);
  });

  test('SHARP TECHNICAL ANALYSIS (NO 1-CANDLE COUNTER-TREND WHIPSAW) & SHARP TRAILING PROFIT-LOCK / CUT-LOSS', async ({
    page,
  }) => {
    await page.goto('/pro/', { waitUntil: 'domcontentloaded' });
    const evalRes = await page.evaluate(async () => {
      const forum: any = await import('/src/engine/multiAgentForum.ts');
      const skills: any = await import('/src/engine/agentSkills.ts');

      // 1. Construct a strong downtrend (60 falling bars) ending in ONE single tiny green bounce candle.
      // Sharp TA MUST NOT flip to LONG on 1 counter-trend green candle!
      const now = Date.now();
      const bearCandles = [];
      let px = 120;
      for (let i = 0; i < 60; i++) {
        const open = px;
        const close = i === 59 ? px * 1.002 : px * 0.996;
        bearCandles.push({
          time: now - (60 - i) * 900_000,
          label: `${i}`,
          open,
          high: Math.max(open, close) * 1.001,
          low: Math.min(open, close) * 0.999,
          close,
          volume: 1000,
          cvd: -50000,
        });
        px = close;
      }
      const taSnap = forum.computeTechnicalAnalysisSnapshot(
        { symbol: 'SOL-PERP', baseAsset: 'SOL', price: px, obiScore: -0.25 },
        bearCandles
      );

      // 2. Sharp Trailing Profit-Lock: Trade peaked at +15% ROE and retraced to +9% while OB/Whale turned bearish -> AUTO_TAKE_PROFIT_NOW
      const weakMkt = {
        symbol: 'SOL-PERP',
        baseAsset: 'SOL',
        obiScore: -0.45,
        cvdDelta15mUsd: -2_000_000,
        depthPlusMinusHalfPctUsd: 4_000_000,
        whaleNetFlow1hUsd: -5_000_000,
        change24h: -2.0,
        fundingRate: 0.01,
      };
      const trailingEval = skills.evaluateActivePositionDeepIntelligence(
        {
          id: 'pos-trail-1',
          symbol: 'SOL-PERP',
          side: 'LONG',
          entryPrice: 70,
          currentPrice: 71.26,
          sizeUsd: 28,
          leverage: 5,
          unrealizedPnlPct: 9.0,
          unrealizedPnlUsd: 0.5,
          peakPnlPct: 15.0,
        },
        weakMkt,
        [],
        16,
        -5.5,
        []
      );

      // 3. Sharp Cut-Loss on Multi-Pillar Invalidation at -2.2% ROE (before hitting -5.5% hard stop!)
      const cutEval = skills.evaluateActivePositionDeepIntelligence(
        {
          id: 'pos-cut-1',
          symbol: 'SOL-PERP',
          side: 'LONG',
          entryPrice: 70,
          currentPrice: 69.69,
          sizeUsd: 28,
          leverage: 5,
          unrealizedPnlPct: -2.2,
          unrealizedPnlUsd: -0.12,
          peakPnlPct: 0.3,
        },
        weakMkt,
        [],
        16,
        -5.5,
        []
      );

      // 4. Higher-Timeframe (1H) alignment is computed & embedded in TA summary, and Smart RSI Peak Exhaustion locks profit near top
      const rallyCandles = Array.from({ length: 48 }, (_, i) => {
        const px = 100 + i * 0.9;
        return {
          time: Date.now() - (48 - i) * 900_000,
          label: `R${i}`,
          open: px - 0.3,
          high: px + 0.4,
          low: px - 0.4,
          close: px,
          volume: 600_000,
          cvd: i < 44 ? i * 120_000 : 44 * 120_000 - (i - 44) * 30_000, // fading taker CVD at peak
        };
      });
      const rallyMkt = { ...weakMkt, price: rallyCandles[rallyCandles.length - 1].close, obiScore: 0.05, cvdDelta15mUsd: 10_000, whaleNetFlow1hUsd: 20_000, change24h: 8.5 };
      const rallyTa = forum.computeTechnicalAnalysisSnapshot(rallyMkt, rallyCandles);
      const rsiPeakExit = skills.evaluateActivePositionDeepIntelligence(
        {
          id: 'pos-peak-1',
          symbol: 'SOL-PERP',
          side: 'LONG',
          entryPrice: 138,
          currentPrice: rallyMkt.price,
          sizeUsd: 28,
          leverage: 5,
          unrealizedPnlPct: 10.5,
          unrealizedPnlUsd: 0.59,
          peakPnlPct: 11.2,
        },
        rallyMkt,
        [],
        16,
        -5.5,
        [],
        rallyCandles
      );

      return {
        counterTrendSide: taSnap.recommendedSide,
        counterTrendSummary: taSnap.summary,
        trailingDecision: trailingEval.decision,
        cutDecision: cutEval.decision,
        rallyHtfSummary: rallyTa.summary,
        rsiPeakDecision: rsiPeakExit.decision,
      };
    });

    expect(evalRes.counterTrendSide).not.toBe('LONG');
    expect(evalRes.counterTrendSummary).toContain('1H HTF: BEARISH');
    expect(evalRes.rallyHtfSummary).toContain('1H HTF: BULLISH');
    expect(evalRes.trailingDecision).toBe('AUTO_TAKE_PROFIT_NOW');
    expect(evalRes.cutDecision).toBe('AUTO_CUT_INVALIDATED');
    expect(evalRes.rsiPeakDecision).toBe('AUTO_TAKE_PROFIT_NOW');
  });

  test('PRECISION LONG & SHORT ENTRY ACCURACY: blocks shooting-star traps, hammer traps, parabolic chases, and breaking catalyst conflicts while approving clean trend-aligned LONG & SHORT', async ({
    page,
  }) => {
    await page.goto('/pro/', { waitUntil: 'domcontentloaded' });
    const res = await page.evaluate(async () => {
      const forum: any = await import('/src/engine/multiAgentForum.ts');
      const now = Date.now();
      const baseMkt = {
        symbol: 'SOL-PERP',
        baseAsset: 'SOL',
        quoteAsset: 'USDT',
        hlCoin: 'SOL',
        binanceSymbol: 'SOLUSDT',
        marketType: 'PERP',
        primaryExchange: 'BINANCE',
        supportedExchanges: ['BINANCE'],
        price: 100,
        change24h: 2.5,
        high24h: 104,
        low24h: 96,
        volume24hUsd: 850_000_000,
        openInterestUsd: 240_000_000,
        fundingRate: 0.008,
        spreadBps: 0.8,
        depthPlusMinusHalfPctUsd: 6_500_000,
        dexPoolTvlUsd: 0,
        liquidityScore: 94,
        obiScore: 0.35,
        cvdDelta15mUsd: 450_000,
        whaleNetFlow1hUsd: 1_200_000,
        whaleBias: 'ACCUMULATING',
        isLiveSynced: true,
        hasRealOrderbook: true,
        hasRealCandles: true,
        hasRealWhaleFlow: true,
      };
      const liveBookLong = {
        bids: [{ price: 109.98, size: 800, totalUsd: 88_000, cumulativeUsd: 88_000, exchange: 'BINANCE' }],
        asks: [{ price: 110.02, size: 300, totalUsd: 33_000, cumulativeUsd: 33_000, exchange: 'BINANCE' }],
        spreadUsd: 0.04,
        spreadBps: 0.36,
        obiPercent: 34,
        absorptionDetected: 'BULLISH_ABSORPTION',
        spoofingAlert: null,
        isLiveBook: true,
      };
      const liveBookShort = {
        bids: [{ price: 89.98, size: 300, totalUsd: 27_000, cumulativeUsd: 27_000, exchange: 'BINANCE' }],
        asks: [{ price: 90.02, size: 850, totalUsd: 76_500, cumulativeUsd: 76_500, exchange: 'BINANCE' }],
        spreadUsd: 0.04,
        spreadBps: 0.44,
        obiPercent: -36,
        absorptionDetected: 'BEARISH_ABSORPTION',
        spoofingAlert: null,
        isLiveBook: true,
      };

      // 1. Clean trend-aligned LONG pullback-continuation (enters right after dip at healthy RSI ~58-65 & BB %B ~0.72)
      const cleanLongCandles = Array.from({ length: 48 }, (_, i) => {
        const wave = Math.sin((i - 46) * 0.55) * 1.1;
        const px = 100 + i * 0.14 + wave;
        const open = i === 47 ? px - 0.65 : px - 0.18;
        const close = px;
        return {
          time: now - (48 - i) * 900_000,
          label: `L${i}`,
          open,
          high: Math.max(open, close) + 0.35,
          low: Math.min(open, close) - 0.35,
          close,
          volume: i >= 45 ? 950_000 : 500_000,
          cvd: i * 110_000,
        };
      });
      const longMkt = { ...baseMkt, price: cleanLongCandles[47].close };
      const cleanLongTa = forum.computeTechnicalAnalysisSnapshot(longMkt, cleanLongCandles);
      const cleanLongConsensus = forum.runMultiAgentForumConsensus(
        longMkt,
        liveBookLong,
        [],
        cleanLongCandles,
        [
          {
            id: 'n-bull-1',
            timestamp: '12:00',
            source: 'BLOOMBERG CRYPTO WIRE',
            category: 'ETF_INSTITUTIONAL',
            headline: 'Solana Institutional Inflows Surge as Derivatives Volume Expands',
            summary: 'Verified inflows.',
            affectedAssets: ['SOL'],
            sentiment: 'BULLISH',
            credibilityScore: 97,
            impactScore: 92,
            verificationProof: 'Verified',
          },
        ]
      );

      // 2. Clean trend-aligned SHORT breakdown (enters right after dead-cat bounce at healthy RSI ~36-43 & BB %B ~0.28)
      const cleanShortCandles = Array.from({ length: 48 }, (_, i) => {
        const wave = -Math.sin((i - 46) * 0.55) * 1.1;
        const px = 100 - i * 0.14 + wave;
        const open = i === 47 ? px + 0.65 : px + 0.18;
        const close = px;
        return {
          time: now - (48 - i) * 900_000,
          label: `S${i}`,
          open,
          high: Math.max(open, close) + 0.35,
          low: Math.min(open, close) - 0.35,
          close,
          volume: i >= 45 ? 980_000 : 500_000,
          cvd: -i * 110_000,
        };
      });
      const shortMkt = {
        ...baseMkt,
        price: cleanShortCandles[47].close,
        change24h: -3.4,
        obiScore: -0.36,
        cvdDelta15mUsd: -480_000,
        whaleNetFlow1hUsd: -1_300_000,
        whaleBias: 'DISTRIBUTING',
      };
      const cleanShortTa = forum.computeTechnicalAnalysisSnapshot(shortMkt, cleanShortCandles);
      const cleanShortConsensus = forum.runMultiAgentForumConsensus(
        shortMkt,
        liveBookShort,
        [],
        cleanShortCandles,
        [
          {
            id: 'n-bear-1',
            timestamp: '12:00',
            source: 'COINDESK WIRE',
            category: 'REGULATION_SEC',
            headline: 'Solana ETF Outflows Accelerate Amid Risk-Off Selloff',
            summary: 'Verified outflows.',
            affectedAssets: ['SOL'],
            sentiment: 'BEARISH',
            credibilityScore: 97,
            impactScore: 92,
            verificationProof: 'Verified',
          },
        ]
      );

      // 3. Shooting-Star Bull Trap (giant upper wick rejection) -> MUST NOT recommend LONG!
      const shootingStarCandles = cleanLongCandles.map((c, idx) =>
        idx === 47
          ? { ...c, open: c.close - 0.1, high: c.close + 2.8, low: c.close - 0.25 }
          : c
      );
      const shootingStarTa = forum.computeTechnicalAnalysisSnapshot(longMkt, shootingStarCandles);

      // 4. Hammer Liquidity-Sweep Bear Trap (giant lower wick absorption) -> MUST NOT recommend SHORT!
      const hammerCandles = cleanShortCandles.map((c, idx) =>
        idx === 47
          ? { ...c, open: c.close + 0.1, low: c.close - 2.8, high: c.close + 0.25 }
          : c
      );
      const hammerTa = forum.computeTechnicalAnalysisSnapshot(shortMkt, hammerCandles);

      // 5. Parabolic Vertical Pump (+4x ATR above EMA20) -> Anti-Chase MUST return WAIT!
      const parabolicCandles = cleanLongCandles.map((c, idx) =>
        idx >= 45
          ? { ...c, open: c.open + (idx - 44) * 1.4, close: c.close + (idx - 44) * 1.8, high: c.high + (idx - 44) * 2.0 }
          : c
      );
      const parabolicMkt = { ...longMkt, price: parabolicCandles[47].close };
      const parabolicTa = forum.computeTechnicalAnalysisSnapshot(parabolicMkt, parabolicCandles);

      // 6. Direct Breaking Bearish Catalyst Conflict Veto against LONG setup
      const conflictConsensus = forum.runMultiAgentForumConsensus(
        longMkt,
        liveBookLong,
        [],
        cleanLongCandles,
        [
          {
            id: 'n-hack-conflict',
            timestamp: '12:00',
            source: 'COINDESK INSTITUTIONAL CRYPTO WIRE',
            category: 'REGULATION_SEC',
            headline: 'Major Solana Ecosystem Protocol Suffers Critical Exploit and Account Freeze',
            summary: 'Verified direct bearish catalyst.',
            affectedAssets: ['SOL'],
            sentiment: 'BEARISH',
            credibilityScore: 98,
            impactScore: 96,
            verificationProof: 'Verified',
          },
        ]
      );

      return {
        cleanLongSide: cleanLongTa.recommendedSide,
        cleanLongVerdict: cleanLongConsensus.finalVerdict,
        cleanShortSide: cleanShortTa.recommendedSide,
        cleanShortVerdict: cleanShortConsensus.finalVerdict,
        shootingStarSide: shootingStarTa.recommendedSide,
        hammerSide: hammerTa.recommendedSide,
        parabolicSide: parabolicTa.recommendedSide,
        conflictHasVeto: conflictConsensus.hasVeto,
        conflictVerdict: conflictConsensus.finalVerdict,
      };
    });

    expect(res.cleanLongSide).toBe('LONG');
    expect(res.cleanLongVerdict).toBe('STRONG_LONG');
    expect(res.cleanShortSide).toBe('SHORT');
    expect(res.cleanShortVerdict).toBe('STRONG_SHORT');
    expect(res.shootingStarSide).not.toBe('LONG');
    expect(res.hammerSide).not.toBe('SHORT');
    expect(res.parabolicSide).toBe('WAIT');
    expect(res.conflictHasVeto).toBe(true);
    expect(res.conflictVerdict).toBe('VETO_RISK_BLOCK');
  });

  test('DEEP QUANT TA (MFI-14, Supertrend, BTC Macro Correlation Guard) & PROGRESSIVE TRAILING PROFIT-LOCK LADDER', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    const res = await page.evaluate(async () => {
      const forum = await import('/src/engine/multiAgentForum.ts');
      const skills = await import('/src/engine/agentSkills.ts');

      const baseMkt = {
        symbol: 'SOL-PERP',
        baseAsset: 'SOL',
        quoteAsset: 'USDT',
        hlCoin: 'SOL',
        binanceSymbol: 'SOLUSDT',
        marketType: 'PERP',
        primaryExchange: 'BINANCE',
        supportedExchanges: ['BINANCE'],
        price: 100,
        change24h: 2.1,
        high24h: 102,
        low24h: 97,
        volume24hUsd: 400_000_000,
        openInterestUsd: 150_000_000,
        fundingRate: 0.008,
        spreadBps: 0.5,
        depthPlusMinusHalfPctUsd: 10_000_000,
        dexPoolTvlUsd: 0,
        liquidityScore: 95,
        obiScore: 0.35,
        cvdDelta15mUsd: 2_000_000,
        whaleNetFlow1hUsd: 2_500_000,
        whaleBias: 'STRONG LONG',
        isLiveSynced: true,
        hasRealOrderbook: true,
        hasRealWhaleFlow: true,
        hasRealCandles: true,
      };

      const cleanLongCandles = Array.from({ length: 48 }, (_, i) => {
        const wave = Math.sin((i - 46) * 0.55) * 1.1;
        const px = 100 + i * 0.14 + wave;
        const open = i === 47 ? px - 0.65 : px - 0.18;
        const close = px;
        return {
          time: Date.now() - (48 - i) * 900_000,
          label: `L${i}`,
          open,
          high: Math.max(open, close) + 0.35,
          low: Math.min(open, close) - 0.35,
          close,
          volume: i >= 45 ? 950_000 : 500_000,
          cvd: i * 160_000,
        };
      });
      const solMkt = { ...baseMkt, price: cleanLongCandles[47].close };

      // 1. Clean uptrend computes MFI(14), Supertrend BULLISH, and TRENDING_UP regime
      const normalTa = forum.computeTechnicalAnalysisSnapshot(solMkt, cleanLongCandles, {
        change24h: 1.8,
        trendBias: 'BULLISH',
      });

      // 2. BTC Macro Crash (-4.5% BEARISH) MUST block blind altcoin LONG!
      const btcCrashBlockedTa = forum.computeTechnicalAnalysisSnapshot(solMkt, cleanLongCandles, {
        change24h: -4.5,
        trendBias: 'BEARISH',
      });

      // 3. Progressive Stepped Trailing Profit-Lock Ladder:
      //    - Peak +18%, pulled back to +11.0% (<= Tier 2 floor +11.5%) -> AUTO_TAKE_PROFIT_NOW even if OB is strong!
      const tier2Lock = skills.evaluateActivePositionDeepIntelligence(
        {
          id: 'pos-ladder-2',
          symbol: 'SOL-PERP',
          side: 'LONG',
          entryPrice: 100,
          currentPrice: 102.2,
          sizeUsd: 28,
          leverage: 5,
          unrealizedPnlPct: 11.0,
          unrealizedPnlUsd: 0.62,
          peakPnlPct: 18.0,
        },
        solMkt,
        [],
        20,
        -5.5,
        []
      );

      //    - Peak +28%, still surging near peak at +26.5% (> Tier 3 floor 22.4%) with strong OB/Whale -> RIDE_PROFIT_TRAIL!
      const tier3Runner = skills.evaluateActivePositionDeepIntelligence(
        {
          id: 'pos-ladder-3-ride',
          symbol: 'SOL-PERP',
          side: 'LONG',
          entryPrice: 100,
          currentPrice: 105.3,
          sizeUsd: 28,
          leverage: 5,
          unrealizedPnlPct: 26.5,
          unrealizedPnlUsd: 1.48,
          peakPnlPct: 28.0,
        },
        solMkt,
        [],
        20,
        -5.5,
        []
      );

      //    - Peak +28%, pulled back to +21.5% (<= Tier 3 floor 22.4%) -> AUTO_TAKE_PROFIT_NOW!
      const tier3Lock = skills.evaluateActivePositionDeepIntelligence(
        {
          id: 'pos-ladder-3-lock',
          symbol: 'SOL-PERP',
          side: 'LONG',
          entryPrice: 100,
          currentPrice: 104.3,
          sizeUsd: 28,
          leverage: 5,
          unrealizedPnlPct: 21.5,
          unrealizedPnlUsd: 1.2,
          peakPnlPct: 28.0,
        },
        solMkt,
        [],
        20,
        -5.5,
        []
      );

      return {
        mfi14: normalTa.mfi14,
        supertrendDirection: normalTa.supertrendDirection,
        marketRegime: normalTa.marketRegime,
        normalSide: normalTa.recommendedSide,
        btcCrashBlockedSide: btcCrashBlockedTa.recommendedSide,
        tier2Decision: tier2Lock.decision,
        tier2Reason: tier2Lock.reason,
        tier3RideDecision: tier3Runner.decision,
        tier3LockDecision: tier3Lock.decision,
      };
    });

    expect(res.mfi14).toBeGreaterThan(50);
    expect(res.supertrendDirection).toBe('BULLISH');
    expect(res.normalSide).toBe('LONG');
    expect(res.btcCrashBlockedSide).toBe('WAIT');
    expect(res.tier2Decision).toBe('AUTO_TAKE_PROFIT_NOW');
    expect(res.tier2Reason).toContain('PROGRESSIVE TRAILING LADDER');
    expect(res.tier3RideDecision).toBe('RIDE_PROFIT_TRAIL');
    expect(res.tier3LockDecision).toBe('AUTO_TAKE_PROFIT_NOW');
  });
});
