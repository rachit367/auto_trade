'use strict';

require('dotenv').config();

const express = require('express');
const path = require('path');
const mongoose = require('mongoose');
const { startCronJobs } = require('./src/scheduler/cronRunner');
const logger = require('./src/utils/logger');
const config = require('./src/config/config');
const instrumentManager = require('./src/trading/instrumentManager');
const upstox = require('./src/trading/upstoxClient');
const { tradeStateManager } = require('./src/memory/tradeStateManager');
const { registerTokenRoutes } = require('./src/trading/tokenServer');
const marketDataManager = require('./src/trading/marketDataManager');
const eventBus = require('./src/utils/eventBus');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ── OAuth Token Routes ─────────────────────────────────────────
// GET /auth     → initiates Upstox OAuth (live) or shows sandbox info
// GET /callback → receives OAuth code, exchanges & persists live token
registerTokenRoutes(app);

// ── Startup Initialization ────────────────────────────────────
async function initializeApp() {
  // ── Start HTTP server immediately so dashboard/SSE works right away ──
  const PORT = config.PORT || 3000;
  await new Promise((resolve) => {
    app.listen(PORT, () => {
      logger.info(`🚀 Server running on port ${PORT}`);
      logger.info(`🖥️  Dashboard: http://localhost:${PORT}/`);
      logger.info(`📡 LLM Provider: ${config.LLM_PROVIDER}`);
      if (config.UPSTOX_MODE === 'live') {
        logger.info(`🔗 To refresh your live token: http://localhost:${PORT}/auth`);
      }
      resolve();
    });
  });

  // ── Heavy initialization in background (non-blocking for HTTP) ────────
  (async () => {
    try {
      // ── Mode banner ───────────────────────────────────────────
      if (config.UPSTOX_MODE === 'live') {
        logger.info('🔴 Mode: LIVE — Real trades will be placed on Upstox!');
      } else {
        logger.info('🧪 Mode: SANDBOX — No real trades. Safe for testing.');
        logger.info('   → Get a sandbox token at: https://account.upstox.com/developer/apps#sandbox');
        logger.info('   → Paste it as UPSTOX_SANDBOX_TOKEN in your .env file');
      }

      // ── MongoDB connection with retry ─────────────────────────
      await connectMongoWithRetry();

      // ── Token validation ──────────────────────────────────────
      if (!config.UPSTOX_ACCESS_TOKEN) {
        const tokenVar = config.UPSTOX_MODE === 'live' ? 'UPSTOX_LIVE_TOKEN' : 'UPSTOX_SANDBOX_TOKEN';
        logger.warn(`⚠️  No ${tokenVar} found in .env. Market data and trading will not work.`);
        if (config.UPSTOX_MODE === 'live') {
          logger.warn(`   → Visit http://localhost:${config.PORT}/auth to generate a live token.`);
        }
      } else {
        if (config.UPSTOX_MODE === 'sandbox') {
          logger.info('✅ Sandbox Token Active (Profile validation skipped as it is not supported in Sandbox)');
        } else {
          try {
            const profile = await upstox.getUserProfile();
            logger.info(`✅ Token valid — Logged in as: ${profile.user_name || profile.email || profile.user_id}`);
          } catch (err) {
            const status = err.response?.status;
            if (status === 401) {
              logger.error('❌ Token is INVALID or EXPIRED (401 Unauthorized).');
              if (config.UPSTOX_MODE === 'live') {
                logger.error(`   → Refresh it by visiting: http://localhost:${config.PORT}/auth`);
              } else {
                logger.error('   → Generate a new sandbox token at: https://account.upstox.com/developer/apps#sandbox');
                logger.error('   → Update UPSTOX_SANDBOX_TOKEN in your .env file, then restart.');
              }
            } else {
              logger.warn(`⚠️  Could not validate token (status ${status}): ${err.message}`);
            }
          }
        }
      }

      // ── Instrument sync ───────────────────────────────────────
      logger.info('📂 Initializing Master Data Sync...');
      await instrumentManager.syncMasterData();
      logger.info('✅ Master Data Sync Complete');

      // ── Position reconciliation ───────────────────────────────
      await reconcilePositions();

      // ── Stale trade check ─────────────────────────────────────
      checkStaleTrades();

      logger.info('⚡ Starting cron scheduler...');
      startCronJobs();
    } catch (err) {
      logger.error(`❌ Background initialization failed: ${err.message}`);
    }
  })();
}

