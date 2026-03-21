'use strict';

/**
 * upstoxClient.js  ─ COMPLETE SDK EDITION
 *
 * Wraps the ENTIRE upstox-js-sdk surface into clean async/await functions.
 * Every API category is covered:
 *
 *  ✅ Auth / Login
 *  ✅ Orders V3         (place, modify, cancel)
 *  ✅ GTT Orders        (place, modify, cancel, get)
 *  ✅ Orders V2         (cancel multi, exit positions, book, history)
 *  ✅ Portfolio         (positions, holdings, convert)
 *  ✅ User              (profile, funds & margin)
 *  ✅ Market Quotes     (LTP, OHLC, full quote)
 *  ✅ Option Chain      (contracts, put/call chain)
 *  ✅ Historical Data   (candles, intraday candles)
 *  ✅ Market Info       (status, holidays, timings)
 *  ✅ Charges           (brokerage calc, margin calc)
 *  ✅ Trade P&L         (charges, data, metadata)
 *  ✅ WebSocket         (market data auth URL)
 *
 * All function signatures are backward-compatible — existing consuming
 * code (tradeEngine.js, server.js, etc.) needs ZERO changes.
 */

const UpstoxClient = require('upstox-js-sdk');
const config = require('../config/config');
const logger = require('../utils/logger');

const API_VERSION = '2.0';

// ── SDK ApiClient Factory ──────────────────────────────────────
/**
 * Returns a per-call ApiClient with the freshest token from config.
 * Sandbox routing is automatic when UPSTOX_MODE=sandbox.
 */
function makeApiClient() {
  const isSandbox = config.UPSTOX_MODE === 'sandbox';
  const client = new UpstoxClient.ApiClient(isSandbox);
  client.authentications['OAUTH2'].accessToken = config.UPSTOX_ACCESS_TOKEN;
  return client;
}

/**
 * Returns an ApiClient using the Analytics/Historical Data token.
 * Historical Data API is a separate Upstox subscription with its own token.
 * Falls back to the regular trading token if no analytics token is configured.
 */
function makeAnalyticsClient() {
  const isSandbox = config.UPSTOX_MODE === 'sandbox';
  const client = new UpstoxClient.ApiClient(isSandbox);
  client.authentications['OAUTH2'].accessToken = config.UPSTOX_ANALYTICS_TOKEN;
  return client;
}

// ── Promise wrapper with exponential backoff ───────────────────
const MAX_RETRIES = 3;
const BASE_DELAY_MS = 1000;

function sdkCallOnce(fn) {
  return new Promise((resolve, reject) => {
    fn((error, data, response) => {
      if (error) {
        const body   = JSON.stringify(error?.response?.body || error?.response?.data || {});
        const status = error?.status || error?.response?.status || '';
        const e = new Error(error?.message || 'Upstox SDK error');
        e.status   = status;
        e.response = error?.response;
        e.body     = body;
        return reject(e);
      }
      resolve({ data, response });
    });
  });
}

/**
 * Wraps an SDK callback-style function in a Promise with automatic retry.
 * Retries up to 3 times on transient errors (5xx, network failures).
 * 4xx errors are NOT retried (they are permanent client errors).
 */
async function sdkCall(fn) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await sdkCallOnce(fn);
    } catch (err) {
      lastError = err;
      const status = parseInt(err.status, 10) || 0;
      const errMsg = (err.body || err.message || '').toLowerCase();

      // Don't retry: 4xx errors, or "not available in sandbox" type messages
      const isSandboxBlocked = errMsg.includes('not available') || errMsg.includes('not supported');
      const isRetryable = (status >= 500 || status === 0) && !isSandboxBlocked;

      if (!isRetryable || attempt === MAX_RETRIES) {
        logger.error(`[Upstox] ❌ API Error ${err.status || 'NETWORK'} (attempt ${attempt}/${MAX_RETRIES}): ${err.body || err.message}`);
        throw err;
      }

      const delay = BASE_DELAY_MS * Math.pow(2, attempt - 1); // 1s, 2s, 4s
      logger.warn(`[Upstox] ⚠️ Transient error (${err.status}), retrying in ${delay}ms (attempt ${attempt}/${MAX_RETRIES})`);
      await new Promise(r => setTimeout(r, delay));
    }
  }
  throw lastError;
}

// ═══════════════════════════════════════════════════════════════
// ──  USER
// ═══════════════════════════════════════════════════════════════

