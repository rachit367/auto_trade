'use strict';

const config = require('../config/config');
const logger = require('../utils/logger');
const { tradeStateManager } = require('../memory/tradeStateManager');
const { checkRisk } = require('./riskManager');
const { generateTradeKey } = require('../llm/signalParser');
const upstox = require('./upstoxClient');
const instrumentManager = require('./instrumentManager');
const { checkMarketHours } = require('../utils/timeUtils');

// ── Order Fill Confirmation ──────────────────────────────────

/**
 * Polls Upstox for the order status up to MAX_POLLS times.
 * Returns the order object once it reaches a terminal state.
 * @param {string} orderId
 * @returns {{ status: string, averagePrice: number, filledQuantity: number } | null}
 */
async function waitForOrderFill(orderId) {
  if (!orderId) return null;

  const MAX_POLLS = 6;
  const POLL_INTERVAL_MS = 2000; // 2 seconds

  for (let i = 0; i < MAX_POLLS; i++) {
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));

    try {
      const order = await upstox.getOrderDetails(orderId);

      if (!order) continue;

      const status = (order.status || '').toLowerCase();

      // Terminal states
      if (['complete', 'traded', 'filled'].some(s => status.includes(s))) {
        logger.info(`[TradeEngine] ✅ Order ${orderId} FILLED @ ₹${order.average_price || order.price}`);
        return {
          status: 'FILLED',
          averagePrice: parseFloat(order.average_price || order.price || 0),
          filledQuantity: parseInt(order.filled_quantity || order.quantity || 0, 10),
        };
      }

      if (['rejected', 'cancelled', 'canceled'].some(s => status.includes(s))) {
        logger.warn(`[TradeEngine] ❌ Order ${orderId} ${status.toUpperCase()}: ${order.status_message || ''}`);
        return { status: 'REJECTED', averagePrice: 0, filledQuantity: 0 };
      }

      // Still pending — continue polling
      logger.debug(`[TradeEngine] Order ${orderId} status: ${status} (poll ${i + 1}/${MAX_POLLS})`);

    } catch (err) {
      logger.warn(`[TradeEngine] Failed to poll order ${orderId}: ${err.message}`);
    }
  }

  logger.warn(`[TradeEngine] Order ${orderId} did not reach terminal state after ${MAX_POLLS} polls — treating as PENDING`);
  return { status: 'PENDING', averagePrice: 0, filledQuantity: 0 };
}

// ── Main Dispatcher ──────────────────────────────────────────

/**
 * Main dispatcher — routes a signal to the correct handler.
 * @param {object} signal - Validated signal from parseSignal()
 */
async function executeSignal(signal) {
  const tradeKey = generateTradeKey(signal);

  logger.info(`[TradeEngine] Executing action: ${signal.action} | Key: ${tradeKey}`);

  // ── Market hours guard (only for NEW_TRADE) ────────────────
  if (signal.action === 'NEW_TRADE') {
    const { inHours, istTime } = checkMarketHours();
    if (!inHours) {
      logger.warn(`[TradeEngine] ⏰ Market closed (IST: ${istTime.toLocaleTimeString()}). Converting to AMO order.`);
      signal._isAmo = true; // Flag for handleNewTrade to place as AMO
    }
  }

  // Risk gate
  const riskResult = checkRisk(signal, tradeKey);
  if (!riskResult.allowed) {
    logger.warn(`[TradeEngine] ❌ Risk check FAILED: ${riskResult.reason}`);
    return { success: false, reason: riskResult.reason };
  }

  try {
    switch (signal.action) {
      case 'NEW_TRADE':
        return await handleNewTrade(signal, tradeKey);

      case 'EXIT_POSITION':
        return await handleExitPosition(signal, tradeKey, 'EXIT_POSITION');

      case 'EARLY_EXIT':
        return await handleExitPosition(signal, tradeKey, 'EARLY_EXIT');

      case 'UPDATE_STOP_LOSS':
        return await handleUpdateStopLoss(signal, tradeKey);

      case 'UPDATE_TRAILING_SL':
        return await handleUpdateTrailingSL(signal, tradeKey);

      case 'UPDATE_TARGET':
        return await handleUpdateTarget(signal, tradeKey);

      case 'PARTIAL_BOOK':
        return await handlePartialBook(signal, tradeKey);

      case 'CANCEL_PENDING_ORDER':
        return await handleCancelPending(signal);

      default:
        logger.warn(`[TradeEngine] Unhandled action: ${signal.action}`);
        return { success: false, reason: 'Unhandled action' };
    }
  } catch (error) {
    logger.error(`[TradeEngine] Error executing ${signal.action}: ${error.message}`);
    return { success: false, reason: error.message, error };
  }
}