// ── MongoDB Connection with Retry ─────────────────────────────
async function connectMongoWithRetry(maxRetries = 3) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      if (mongoose.connection.readyState >= 1) {
        logger.info('✅ MongoDB already connected');
        return;
      }
      logger.info(`🔌 Connecting to MongoDB (attempt ${attempt}/${maxRetries})...`);
      await mongoose.connect(config.MONGODB_URI, {
        serverSelectionTimeoutMS: 5000,
        socketTimeoutMS: 45000,
      });
      logger.info('✅ MongoDB connected successfully');

      mongoose.connection.on('error', (err) => {
        logger.error(`[MongoDB] Connection error: ${err.message}`);
      });
      mongoose.connection.on('disconnected', () => {
        logger.warn('[MongoDB] Disconnected. Will auto-reconnect on next operation.');
      });

      return;
    } catch (err) {
      logger.error(`[MongoDB] Connection failed (attempt ${attempt}/${maxRetries}): ${err.message}`);
      if (attempt === maxRetries) {
        logger.error('❌ MongoDB connection failed after all retries. Journal and instruments will not work.');
        logger.error('   → Check your MONGODB_URI in .env and ensure MongoDB is running.');
        return;
      }
      const delay = 2000 * attempt;
      logger.info(`   Retrying in ${delay / 1000}s...`);
      await new Promise(r => setTimeout(r, delay));
    }
  }
}

// ── Position Reconciliation ───────────────────────────────────
async function reconcilePositions() {
  if (config.UPSTOX_MODE === 'sandbox') {
    logger.info('[Reconcile] Skipped — position API not available in sandbox mode.');
    return;
  }

  const activeTrades = tradeStateManager.getActiveTrades();
  if (activeTrades.length === 0) {
    logger.info('[Reconcile] No local active trades to reconcile.');
    return;
  }

  logger.info(`[Reconcile] 🔍 Reconciling ${activeTrades.length} local trade(s) against Upstox positions...`);

  try {
    const upstoxPositions = await upstox.getPositions();
    const positionMap = new Map();

    if (Array.isArray(upstoxPositions)) {
      for (const pos of upstoxPositions) {
        const key = pos.instrument_token || pos.trading_symbol;
        if (key) positionMap.set(key, pos);
      }
    }

    let orphanCount = 0;
    for (const trade of activeTrades) {
      const upstoxPos = positionMap.get(trade.instrumentToken);

      if (!upstoxPos || (upstoxPos.quantity === 0 && upstoxPos.day_buy_quantity === upstoxPos.day_sell_quantity)) {
        logger.warn(
          `[Reconcile] ⚠️ ORPHAN detected: ${trade.tradeKey} (${trade.instrumentToken}) ` +
          `is OPEN locally but NOT found on Upstox. Closing locally.`
        );

        const exitPrice = trade.liveLTP || trade.entry_price;
        await tradeStateManager.closeTrade(trade.tradeKey, exitPrice, 'RECONCILE_ORPHAN');
        orphanCount++;
      } else {
        logger.debug(`[Reconcile] ✅ ${trade.tradeKey} confirmed on Upstox (qty: ${upstoxPos.quantity})`);
      }
    }

    if (orphanCount > 0) {
      logger.warn(`[Reconcile] Closed ${orphanCount} orphaned trade(s)`);
    } else {
      logger.info('[Reconcile] ✅ All local trades match Upstox positions');
    }
  } catch (err) {
    logger.warn(`[Reconcile] Could not reconcile (API error): ${err.message}. Skipping.`);
  }
}

// ── Stale Trade Detection ─────────────────────────────────────
function checkStaleTrades() {
  const activeTrades = tradeStateManager.getActiveTrades();
  const STALE_HOURS = 24;
  const now = Date.now();

  for (const trade of activeTrades) {
    const openedAt = new Date(trade.openedAt).getTime();
    const hoursOpen = (now - openedAt) / (1000 * 60 * 60);

    if (hoursOpen > STALE_HOURS) {
      logger.warn(
        `[StaleTrade] ⚠️ Trade ${trade.tradeKey} has been open for ${hoursOpen.toFixed(1)}h ` +
        `(opened: ${trade.openedAt}). Consider closing it manually or via /status.`
      );
    }
  }
}

// ── Dashboard ─────────────────────────────────────────────────
app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
});

