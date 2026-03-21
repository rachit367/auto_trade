'use strict';

/**
 * marketDataManager.js
 *
 * Manages two live WebSocket feeds from Upstox:
 *
 *  1) MarketDataStreamerV3   — real-time LTP price feed for active trades
 *     (live mode only, during market hours 09:15–15:30 IST)
 *
 *  2) PortfolioDataStreamer  — real-time order/trade/position update feed
 *     (live mode only; fires on order placed/filled/rejected etc.)
 *
 * Both streamers are from the official upstox-js-sdk and are managed here.
 * All exported functions remain the same as before.
 */

const UpstoxClient = require('upstox-js-sdk');
const config = require('../config/config');
const logger = require('../utils/logger');
const { tradeStateManager } = require('../memory/tradeStateManager');
const upstox = require('./upstoxClient');
const { isMarketHours } = require('../utils/timeUtils');

const MAX_RECONNECT_ATTEMPTS = 5;
const RECONNECT_INTERVAL_SEC = 5;
const SANDBOX_POLL_INTERVAL_MS = 5000; // 5s REST LTP poll in sandbox

let sandboxPollTimer = null;

/** @type {UpstoxClient.MarketDataStreamerV3 | null} */
let marketStreamer = null;

/** @type {UpstoxClient.PortfolioDataStreamer | null} */
let portfolioStreamer = null;

// ── Token helper ───────────────────────────────────────────────
function setToken() {
  const defaultClient = UpstoxClient.ApiClient.instance;
  defaultClient.authentications['OAUTH2'].accessToken = config.UPSTOX_ACCESS_TOKEN;
}

// ─────────────────────────────────────────────────────────────
// MARKET DATA STREAMER V3  — LTP price feed
// ─────────────────────────────────────────────────────────────

/**
 * Processes a LTP market data message from MarketDataStreamerV3.
 * The SDK delivers JSON strings (already decoded from protobuf).
 * @param {Buffer|string} rawData
 */
function handleMarketDataMessage(rawData) {
  try {
    const result = JSON.parse(rawData.toString('utf-8'));

    // Format: { feeds: { "NSE_FO|123": { ltpc: { ltp: NN } } } }
    if (result.feeds) {
      for (const [instrumentKey, feedData] of Object.entries(result.feeds)) {
        const ltp =
          feedData?.ltpc?.ltp ||
          feedData?.fullFeed?.marketFF?.ltpc?.ltp ||
          feedData?.compactFeed?.ltpc?.ltp;

        if (ltp != null) {
          tradeStateManager.updateLivePrice(instrumentKey, ltp);
        }
      }
    }
  } catch (err) {
    logger.error(`[MarketData] Failed to parse message: ${err.message}`);
  }
}

// ─────────────────────────────────────────────────────────────
// SANDBOX LTP POLLING  — REST-based price updates every 5s
// ─────────────────────────────────────────────────────────────

/**
 * Polls LTP via REST API every 5 seconds and updates P&L for all active sandbox trades.
 * Upstox REST market-quote/ltp works in sandbox and returns simulated prices.
 */
function startSandboxPolling() {
  if (sandboxPollTimer) return;
  logger.info('[MarketData] 🧪 Sandbox mode: Starting REST LTP polling every 5s for live P&L...');

  sandboxPollTimer = setInterval(async () => {
    const trades = tradeStateManager.getActiveTrades();
    if (!trades.length) return;

    const keys = [...new Set(trades.map(t => t.instrumentToken).filter(Boolean))];
    if (!keys.length) return;

    try {
      const data = await upstox.getLTP(keys);
      if (!data) return;
      for (const [key, quote] of Object.entries(data)) {
        const ltp = quote?.last_price;
        if (ltp != null) tradeStateManager.updateLivePrice(key, ltp);
      }
    } catch (err) {
      logger.debug(`[MarketData] Sandbox LTP poll failed: ${err.message}`);
    }
  }, SANDBOX_POLL_INTERVAL_MS);
}

function stopSandboxPolling() {
  if (sandboxPollTimer) {
    clearInterval(sandboxPollTimer);
    sandboxPollTimer = null;
    logger.info('[MarketData] Sandbox LTP polling stopped');
  }
}

/**
 * Connects to the Upstox Market Data Feed (LTP).
 * In sandbox: uses REST polling. In live: uses WebSocket V3.
 */
