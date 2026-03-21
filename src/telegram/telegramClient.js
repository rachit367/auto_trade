'use strict';

/**
 * telegramClient.js
 *
 * Connects to a Telegram group via MTProto and provides two modes:
 *
 *  1. EVENT-BASED (primary) — uses addEventHandler() for near-instant (<1s)
 *     message processing. New messages are pushed into a queue.
 *
 *  2. POLLING (fallback)   — fetchLatestMessages() can still be called
 *     manually or from cronRunner as a safety net.
 *
 * On FIRST startup:
 *   - Fetches messages from the last STARTUP_LOOKBACK_MINUTES (default: 15)
 *   - Processes them normally (recovers signals missed during downtime)
 */

const { TelegramClient } = require('telegram');
const { StringSession }  = require('telegram/sessions');
const { NewMessage }      = require('telegram/events');
const input  = require('input');
const config = require('../config/config');
const logger = require('../utils/logger');

let client = null;
let messageHistory = [];
const MAX_HISTORY   = 50;
const processedMsgMap = new Map();
let isFirstFetch = true;

/** How far back (in minutes) to look on first startup */
const STARTUP_LOOKBACK_MINUTES = 15;

/** Queue for event-based messages (consumed by cronRunner) */
const messageQueue = [];

// ── Event handler callback registry ──────────────────────────
/** @type {((msg: object) => void) | null} */
let onNewMessageCallback = null;

/**
 * Registers a callback that fires for every new message received
 * via the real-time event handler.
 * @param {(msg: {id, text, date, sender}) => void} cb
 */
function onNewMessage(cb) {
  onNewMessageCallback = cb;
}

/**
 * Returns and drains all queued messages received via events.
 * @returns {Array<{id, text, date, sender}>}
 */
function drainMessageQueue() {
  const msgs = [...messageQueue];
  messageQueue.length = 0;
  return msgs;
}

// ── Connection ───────────────────────────────────────────────

/**
 * Initializes and connects the Telegram client.
 * If no session string is stored, performs interactive login.
 * Also registers the real-time NewMessage event handler.
 */
async function connectTelegram() {
  if (client && client.connected) {
    return client;
  }

  const session = new StringSession(config.TELEGRAM_SESSION_STRING);

  client = new TelegramClient(session, config.TELEGRAM_API_ID, config.TELEGRAM_API_HASH, {
    connectionRetries: 5,
    useWSS: false,
  });

  await client.start({
    phoneNumber: async () => config.TELEGRAM_PHONE_NUMBER || await input.text('Enter your phone number (with country code): '),
    password:    async () => await input.text('Enter your 2FA password (if any): '),
    phoneCode:   async () => await input.text('Enter the code you received: '),
    onError:     (err) => logger.error(`[Telegram] Auth error: ${err.message}`),
  });

  logger.info('[Telegram] Connected successfully.');

  // Print the session string on first login so user can save it in .env
  const sessionString = client.session.save();
  if (sessionString && !config.TELEGRAM_SESSION_STRING) {
    logger.info(`[Telegram] ⚠️  Save this session string in your .env:\nTELEGRAM_SESSION_STRING=${sessionString}`);
  }

  // ── Register real-time event handler ──────────────────────
  registerEventHandler();

  return client;
}

/**
 * Sets up the NewMessage event handler for instant processing.
 * Messages from the target group are pushed into the messageQueue
 * and optionally dispatched to the registered callback.
 */
function registerEventHandler() {
  if (!client) return;

  const groupId = config.TELEGRAM_GROUP_ID;

  client.addEventHandler(async (event) => {
    const message = event.message;
    if (!message || !message.message || !message.message.trim()) return;

    // Only process messages from the target group
    const chatId = message.peerId?.channelId?.toString()
      || message.peerId?.chatId?.toString()
      || message.chatId?.toString()
      || '';
    
    // Compare with configured group ID (strip leading minus signs for comparison)
    const normalizedGroupId = groupId.replace(/^-+/, '');
    const normalizedChatId  = chatId.replace(/^-+/, '');

    if (normalizedChatId !== normalizedGroupId && `-100${normalizedChatId}` !== groupId && chatId !== groupId) {
      return; // Not from our target group
    }

    // Deduplicate
    if (processedMsgMap.has(message.id)) return;
    processedMsgMap.set(message.id, true);

    const parsed = {
      id:     message.id,
      text:   message.message.trim(),
      date:   new Date(message.date * 1000).toISOString(),
      sender: message.senderId ? message.senderId.toString() : 'unknown',
    };

    // Add to queue and history
    messageQueue.push(parsed);
    messageHistory = [...messageHistory, parsed].slice(-MAX_HISTORY);

    logger.info(`[Telegram] 📩 Live message received: "${parsed.text.substring(0, 60)}..."`);

    // Fire registered callback if any
    if (onNewMessageCallback) {
      try {
        onNewMessageCallback(parsed);
      } catch (err) {
        logger.error(`[Telegram] Callback error: ${err.message}`);
      }
    }
  }, new NewMessage({}));

  logger.info('[Telegram] ✅ Real-time event handler registered — instant message processing enabled');
}