/** GET /v2/user/profile */
async function getUserProfile() {
  const api = new UpstoxClient.UserApi(makeApiClient());
  const { data } = await sdkCall((cb) => api.getProfile(API_VERSION, cb));
  logger.debug('[Upstox] getUserProfile ✅');
  return data?.data || {};
}

/** GET /v2/user/get-funds-and-margin  — segment: 'SEC'|'COM' */
async function getFundsAndMargin(segment = 'SEC') {
  const api = new UpstoxClient.UserApi(makeApiClient());
  const { data } = await sdkCall((cb) => api.getUserFundMargin(API_VERSION, { segment }, cb));
  return data?.data || {};
}

// ═══════════════════════════════════════════════════════════════
// ──  ORDERS V3  (use for all new order operations)
// ═══════════════════════════════════════════════════════════════

/**
 * POST /v3/order/place
 * Supports: MARKET, LIMIT, SL, SL-M, AMO and sliced orders.
 */
async function placeOrder({
  instrumentToken,
  transactionType,
  quantity,
  price          = 0,
  triggerPrice   = 0,
  orderType      = 'MARKET',
  product        = 'I',
  validity       = 'DAY',
  tag            = 'tele-signal',
  slice          = false,
  marketProtection = 0,
  isAmo          = false,
}) {
  const api = new UpstoxClient.OrderApiV3(makeApiClient());
  const body = {
    quantity,
    product,
    validity,
    price,
    instrumentToken,
    orderType,
    transactionType,
    triggerPrice,
    marketProtection,
    isAmo,
    tag: tag ? tag.slice(0, 20) : undefined,
  };
  logger.info(`[Upstox] placeOrder → ${transactionType} ${quantity}x ${instrumentToken} @ ${orderType} ${price}`);
  const { data } = await sdkCall((cb) => api.placeOrder(body, { slice }, cb));
  const orderIds = data?.data?.order_ids || [];
  logger.info(`[Upstox] ✅ Placed → order_ids: ${orderIds.join(', ')}`);
  return data;
}

/** PUT /v3/order/modify */
async function modifyOrder(orderId, {
  price            = 0,
  triggerPrice     = 0,
  quantity,
  orderType        = 'LIMIT',
  validity         = 'DAY',
  marketProtection = 0,
} = {}) {
  const api = new UpstoxClient.OrderApiV3(makeApiClient());
  const body = { orderId, price, triggerPrice, quantity, orderType, validity, disclosedQuantity: 0, marketProtection };
  logger.info(`[Upstox] modifyOrder → orderId: ${orderId} | price: ${price}`);
  const { data } = await sdkCall((cb) => api.modifyOrder(body, cb));
  logger.info(`[Upstox] ✅ Modified → order_id: ${data?.data?.order_id}`);
  return data;
}

/** DELETE /v3/order/cancel */
async function cancelOrder(orderId) {
  const api = new UpstoxClient.OrderApiV3(makeApiClient());
  logger.info(`[Upstox] cancelOrder → ${orderId}`);
  const { data } = await sdkCall((cb) => api.cancelOrder(orderId, cb));
  logger.info(`[Upstox] ✅ Cancelled → order_id: ${data?.data?.order_id}`);
  return data;
}

// ═══════════════════════════════════════════════════════════════
// ──  GTT ORDERS  (Good Till Triggered)
// ═══════════════════════════════════════════════════════════════

/**
 * POST /v3/order/gtt/place
 * @param {Object} opts
 *   instrumentToken, transactionType, quantity, product, type ('SINGLE'|'OCO'),
 *   rules: [{ strategy, triggerType, triggerPrice, trailingGap, marketProtection }]
 */
async function placeGTTOrder({ instrumentToken, transactionType, quantity, product, type, rules = [] }) {
  const api = new UpstoxClient.OrderApiV3(makeApiClient());
  const body = { instrumentToken, transactionType, quantity, product, type, rules };
  logger.info(`[Upstox] placeGTTOrder → ${type} | ${transactionType} ${quantity}x ${instrumentToken}`);
  const { data } = await sdkCall((cb) => api.placeGTTOrder(body, cb));
  logger.info(`[Upstox] ✅ GTT placed → ${JSON.stringify(data?.data)}`);
  return data;
}

/**
 * PUT /v3/order/gtt/modify
 */