async function connect() {
  if (config.UPSTOX_MODE === 'sandbox') {
    startSandboxPolling();
    return;
  }

  if (!isMarketHours()) {
    logger.info('[MarketData] Outside market hours (09:15–15:30 IST). Skipping WebSocket connection.');
    return;
  }

  try {
    setToken();
    marketStreamer = new UpstoxClient.MarketDataStreamerV3();
    marketStreamer.autoReconnect(true, RECONNECT_INTERVAL_SEC, MAX_RECONNECT_ATTEMPTS);

    marketStreamer.on('open', () => {
      logger.info('[MarketData] ✅ Market Data WebSocket connected');
      subscribeToActiveTrades();
    });

    marketStreamer.on('message', handleMarketDataMessage);
    marketStreamer.on('error', (err) => logger.error(`[MarketData] WebSocket error: ${err}`));
    marketStreamer.on('close', () => logger.warn('[MarketData] WebSocket closed'));
    marketStreamer.on('reconnecting', (attempt) => logger.info(`[MarketData] Reconnecting... (${attempt}/${MAX_RECONNECT_ATTEMPTS})`));
    marketStreamer.on('autoReconnectStopped', (info) => logger.error(`[MarketData] Auto-reconnect stopped: ${JSON.stringify(info)}`));

    marketStreamer.connect();
    logger.info('[MarketData] Connecting to Upstox Market Data Feed V3...');

    // Also start portfolio streamer at the same time
    connectPortfolioStreamer();

  } catch (err) {
    logger.error(`[MarketData] Connection failed: ${err.message}`);
  }
}

/**
 * Subscribes to the live feed for specific instruments.
 * @param {string[]} instrumentKeys
 * @param {string} mode — 'ltpc' | 'full' | 'option_greeks'
 */
function subscribe(instrumentKeys, mode = 'ltpc') {
  if (!marketStreamer) {
    logger.warn('[MarketData] Cannot subscribe: streamer not initialized');
    return;
  }
  try {
    marketStreamer.subscribe(instrumentKeys, mode);
    logger.info(`[MarketData] Subscribed (${mode}) to: ${instrumentKeys.join(', ')}`);
  } catch (err) {
    logger.warn(`[MarketData] Subscribe failed: ${err.message}`);
  }
}

/**
 * Fetches all active trade instruments and subscribes to their LTP feed.
 */
function subscribeToActiveTrades() {
  const activeTrades = tradeStateManager.getActiveTrades();
  const keys = Object.values(activeTrades).map(t => t.instrumentToken).filter(Boolean);
  if (keys.length > 0) {
    subscribe([...new Set(keys)], 'ltpc');
  }
}

/**
 * Disconnects all market data feeds (WebSocket + sandbox polling).
 */
function disconnect() {
  stopSandboxPolling();
  if (marketStreamer) {
    marketStreamer.disconnect();
    marketStreamer = null;
    logger.info('[MarketData] Market data streamer disconnected');
  }
  if (portfolioStreamer) {
    portfolioStreamer.disconnect();
    portfolioStreamer = null;
    logger.info('[MarketData] Portfolio streamer disconnected');
  }
}

// ─────────────────────────────────────────────────────────────
// PORTFOLIO DATA STREAMER  — order/trade/position updates
// ─────────────────────────────────────────────────────────────

/**
 * Handles incoming messages from the PortfolioDataStreamer.
 * Fires on: order_update, trade_update, position_update
 */
function handlePortfolioMessage(data) {
  try {
    logger.debug(`[Portfolio WS] 📦 Update: ${JSON.stringify(data)}`);

    // Data arrives as a parsed object from the SDK
    const type = data?.type || data?.feeds?.[0]?.type || 'unknown';

    if (type === 'order_update' || data?.order_id) {
      const order = data;
      logger.info(`[Portfolio WS] 🔔 Order ${order.status || ''}: ${order.order_id || ''} — ${order.symbol || order.instrument_token || ''}`);

      // Emit to tradeStateManager or any registered handler
      if (typeof tradeStateManager.onOrderUpdate === 'function') {
        tradeStateManager.onOrderUpdate(order);
      }
    }
  } catch (err) {
    logger.error(`[Portfolio WS] Failed to handle message: ${err.message}`);
  }
}

/**
 * Connects the PortfolioDataStreamer WebSocket for order/trade updates.
 * This provides real-time order fill confirmation without polling.
 */
function connectPortfolioStreamer() {
  if (config.UPSTOX_MODE === 'sandbox') {
    logger.info('[Portfolio WS] Sandbox mode: Portfolio streamer not started.');
    return;
  }

  try {
    setToken();
    portfolioStreamer = new UpstoxClient.PortfolioDataStreamer();

    portfolioStreamer.on('open', () => {
      logger.info('[Portfolio WS] ✅ Portfolio Data Streamer connected — listening for order updates');
    });

    portfolioStreamer.on('message', (data) => handlePortfolioMessage(data));
    portfolioStreamer.on('error', (err) => logger.error(`[Portfolio WS] Error: ${err}`));
    portfolioStreamer.on('close', () => logger.warn('[Portfolio WS] Connection closed'));

    portfolioStreamer.connect();

  } catch (err) {
    logger.error(`[Portfolio WS] Failed to start: ${err.message}`);
  }
}

module.exports = {
  connect,
  disconnect,
  subscribe,
  subscribeToActiveTrades,
  connectPortfolioStreamer,
  startSandboxPolling,
  stopSandboxPolling,
};