// ── Fetching (polling fallback + startup recovery) ────────────

/**
 * Fetches the last N messages from the configured Telegram group.
 *
 * On FIRST startup: processes messages from the last STARTUP_LOOKBACK_MINUTES
 * instead of skipping all. This recovers signals missed during downtime.
 *
 * @param {number} limit - Number of messages to fetch (default: 20)
 * @returns {{ newMessages: Array, allMessages: Array }}
 */
async function fetchLatestMessages(limit = 20) {
  try {
    const tgClient = await connectTelegram();
    const entity   = await tgClient.getEntity(config.TELEGRAM_GROUP_ID);
    const messages = await tgClient.getMessages(entity, { limit });

    const parsed = messages
      .filter((m) => m.message && m.message.trim())
      .map((m) => ({
        id:     m.id,
        text:   m.message.trim(),
        date:   new Date(m.date * 1000).toISOString(),
        sender: m.senderId ? m.senderId.toString() : 'unknown',
      }))
      .reverse(); // oldest first

    if (isFirstFetch) {
      isFirstFetch = false;

      // ── Startup Recovery ───────────────────────────────────
      // Instead of skipping ALL old messages, process messages
      // from the last N minutes to recover signals missed while down.
      const lookbackMs = STARTUP_LOOKBACK_MINUTES * 60 * 1000;
      const cutoffTime = new Date(Date.now() - lookbackMs);

      const recentMessages = parsed.filter((m) => new Date(m.date) >= cutoffTime);

      // Mark all fetched messages as processed (including older ones)
      parsed.forEach((m) => processedMsgMap.set(m.id, true));
      messageHistory = parsed.slice(-MAX_HISTORY);

      if (recentMessages.length > 0) {
        logger.info(`[Telegram] 🔄 Startup recovery: found ${recentMessages.length} messages from last ${STARTUP_LOOKBACK_MINUTES} minutes — processing them`);
        return {
          newMessages: recentMessages,
          allMessages: messageHistory,
        };
      }

      logger.info(`[Telegram] Initial fetch: ${parsed.length} messages loaded. No recent signals within ${STARTUP_LOOKBACK_MINUTES}min lookback.`);
      return {
        newMessages: [],
        allMessages: messageHistory,
      };
    }

    // ── Subsequent fetches ─────────────────────────────────────
    const newMessages = parsed.filter((m) => !processedMsgMap.has(m.id));
    newMessages.forEach((m) => processedMsgMap.set(m.id, true));

    // Prevent memory leak
    if (processedMsgMap.size > 1000) {
      const keysToDelete = Array.from(processedMsgMap.keys()).slice(0, 100);
      keysToDelete.forEach((key) => processedMsgMap.delete(key));
    }

    messageHistory = [...messageHistory, ...newMessages].slice(-MAX_HISTORY);

    logger.info(`[Telegram] Fetched ${parsed.length} messages, ${newMessages.length} are new.`);

    return {
      newMessages,
      allMessages: messageHistory,
    };
  } catch (error) {
    logger.error(`[Telegram] Failed to fetch messages: ${error.message}`);
    throw error;
  }
}

/**
 * Returns the current in-memory message history.
 */
function getMessageHistory() {
  return messageHistory;
}

/**
 * Gracefully disconnects the Telegram client.
 */
async function disconnectTelegram() {
  if (client && client.connected) {
    await client.disconnect();
    logger.info('[Telegram] Disconnected.');
  }
}

module.exports = {
  connectTelegram,
  fetchLatestMessages,
  getMessageHistory,
  disconnectTelegram,
  onNewMessage,
  drainMessageQueue,
};