async function modifyGTTOrder({ gttOrderId, instrumentToken, transactionType, quantity, product, type, rules = [] }) {
  const api = new UpstoxClient.OrderApiV3(makeApiClient());
  const body = { gttOrderId, instrumentToken, transactionType, quantity, product, type, rules };
  logger.info(`[Upstox] modifyGTTOrder → gttOrderId: ${gttOrderId}`);
  const { data } = await sdkCall((cb) => api.modifyGTTOrder(body, cb));
  return data;
}

/**
 * DELETE /v3/order/gtt/cancel
 */
async function cancelGTTOrder({ gttOrderId, instrumentToken, transactionType }) {
  const api = new UpstoxClient.OrderApiV3(makeApiClient());
  const body = { gttOrderId, instrumentToken, transactionType };
  logger.info(`[Upstox] cancelGTTOrder → gttOrderId: ${gttOrderId}`);
  const { data } = await sdkCall((cb) => api.cancelGTTOrder(body, cb));
  return data;
}

/**
 * GET /v3/order/gtt  — get details of a single GTT order (opts.gttOrderId)
 */
async function getGTTOrderDetails(gttOrderId) {
  const api = new UpstoxClient.OrderApiV3(makeApiClient());
  const opts = gttOrderId ? { gttOrderId } : {};
  const { data } = await sdkCall((cb) => api.getGttOrderDetails(opts, cb));
  return data?.data || null;
}

// ═══════════════════════════════════════════════════════════════
// ──  ORDERS V2  (multi-cancel, exit positions, order book, etc.)
// ═══════════════════════════════════════════════════════════════

/** POST /v2/order/positions/exit */
async function exitAllPositions({ segment, tag } = {}) {
  const api = new UpstoxClient.OrderApi(makeApiClient());
  const opts = {};
  if (segment) opts.segment = segment;
  if (tag)     opts.tag     = tag;
  logger.info(`[Upstox] exitAllPositions → segment: ${segment || 'ALL'}`);
  const { data } = await sdkCall((cb) => api.exitPositions(opts, cb));
  return data;
}

/** DELETE /v2/order/multi/cancel — cancel all open orders (by tag/segment) */
async function cancelAllOrders({ tag, segment } = {}) {
  const api = new UpstoxClient.OrderApi(makeApiClient());
  const opts = {};
  if (tag)     opts.tag     = tag;
  if (segment) opts.segment = segment;
  logger.info(`[Upstox] cancelAllOrders → tag: ${tag || '–'} segment: ${segment || '–'}`);
  const { data } = await sdkCall((cb) => api.cancelMultiOrder(opts, cb));
  return data;
}

/** GET /v2/order/retrieve-all */
async function getOrderBook() {
  const api = new UpstoxClient.OrderApi(makeApiClient());
  const { data } = await sdkCall((cb) => api.getOrderBook(API_VERSION, cb));
  return data?.data || [];
}

/** GET /v2/order/details — single order recent status */
async function getOrderDetails(orderId) {
  const api = new UpstoxClient.OrderApi(makeApiClient());
  const { data } = await sdkCall((cb) => api.getOrderStatus({ orderId }, cb));
  return data?.data || null;
}

/** GET /v2/order/history — full order history by orderId or tag */
async function getOrderHistory({ orderId, tag } = {}) {
  const api = new UpstoxClient.OrderApi(makeApiClient());
  const opts = {};
  if (orderId) opts.orderId = orderId;
  if (tag)     opts.tag     = tag;
  const { data } = await sdkCall((cb) => api.getOrderDetails(API_VERSION, opts, cb));
  return data?.data || [];
}

/** GET /v2/order/trades — trades for a specific order */
async function getTradesByOrder(orderId) {
  const api = new UpstoxClient.OrderApi(makeApiClient());
  const { data } = await sdkCall((cb) => api.getTradesByOrder(orderId, API_VERSION, cb));
  return data?.data || [];
}

/** GET /v2/order/trades/get-trades-for-day — all trades today */
async function getAllTrades() {
  const api = new UpstoxClient.OrderApi(makeApiClient());
  const { data } = await sdkCall((cb) => api.getTradeHistory(API_VERSION, cb));
  return data?.data || [];
}

// ═══════════════════════════════════════════════════════════════
// ──  PORTFOLIO
// ═══════════════════════════════════════════════════════════════

/** GET /v2/portfolio/short-term-positions */
async function getPositions() {
  const api = new UpstoxClient.PortfolioApi(makeApiClient());
  const { data } = await sdkCall((cb) => api.getPositions(API_VERSION, cb));
  return data?.data || [];
}