// ── Handlers ──────────────────────────────────────────────────

async function handleNewTrade(signal, tradeKey) {
  // Dynamic lookup from MongoDB
  const inst = await instrumentManager.findInstrument({
    symbol: signal.symbol,
    strike: signal.strike_price,
    type: signal.option_type,
    expiry_date: signal.expiry_date || null,
  });

  if (!inst) {
    throw new Error(`Instrument not found in Master Data for ${signal.symbol}`);
  }

  const instrumentToken = inst.instrument_key;
  const lotSize = inst.lot_size;
  
  // Quantity is determined by: Configured Lots * Master Lot Size
  const quantity = config.TRADE_LOTS * lotSize;

  const orderResult = await upstox.placeOrder({
    instrumentToken,
    transactionType: signal.direction,
    quantity,
    price: signal.entry_price,
    orderType: 'LIMIT',
    isAmo: !!signal._isAmo, // AMO if outside market hours
  });

  // Extract orderId(s) — V3 returns order_ids array
  const orderIds = orderResult?.data?.order_ids || [];
  const orderId  = orderIds[0] || orderResult?.data?.order_id || null;

  // ── Order Fill Confirmation ──────────────────────────────
  let fillResult = null;
  if (orderId) {
    fillResult = await waitForOrderFill(orderId);

    if (fillResult?.status === 'REJECTED') {
      logger.error(`[TradeEngine] ❌ Order REJECTED for ${tradeKey} — NOT saving trade`);
      return { success: false, reason: `Order rejected: ${orderId}`, orderId };
    }
  }

  // Use actual fill price if available, otherwise fall back to signal entry
  const actualEntryPrice = fillResult?.averagePrice || signal.entry_price;
  const actualQuantity   = fillResult?.filledQuantity || quantity;

  // Persist trade state
  const trade = tradeStateManager.addTrade(tradeKey, {
    tradeKey,
    symbol: signal.symbol,
    instrument_type: signal.instrument_type,
    strike_price: signal.strike_price || null,
    option_type: signal.option_type || null,
    direction: signal.direction,
    entry_price: actualEntryPrice,
    stop_loss: signal.stop_loss,
    trailing_sl: signal.trailing_sl,
    targets: signal.targets,
    quantity: actualQuantity,
    instrumentToken,
    orderId,
    orderStatus: fillResult?.status || 'UNKNOWN',
    isAmo: !!signal._isAmo,
  });

  // Place stop loss order if configured
  if (config.ENABLE_STOP_LOSS && signal.stop_loss) {
    try {
      const slResult = await upstox.updateStopLoss(trade, signal.stop_loss);
      tradeStateManager.updateTrade(tradeKey, { slOrderId: slResult?.data?.order_id });
    } catch (err) {
      logger.warn(`[TradeEngine] SL order placement failed: ${err.message}`);
    }
  }

  // Place first target order if configured
  if (config.ENABLE_TARGETS && signal.targets?.length > 0) {
    try {
      const targetResult = await upstox.updateTarget(trade, signal.targets[0]);
      tradeStateManager.updateTrade(tradeKey, { targetOrderId: targetResult?.data?.order_id });
    } catch (err) {
      logger.warn(`[TradeEngine] Target order placement failed: ${err.message}`);
    }
  }

  logger.info(`[TradeEngine] ✅ NEW_TRADE opened → ${tradeKey} | orderId: ${orderId} | fillPrice: ₹${actualEntryPrice} | status: ${fillResult?.status || 'UNKNOWN'}`);

  // Trigger live price feed for the new instrument
  const { subscribeToActiveTrades } = require('./marketDataManager');
  subscribeToActiveTrades();

  return { success: true, tradeKey, orderId, trade };
}

async function handleExitPosition(signal, tradeKey, reason) {
  const trade = tradeStateManager.getTrade(tradeKey);
  if (!trade) {
    logger.warn(`[TradeEngine] No active trade to exit: ${tradeKey}`);
    return { success: false, reason: 'No active trade found' };
  }

  const orderResult = await upstox.exitPosition(trade);

  // Extract orderId(s) — V3 returns order_ids array
  const orderIds = orderResult?.data?.order_ids || [];
  const orderId  = orderIds[0] || orderResult?.data?.order_id || null;

  // ── Correct Exit Pricing ────────────────────────────────
  // Instead of using entry_price (which gives P&L = 0), determine the actual exit price:
  //  1. Poll order fill → use average_price
  //  2. Fall back to live LTP from state
  //  3. Last resort → entry_price (still wrong, but better than crashing)
  let exitPrice = trade.entry_price; // worst-case fallback

  if (orderId) {
    const fillResult = await waitForOrderFill(orderId);
    if (fillResult?.averagePrice > 0) {
      exitPrice = fillResult.averagePrice;
    }
  }

  // If fill price not available, use live LTP
  if (exitPrice === trade.entry_price && trade.liveLTP) {
    exitPrice = trade.liveLTP;
    logger.info(`[TradeEngine] Using live LTP (₹${exitPrice}) as exit price`);
  }

  const closedTrade = await tradeStateManager.closeTrade(tradeKey, exitPrice, reason);

  logger.info(`[TradeEngine] ✅ ${reason} → ${tradeKey} | Exit: ₹${exitPrice} | PnL: ₹${closedTrade?.pnl?.toFixed(2)}`);
  return { success: true, tradeKey, orderId, closedTrade };
}