// ── Health Check ──────────────────────────────────────────────
app.get('/health', (_req, res) => {
  const mongoState = ['disconnected', 'connected', 'connecting', 'disconnecting'];
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    mode: config.UPSTOX_MODE,
    mongodb: mongoState[mongoose.connection.readyState] || 'unknown',
    hasToken: !!config.UPSTOX_ACCESS_TOKEN,
  });
});

// ── Mode & Token Status ────────────────────────────────────────
app.get('/mode', async (_req, res) => {
  const mode = config.UPSTOX_MODE;
  const hasToken = !!config.UPSTOX_ACCESS_TOKEN;
  let tokenValid = false;
  let userInfo = null;

  if (hasToken) {
    try {
      userInfo = await upstox.getUserProfile();
      tokenValid = true;
    } catch (_err) {
      tokenValid = false;
    }
  }

  res.json({
    mode,
    tokenValid,
    hasToken,
    userInfo: tokenValid ? { name: userInfo?.user_name, email: userInfo?.email } : null,
    authUrl: mode === 'live' ? `http://localhost:${config.PORT}/auth` : null,
    sandboxTokenUrl: mode === 'sandbox' ? 'https://account.upstox.com/developer/apps#sandbox' : null,
  });
});

// ── SSE — real-time push to dashboard ─────────────────────────
// Browser connects once; server pushes ltp + snapshot events.
const sseClients = new Set();

app.get('/api/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // disable nginx/proxy buffering
  if (res.socket) res.socket.setNoDelay(true); // disable Nagle algorithm
  res.flushHeaders();

  // Send current state immediately on connect
  const snap = tradeStateManager.getSnapshot();
  res.write(`data: ${JSON.stringify({ type: 'snapshot', payload: snap })}\n\n`);

  sseClients.add(res);

  // Keepalive so proxies/browsers don't drop the connection
  const heartbeat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch { clearInterval(heartbeat); sseClients.delete(res); }
  }, 20000);

  req.on('close', () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
  });
});

function sseBroadcast(type, payload) {
  const msg = `data: ${JSON.stringify({ type, payload })}\n\n`;
  for (const client of sseClients) {
    try { client.write(msg); } catch { sseClients.delete(client); }
  }
}

eventBus.on('ltp',      (payload) => sseBroadcast('ltp', payload));
eventBus.on('snapshot', (payload) => sseBroadcast('snapshot', payload));