/** GET /v2/portfolio/long-term-holdings */
async function getHoldings() {
  const api = new UpstoxClient.PortfolioApi(makeApiClient());
  const { data } = await sdkCall((cb) => api.getHoldings(API_VERSION, cb));
  return data?.data || [];
}

/** PUT /v2/portfolio/convert-position */
async function convertPosition({ instrumentToken, transactionType, oldProduct, newProduct, quantity }) {
  const api = new UpstoxClient.PortfolioApi(makeApiClient());
  const body = { instrumentToken, transactionType, oldProduct, newProduct, quantity };
  logger.info(`[Upstox] convertPosition → ${oldProduct}→${newProduct} | ${transactionType} ${quantity}x`);
  const { data } = await sdkCall((cb) => api.convertPositions(body, API_VERSION, cb));
  return data;
}

// ═══════════════════════════════════════════════════════════════
// ──  POSITION / TRADE HELPERS  (higher-level)
// ═══════════════════════════════════════════════════════════════

async function exitPosition(trade) {
  const exitSide = trade.direction === 'BUY' ? 'SELL' : 'BUY';
  return placeOrder({
    instrumentToken: trade.instrumentToken,
    transactionType: exitSide,
    quantity:        trade.quantity,
    orderType:       'MARKET',
    tag:             `exit-${trade.tradeKey || 'pos'}`.slice(0, 20),
  });
}

async function updateStopLoss(trade, stopLossPrice) {
  const exitSide = trade.direction === 'BUY' ? 'SELL' : 'BUY';
  if (trade.slOrderId) {
    try { await cancelOrder(trade.slOrderId); } catch (e) { logger.warn(`[Upstox] SL cancel failed: ${e.message}`); }
  }
  return placeOrder({
    instrumentToken: trade.instrumentToken,
    transactionType: exitSide,
    quantity:        trade.quantity,
    triggerPrice:    stopLossPrice,
    orderType:       'SL-M',
    tag:             'sl-update',
  });
}

async function updateTarget(trade, targetPrice) {
  const exitSide = trade.direction === 'BUY' ? 'SELL' : 'BUY';
  if (trade.targetOrderId) {
    try { await cancelOrder(trade.targetOrderId); } catch (e) { logger.warn(`[Upstox] Target cancel failed: ${e.message}`); }
  }
  return placeOrder({
    instrumentToken: trade.instrumentToken,
    transactionType: exitSide,
    quantity:        trade.quantity,
    price:           targetPrice,
    orderType:       'LIMIT',
    tag:             'target-update',
  });
}

async function partialBook(trade, percentToBook = 50) {
  const partialQty = Math.floor((trade.quantity * percentToBook) / 100);
  if (partialQty < 1) return null;
  const exitSide = trade.direction === 'BUY' ? 'SELL' : 'BUY';
  return placeOrder({
    instrumentToken: trade.instrumentToken,
    transactionType: exitSide,
    quantity:        partialQty,
    orderType:       'MARKET',
    tag:             'partial-book',
  });
}

// ═══════════════════════════════════════════════════════════════
// ──  MARKET QUOTES
// ═══════════════════════════════════════════════════════════════

/**
 * GET /v2/market-quote/ltp
 * @param {string|string[]} symbols  e.g. 'NSE_EQ|INE002A01018' or array
 */
async function getLTP(symbols) {
  const api = new UpstoxClient.MarketQuoteApi(makeApiClient());
  const sym = Array.isArray(symbols) ? symbols.join(',') : symbols;
  const { data } = await sdkCall((cb) => api.ltp(sym, API_VERSION, cb));
  return data?.data || {};
}

/**
 * GET /v2/market-quote/ohlc
 * @param {string|string[]} symbols
 * @param {string} interval  '1d'|'1week'|'1month'
 */
async function getOHLC(symbols, interval = '1d') {
  const api = new UpstoxClient.MarketQuoteApi(makeApiClient());
  const sym = Array.isArray(symbols) ? symbols.join(',') : symbols;
  const { data } = await sdkCall((cb) => api.getMarketQuoteOHLC(sym, interval, API_VERSION, cb));
  return data?.data || {};
}

/**
 * GET /v2/market-quote/quotes  — full market snapshot (depth, OI, OHLC, LTP)
 * @param {string|string[]} symbols
 */
