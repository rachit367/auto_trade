'use strict';

const cron = require('node-cron');
const config = require('../config/config');
const logger = require('../utils/logger');
const { fetchLatestMessages, getMessageHistory, drainMessageQueue } = require('../telegram/telegramClient');
const { analyzeTradingSignal } = require('../llm/llmClient');
const { parseSignal } = require('../llm/signalParser');
const { executeSignal, handleExitPosition } = require('../trading/tradeEngine');
const { tradeStateManager } = require('../memory/tradeStateManager');
const { checkLiveHardStop } = require('../trading/riskManager');
const marketData = require('../trading/marketDataManager');

/**
 * cronRunner.js
 * Orchestrates the full signal-to-trade pipeline on a scheduled interval.
 *
 * Pipeline:
 *  1. Drain event-based message queue (instant messages) + poll as fallback
 *  2. Send context to LLM (all new messages in one batch)
 *  3. Parse LLM response — now supports MULTIPLE signals per response
 *  4. Execute EACH signal via trade engine (includes risk gate)
 *  5. Update trade state
 *
 * Improvements:
 *  - Uses event-based queue (drainMessageQueue) for instant processing
 *  - Falls back to polling (fetchLatestMessages) as safety net
 *  - Handles multi-signal LLM responses (array batching)
 *  - Pre-step hard stop check exits all positions if loss limit breached
 */

let isRunning = false; // Guard against overlapping runs

async function runPipeline() {
  if (isRunning) {
    logger.warn('[Cron] Previous run still in progress, skipping this tick.');
    return;
  }

  isRunning = true;
  const runId = Date.now();
  logger.info(`[Cron] ▶ Pipeline run started (runId: ${runId})`);

  try {
    // ── Pre-Step: Live Hard Stop Check ───────────────────────────
    const hardStop = checkLiveHardStop();
    if (hardStop.breach) {
      logger.error(`[Cron] 🚨 LIVE HARD STOP BREACHED! PnL: ₹${hardStop.totalPnL.toFixed(2)} | Limit: ₹${hardStop.limit}`);
      
      const activeTrades = tradeStateManager.getActiveTrades();
      if (activeTrades.length > 0) {
        logger.info(`[Cron] Exiting ${activeTrades.length} positions due to hard stop...`);
        for (const trade of activeTrades) {
          await handleExitPosition({ symbol: trade.symbol }, trade.tradeKey, 'HARD_STOP_LIMIT');
        }
      }
      return;
    }

    // ── Step 1: Collect new messages ──────────────────────────────
    // Priority: event-based queue (instant) → polling (fallback)
    let newMessages = drainMessageQueue();

    // Always poll as a safety net (catches anything the event handler missed)
    const pollResult = await fetchLatestMessages(20);

    // Merge: add poll results that aren't already in the event queue
    if (pollResult.newMessages.length > 0) {
      const eventIds = new Set(newMessages.map(m => m.id));
      for (const msg of pollResult.newMessages) {
        if (!eventIds.has(msg.id)) {
          newMessages.push(msg);
        }
      }
    }

    const allMessages = pollResult.allMessages;

    if (!newMessages || newMessages.length === 0) {
      logger.info('[Cron] No new messages since last fetch. Skipping LLM call.');
      return;
    }

    logger.info(`[Cron] ${newMessages.length} new message(s) to process`);
    newMessages.forEach((m) => logger.debug(`[Telegram Msg] [${m.date}] ${m.text}`));

    // ── Step 2: Send to LLM ───────────────────────────────────────
    const activeTrades = tradeStateManager.getActiveTrades();
    const rawLLMResponse = await analyzeTradingSignal(newMessages, allMessages, activeTrades);

    // ── Step 3: Parse & validate signals (MULTI-SIGNAL SUPPORT) ──
    const parsedSignals = parseSignal(rawLLMResponse);

    if (!parsedSignals || parsedSignals.length === 0) {
      logger.warn('[Cron] Signal parsing returned no valid signals.');
      return;
    }

    // Filter to only actionable signals
    const actionableSignals = parsedSignals.filter(p => p.isActionable);

    if (actionableSignals.length === 0) {
      logger.info('[Cron] All signals are NO_ACTION — nothing to execute.');
      return;
    }

    logger.info(`[Cron] 📦 ${actionableSignals.length} actionable signal(s) detected`);

    // ── Step 4 & 5: Execute EACH signal (multi-signal batching) ──
    for (const { signal } of actionableSignals) {
      logger.info(`[Cron] → Executing: ${signal.action} on ${signal.symbol}`);

      const result = await executeSignal(signal);

      if (result.success) {
        logger.info(`[Cron] ✅ Trade action successful: ${JSON.stringify(result)}`);
      } else {
        logger.warn(`[Cron] ⚠️ Trade action not executed: ${result.reason}`);
      }
    }

    // ── Step 6: Log state snapshot ────────────────────────────────
    const snapshot = tradeStateManager.getSnapshot();
    logger.info(
      `[Cron] State snapshot — activeTrades: ${snapshot.activeTrades.length}, ` +
      `tradesToday: ${snapshot.tradesToday}, realizedPnL: ₹${snapshot.realizedPnL.toFixed(2)}`
    );

  } catch (error) {
    logger.error(`[Cron] Pipeline error (runId: ${runId}): ${error.message}`);
    logger.debug(error.stack);
  } finally {
    isRunning = false;
    logger.info(`[Cron] ◀ Pipeline run finished (runId: ${runId})`);
  }
}

/**
 * Starts the scheduled cron job.
 */
function startCronJobs() {
  const intervalSeconds = config.TELEGRAM_FETCH_INTERVAL || 60;

  // node-cron supports seconds via the 6-field expression
  const cronExpression = `*/${intervalSeconds} * * * * *`;

  // Validate
  if (!cron.validate(cronExpression)) {
    logger.error(`[Cron] Invalid cron expression: ${cronExpression}`);
    process.exit(1);
  }

  logger.info(`[Cron] Scheduling pipeline every ${intervalSeconds} second(s) → "${cronExpression}"`);
  logger.info('[Cron] 📩 Event-based instant processing is also active alongside polling');

  cron.schedule(cronExpression, async () => {
    await runPipeline();
  });

  // Start Live Market Data Feed
  marketData.connect().catch(err => logger.error(`[MarketData] Init failed: ${err.message}`));

  // Run immediately on startup (this also triggers the first fetch with startup recovery)
  logger.info('[Cron] Running pipeline immediately on startup...');
  runPipeline().catch((err) => logger.error(`[Cron] Startup run failed: ${err.message}`));
}

module.exports = { startCronJobs, runPipeline };