async function handleUpdateStopLoss(signal, tradeKey) {
  if (!config.ENABLE_STOP_LOSS) {
    return { success: false, reason: 'Stop loss updates are disabled' };
  }

  const trade = tradeStateManager.getTrade(tradeKey);
  if (!trade) return { success: false, reason: 'No active trade found' };

  const result = await upstox.updateStopLoss(trade, signal.stop_loss);
  tradeStateManager.updateTrade(tradeKey, {
    stop_loss: signal.stop_loss,
    slOrderId: result?.data?.order_id,
  });

  logger.info(`[TradeEngine] ✅ SL updated → ${tradeKey} | New SL: ${signal.stop_loss}`);
  return { success: true, tradeKey, newStopLoss: signal.stop_loss };
}

async function handleUpdateTrailingSL(signal, tradeKey) {
  if (!config.ENABLE_TRAILING_SL) {
    return { success: false, reason: 'Trailing SL is disabled' };
  }

  const trade = tradeStateManager.getTrade(tradeKey);
  if (!trade) return { success: false, reason: 'No active trade found' };

  const newSL = signal.trailing_sl;

  const result = await upstox.updateStopLoss(trade, newSL);
  tradeStateManager.updateTrade(tradeKey, {
    trailing_sl: newSL,
    stop_loss: newSL,
    slOrderId: result?.data?.order_id,
  });

  logger.info(`[TradeEngine] ✅ Trailing SL updated → ${tradeKey} | New Trailing SL: ${newSL}`);
  return { success: true, tradeKey, newTrailingSL: newSL };
}

async function handleUpdateTarget(signal, tradeKey) {
  if (!config.ENABLE_TARGETS) {
    return { success: false, reason: 'Target updates are disabled' };
  }

  const trade = tradeStateManager.getTrade(tradeKey);
  if (!trade) return { success: false, reason: 'No active trade found' };

  const newTargets = signal.targets;
  if (!newTargets || newTargets.length === 0) {
    return { success: false, reason: 'No targets provided' };
  }

  const result = await upstox.updateTarget(trade, newTargets[0]);
  tradeStateManager.updateTrade(tradeKey, {
    targets: newTargets,
    targetOrderId: result?.data?.order_id,
  });

  logger.info(`[TradeEngine] ✅ Target updated → ${tradeKey} | Targets: ${newTargets.join(', ')}`);
  return { success: true, tradeKey, newTargets };
}

async function handlePartialBook(signal, tradeKey) {
  const trade = tradeStateManager.getTrade(tradeKey);
  if (!trade) return { success: false, reason: 'No active trade found' };

  const percent = signal.partial_percent || 50;
  const result = await upstox.partialBook(trade, percent);

  if (!result) {
    return { success: false, reason: 'Partial qty resolved to 0' };
  }

  const newQty = trade.quantity - Math.floor((trade.quantity * percent) / 100);
  tradeStateManager.updateTrade(tradeKey, { quantity: newQty });

  logger.info(`[TradeEngine] ✅ PARTIAL_BOOK → ${tradeKey} | Booked ${percent}% | Remaining qty: ${newQty}`);
  return { success: true, tradeKey, bookedPercent: percent };
}

async function handleCancelPending(signal) {
  const pendingOrders = tradeStateManager.getPendingOrders();
  const target = pendingOrders.find(
    (o) => o.symbol === signal.symbol && o.status === 'PENDING'
  );

  if (!target) {
    logger.warn('[TradeEngine] No matching pending order found to cancel');
    return { success: false, reason: 'No matching pending order' };
  }

  await upstox.cancelOrder(target.orderId);
  tradeStateManager.removePendingOrder(target.orderId);

  logger.info(`[TradeEngine] ✅ CANCEL_PENDING_ORDER → orderId: ${target.orderId}`);
  return { success: true, cancelledOrderId: target.orderId };
}

module.exports = { executeSignal, handleExitPosition };