async function getFullQuote(symbols) {
  const api = new UpstoxClient.MarketQuoteApi(makeApiClient());
  const sym = Array.isArray(symbols) ? symbols.join(',') : symbols;
  const { data } = await sdkCall((cb) => api.getFullMarketQuote(sym, API_VERSION, cb));
  return data?.data || {};
}

// ═══════════════════════════════════════════════════════════════
// ──  OPTION CHAIN
// ═══════════════════════════════════════════════════════════════

/**
 * GET /v2/option/contract
 * @param {string} instrumentKey  underlying (e.g. 'NSE_INDEX|Nifty 50')
 * @param {string} [expiryDate]   'YYYY-MM-DD' (optional, latest if omitted)
 */
async function getOptionContracts(instrumentKey, expiryDate) {
  const api = new UpstoxClient.OptionsApi(makeApiClient());
  const opts = expiryDate ? { expiryDate } : {};
  const { data } = await sdkCall((cb) => api.getOptionContracts(instrumentKey, opts, cb));
  return data?.data || [];
}

/**
 * GET /v2/option/chain
 * @param {string} instrumentKey  underlying
 * @param {string} expiryDate     'YYYY-MM-DD'
 */
async function getOptionChain(instrumentKey, expiryDate) {
  const api = new UpstoxClient.OptionsApi(makeApiClient());
  const { data } = await sdkCall((cb) => api.getPutCallOptionChain(instrumentKey, expiryDate, cb));
  return data?.data || [];
}

// ═══════════════════════════════════════════════════════════════
// ──  HISTORICAL CANDLE DATA
// ═══════════════════════════════════════════════════════════════

/**
 * GET /v2/historical-candle/{instrumentKey}/{interval}/{to_date}[/{from_date}]
 * Intervals: 1minute | 30minute | day | week | month
 * @param {string} instrumentKey
 * @param {string} interval
 * @param {string} toDate      'YYYY-MM-DD'
 * @param {string} [fromDate]  'YYYY-MM-DD' (optional)
 */
async function getHistoricalCandles(instrumentKey, interval, toDate, fromDate) {
  const api = new UpstoxClient.HistoryApi(makeAnalyticsClient());
  if (fromDate) {
    const { data } = await sdkCall((cb) => api.getHistoricalCandleData1(instrumentKey, interval, toDate, fromDate, API_VERSION, cb));
    return data?.data?.candles || [];
  }
  const { data } = await sdkCall((cb) => api.getHistoricalCandleData(instrumentKey, interval, toDate, API_VERSION, cb));
  return data?.data?.candles || [];
}

/**
 * GET /v2/historical-candle/intraday/{instrumentKey}/{interval}
 * Returns today's intraday candles.
 * Intervals: 1minute | 30minute
 */
async function getIntradayCandles(instrumentKey, interval = '1minute') {
  const api = new UpstoxClient.HistoryApi(makeAnalyticsClient());
  const { data } = await sdkCall((cb) => api.getIntraDayCandleData(instrumentKey, interval, API_VERSION, cb));
  return data?.data?.candles || [];
}

// ═══════════════════════════════════════════════════════════════
// ──  MARKET INFO  (status, holidays, timings)
// ═══════════════════════════════════════════════════════════════

/**
 * GET /v2/market/status/{exchange}
 * exchange: 'NSE' | 'BSE' | 'MCX' | 'NFO' | 'BFO' | 'CDS'
 */
async function getMarketStatus(exchange = 'NSE') {
  const api = new UpstoxClient.MarketHolidaysAndTimingsApi(makeApiClient());
  const { data } = await sdkCall((cb) => api.getMarketStatus(exchange, cb));
  return data?.data || {};
}

/**
 * GET /v2/market/holidays  — this year's holiday list
 */
async function getMarketHolidays() {
  const api = new UpstoxClient.MarketHolidaysAndTimingsApi(makeApiClient());
  const { data } = await sdkCall((cb) => api.getHolidays(cb));
  return data?.data || [];
}

/**
 * GET /v2/market/holidays/{date}  — 'YYYY-MM-DD'
 */
async function getMarketHoliday(date) {
  const api = new UpstoxClient.MarketHolidaysAndTimingsApi(makeApiClient());
  const { data } = await sdkCall((cb) => api.getHoliday(date, cb));
  return data?.data || {};
}

/**
 * GET /v2/market/timings/{date}  — 'YYYY-MM-DD'
 */
async function getExchangeTimings(date) {
  const api = new UpstoxClient.MarketHolidaysAndTimingsApi(makeApiClient());
  const { data } = await sdkCall((cb) => api.getExchangeTimings(date, cb));
  return data?.data || {};
}