// ── Manual exit a specific trade (dashboard Exit button) ───────
app.post('/api/trades/:tradeKey/exit', async (req, res) => {
  try {
    const { handleExitPosition } = require('./src/trading/tradeEngine');
    const result = await handleExitPosition({}, req.params.tradeKey, 'MANUAL_DASHBOARD');
    res.json(result);
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ── Cancel a specific pending order (dashboard Cancel button) ──
app.delete('/api/orders/:orderId', async (req, res) => {
  try {
    await upstox.cancelOrder(req.params.orderId);
    tradeStateManager.removePendingOrder(req.params.orderId);
    res.json({ status: 'ok' });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ── Mode Switch ────────────────────────────────────────────────
app.post('/api/mode', async (req, res) => {
  const { mode } = req.body || {};

  if (mode !== 'sandbox' && mode !== 'live') {
    return res.status(400).json({ status: 'error', message: 'mode must be "sandbox" or "live"' });
  }

  if (mode === config.UPSTOX_MODE) {
    return res.json({ status: 'ok', mode, message: `Already in ${mode} mode` });
  }

  config.switchMode(mode);
  logger.info(`[Mode] Switched to ${mode.toUpperCase()} mode`);

  // Restart market data feed for the new mode
  marketDataManager.disconnect();
  marketDataManager.connect().catch(err => logger.warn(`[Mode] Market data restart failed: ${err.message}`));

  // Validate token for the new mode
  const hasToken = !!config.UPSTOX_ACCESS_TOKEN;
  let tokenValid = false;
  let userInfo = null;

  if (hasToken && mode === 'live') {
    try {
      userInfo = await upstox.getUserProfile();
      tokenValid = true;
      logger.info(`[Mode] 🔴 LIVE mode active — logged in as ${userInfo.user_name || userInfo.email}`);
    } catch (err) {
      const status = err.response?.status;
      if (status === 401) {
        logger.warn(`[Mode] Live token invalid/expired. Visit /auth to refresh.`);
      } else {
        logger.warn(`[Mode] Could not validate live token: ${err.message}`);
      }
    }
  } else if (mode === 'sandbox') {
    tokenValid = hasToken;
    logger.info('[Mode] 🧪 SANDBOX mode active');
  }

  res.json({
    status: 'ok',
    mode,
    hasToken,
    tokenValid,
    userInfo: userInfo ? { name: userInfo.user_name, email: userInfo.email } : null,
    authUrl: mode === 'live' && !tokenValid ? `http://localhost:${config.PORT}/auth` : null,
  });
});

// ── Status Endpoint — in-memory state ────────────────────────
app.get('/status', (_req, res) => {
  res.json(tradeStateManager.getSnapshot());
});

// ── Live Positions from Upstox ────────────────────────────────
app.get('/positions', async (_req, res) => {
  if (config.UPSTOX_MODE === 'sandbox') {
    return res.json({ status: 'success', data: [], note: 'Positions API not available in sandbox' });
  }
  try {
    const data = await upstox.getPositions();
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ── Live Order Book from Upstox ───────────────────────────────
app.get('/orders', async (_req, res) => {
  if (config.UPSTOX_MODE === 'sandbox') {
    return res.json({ status: 'success', data: [], note: 'Order book API not available in sandbox' });
  }
  try {
    const data = await upstox.getOrderBook();
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ── Funds & Margin from Upstox ────────────────────────────────
app.get('/margin', async (req, res) => {
  try {
    const data = await upstox.getFundsAndMargin(req.query.segment || 'SEC');
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ── Holdings ──────────────────────────────────────────────────
app.get('/holdings', async (_req, res) => {
  if (config.UPSTOX_MODE === 'sandbox') {
    return res.json({ status: 'success', data: [], note: 'Holdings API not available in sandbox' });
  }
  try {
    const data = await upstox.getHoldings();
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ── All trades today ──────────────────────────────────────────
app.get('/trades', async (_req, res) => {
  if (config.UPSTOX_MODE === 'sandbox') {
    return res.json({ status: 'success', data: [], note: 'Trades API not available in sandbox' });
  }
  try {
    const data = await upstox.getAllTrades();
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ── Order history (by orderId or tag) ─────────────────────────
app.get('/order-history', async (req, res) => {
  try {
    const data = await upstox.getOrderHistory({ orderId: req.query.orderId, tag: req.query.tag });
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ── Trades for a specific order ───────────────────────────────
app.get('/trades/:orderId', async (req, res) => {
  try {
    const data = await upstox.getTradesByOrder(req.params.orderId);
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ── Cancel all open orders ────────────────────────────────────
app.post('/orders/cancel-all', async (req, res) => {
  try {
    const data = await upstox.cancelAllOrders(req.body || {});
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ── Exit all positions ────────────────────────────────────────
app.post('/positions/exit', async (req, res) => {
  try {
    const data = await upstox.exitAllPositions(req.body || {});
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ════════════════════════════════════════════════════════════
// GTT ORDERS
// ════════════════════════════════════════════════════════════

app.get('/gtt', async (req, res) => {
  try {
    const data = await upstox.getGTTOrderDetails(req.query.gttOrderId);
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.post('/gtt', async (req, res) => {
  try {
    const data = await upstox.placeGTTOrder(req.body);
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.put('/gtt', async (req, res) => {
  try {
    const data = await upstox.modifyGTTOrder(req.body);
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.delete('/gtt', async (req, res) => {
  try {
    const data = await upstox.cancelGTTOrder(req.body);
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ════════════════════════════════════════════════════════════
// MARKET QUOTES
// ════════════════════════════════════════════════════════════

app.get('/quote/ltp', async (req, res) => {
  try {
    const syms = (req.query.symbols || '').split(',').filter(Boolean);
    const data = await upstox.getLTP(syms);
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.get('/quote/ohlc', async (req, res) => {
  try {
    const syms = (req.query.symbols || '').split(',').filter(Boolean);
    const data = await upstox.getOHLC(syms, req.query.interval || '1d');
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.get('/quote/full', async (req, res) => {
  try {
    const syms = (req.query.symbols || '').split(',').filter(Boolean);
    const data = await upstox.getFullQuote(syms);
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ════════════════════════════════════════════════════════════
// OPTION CHAIN
// ════════════════════════════════════════════════════════════

app.get('/options/contracts', async (req, res) => {
  try {
    const data = await upstox.getOptionContracts(req.query.instrumentKey, req.query.expiryDate);
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.get('/options/chain', async (req, res) => {
  try {
    const data = await upstox.getOptionChain(req.query.instrumentKey, req.query.expiryDate);
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ════════════════════════════════════════════════════════════
// HISTORICAL CANDLES
// ════════════════════════════════════════════════════════════

app.get('/candles', async (req, res) => {
  try {
    const data = await upstox.getHistoricalCandles(
      req.query.instrumentKey,
      req.query.interval || 'day',
      req.query.toDate,
      req.query.fromDate
    );
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.get('/candles/intraday', async (req, res) => {
  try {
    const data = await upstox.getIntradayCandles(req.query.instrumentKey, req.query.interval || '1minute');
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ════════════════════════════════════════════════════════════
// MARKET INFO
// ════════════════════════════════════════════════════════════

app.get('/market/status', async (req, res) => {
  try {
    const data = await upstox.getMarketStatus(req.query.exchange || 'NSE');
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.get('/market/holidays', async (_req, res) => {
  try {
    const data = await upstox.getMarketHolidays();
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.get('/market/timings', async (req, res) => {
  try {
    const date = req.query.date || new Date().toISOString().slice(0, 10);
    const data = await upstox.getExchangeTimings(date);
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ════════════════════════════════════════════════════════════
// CHARGES & BROKERAGE
// ════════════════════════════════════════════════════════════

app.get('/charges/brokerage', async (req, res) => {
  try {
    const data = await upstox.getBrokerage(req.query);
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.post('/charges/margin', async (req, res) => {
  try {
    const data = await upstox.calculateMargin(req.body);
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ════════════════════════════════════════════════════════════
// TRADE PROFIT & LOSS
// ════════════════════════════════════════════════════════════

app.get('/pnl/metadata', async (req, res) => {
  try {
    const data = await upstox.getPnLMetadata(req.query);
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.get('/pnl/data', async (req, res) => {
  try {
    const { segment, financialYear, pageNumber = 1, pageSize = 50, fromDate, toDate } = req.query;
    const data = await upstox.getPnLData({ segment, financialYear, pageNumber: +pageNumber, pageSize: +pageSize, fromDate, toDate });
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.get('/pnl/charges', async (req, res) => {
  try {
    const data = await upstox.getPnLCharges(req.query);
    res.json({ status: 'success', data });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ── Trade Journal & Stats ────────────────────────────────────
app.get('/journal', async (req, res) => {
  try {
    const journalManager = require('./src/trading/journalManager');
    const limit = parseInt(req.query.limit, 10) || 50;
    const skip = parseInt(req.query.skip, 10) || 0;
    const history = await journalManager.getHistory(limit, skip);
    res.json({ status: 'success', data: history });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.get('/stats', async (_req, res) => {
  try {
    const journalManager = require('./src/trading/journalManager');
    const stats = await journalManager.getPerformanceStats();
    res.json({ status: 'success', data: stats });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ── Global Error Handler ──────────────────────────────────────
app.use((err, req, res, next) => {
  logger.error(`[Express] Unhandled error: ${err.message}`);
  res.status(500).json({ status: 'error', message: 'Internal Server Error' });
});

// ── Graceful Shutdown ─────────────────────────────────────────
let isShuttingDown = false;
const shutdown = async (signal) => {
  if (isShuttingDown) return;
  isShuttingDown = true;

  logger.info(`\n[Server] ${signal} received. Shutting down gracefully...`);

  try {
    logger.info('[Shutdown] 💾 Saving trade state...');
    tradeStateManager._saveState();

    try {
      const { disconnectTelegram } = require('./src/telegram/telegramClient');
      await disconnectTelegram();
    } catch (e) { logger.warn(`[Shutdown] Telegram disconnect: ${e.message}`); }

    try {
      const { disconnect: disconnectMarketData } = require('./src/trading/marketDataManager');
      disconnectMarketData();
    } catch (e) { logger.warn(`[Shutdown] MarketData disconnect: ${e.message}`); }

    try {
      await mongoose.connection.close();
      logger.info('[Shutdown] MongoDB disconnected');
    } catch (e) { logger.warn(`[Shutdown] MongoDB disconnect: ${e.message}`); }

    logger.info('[Server] ✅ All connections closed. Goodbye!');
    process.exit(0);
  } catch (err) {
    logger.error(`[Server] Shutdown error: ${err.message}`);
    process.exit(1);
  }
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (err) => {
  logger.error(`[Server] Uncaught exception: ${err.message}`);
  logger.error(err.stack);
  shutdown('uncaughtException');
});
process.on('unhandledRejection', (reason) => {
  logger.error(`[Server] Unhandled rejection: ${reason}`);
});

// ── Start Server ──────────────────────────────────────────────
initializeApp();

module.exports = app;