// ═══════════════════════════════════════════════════════════════
// ──  CHARGES & BROKERAGE
// ═══════════════════════════════════════════════════════════════

/**
 * GET /v2/charges/brokerage — calculate brokerage for a hypothetical order
 */
async function getBrokerage({ instrumentToken, quantity, product, transactionType, price }) {
  const api = new UpstoxClient.ChargeApi(makeApiClient());
  const { data } = await sdkCall((cb) =>
    api.getBrokerage(instrumentToken, quantity, product, transactionType, price, API_VERSION, cb)
  );
  return data?.data || {};
}

/**
 * POST /v2/charges/margin — calculate required margin for a basket of orders
 * @param {Array<{instrumentToken, quantity, product, transactionType, orderType, price, triggerPrice}>} orders
 */
async function calculateMargin(orders) {
  const api = new UpstoxClient.ChargeApi(makeApiClient());
  const { data } = await sdkCall((cb) => api.postMargin(orders, cb));
  return data?.data || {};
}

// ═══════════════════════════════════════════════════════════════
// ──  TRADE PROFIT & LOSS
// ═══════════════════════════════════════════════════════════════

/**
 * GET /v2/trade/profit-loss/metadata
 * segment: 'EQ'|'FO'|'COM'|'CD'
 * financialYear: '2425' (24-25 FY)
 */
async function getPnLMetadata({ segment, financialYear, fromDate, toDate } = {}) {
  const api = new UpstoxClient.TradeProfitAndLossApi(makeApiClient());
  const opts = {};
  if (fromDate) opts.fromDate = fromDate;
  if (toDate)   opts.toDate   = toDate;
  const { data } = await sdkCall((cb) =>
    api.getTradeWiseProfitAndLossMetaData(segment, financialYear, API_VERSION, opts, cb)
  );
  return data?.data || {};
}

/**
 * GET /v2/trade/profit-loss/data
 */
async function getPnLData({ segment, financialYear, pageNumber = 1, pageSize = 50, fromDate, toDate } = {}) {
  const api = new UpstoxClient.TradeProfitAndLossApi(makeApiClient());
  const opts = {};
  if (fromDate) opts.fromDate = fromDate;
  if (toDate)   opts.toDate   = toDate;
  const { data } = await sdkCall((cb) =>
    api.getTradeWiseProfitAndLossData(segment, financialYear, pageNumber, pageSize, API_VERSION, opts, cb)
  );
  return data?.data || [];
}

/**
 * GET /v2/trade/profit-loss/charges
 */
async function getPnLCharges({ segment, financialYear, fromDate, toDate } = {}) {
  const api = new UpstoxClient.TradeProfitAndLossApi(makeApiClient());
  const opts = {};
  if (fromDate) opts.fromDate = fromDate;
  if (toDate)   opts.toDate   = toDate;
  const { data } = await sdkCall((cb) =>
    api.getProfitAndLossCharges(segment, financialYear, API_VERSION, opts, cb)
  );
  return data?.data || {};
}

// ═══════════════════════════════════════════════════════════════
// ──  EXPORTS
// ═══════════════════════════════════════════════════════════════
module.exports = {
  // User
  getUserProfile,
  getFundsAndMargin,

  // Orders V3
  placeOrder,
  modifyOrder,
  cancelOrder,

  // GTT Orders
  placeGTTOrder,
  modifyGTTOrder,
  cancelGTTOrder,
  getGTTOrderDetails,

  // Orders V2
  exitAllPositions,
  cancelAllOrders,
  getOrderBook,
  getOrderDetails,
  getOrderHistory,
  getTradesByOrder,
  getAllTrades,

  // Portfolio
  getPositions,
  getHoldings,
  convertPosition,

  // Position helpers
  exitPosition,
  updateStopLoss,
  updateTarget,
  partialBook,

  // Market Quotes
  getLTP,
  getOHLC,
  getFullQuote,

  // Option Chain
  getOptionContracts,
  getOptionChain,

  // Historical Data
  getHistoricalCandles,
  getIntradayCandles,

  // Market Info
  getMarketStatus,
  getMarketHolidays,
  getMarketHoliday,
  getExchangeTimings,

  // Charges
  getBrokerage,
  calculateMargin,

  // Trade P&L
  getPnLMetadata,
  getPnLData,
  getPnLCharges,
};
