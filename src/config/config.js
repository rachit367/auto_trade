'use strict';

const fs = require('fs');
const path = require('path');
require('dotenv').config();

/**
 * Central configuration store.
 * All env vars flow through here so the rest of the app
 * never reads process.env directly.
 *
 * UPSTOX_MODE = "sandbox" | "live"
 *  sandbox → uses UPSTOX_SANDBOX_* credentials (30-day token, no real money)
 *  live    → uses UPSTOX_LIVE_* credentials (daily OAuth token, real trading)
 *
 * Both modes have SEPARATE API keys, secrets, and tokens because Upstox
 * requires distinct app registrations for sandbox and live.
 *
 * switchMode(mode) switches at runtime without a server restart and
 * persists the new mode to .env so it survives restarts too.
 */

const ENV_FILE_PATH = path.join(__dirname, '..', '..', '.env');

const config = {
  // ── Server ─────────────────────────────────────────────────
  PORT: parseInt(process.env.PORT, 10) || 3000,
  NODE_ENV: process.env.NODE_ENV || 'development',
  MONGODB_URI: process.env.MONGODB_URI || 'mongodb://localhost:27017/alphabot',

  // ── Telegram ───────────────────────────────────────────────
  TELEGRAM_API_ID: parseInt(process.env.TELEGRAM_API_ID, 10),
  TELEGRAM_API_HASH: process.env.TELEGRAM_API_HASH,
  TELEGRAM_PHONE_NUMBER: process.env.TELEGRAM_PHONE_NUMBER,
  TELEGRAM_SESSION_STRING: process.env.TELEGRAM_SESSION_STRING || '',
  TELEGRAM_GROUP_ID: process.env.TELEGRAM_GROUP_ID,
  TELEGRAM_FETCH_INTERVAL: parseInt(process.env.TELEGRAM_FETCH_INTERVAL, 10) || 60,

  // ── LLM ────────────────────────────────────────────────────
  LLM_PROVIDER: (process.env.LLM_PROVIDER || 'openrouter').toLowerCase(),

  OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
  OPENROUTER_MODEL: process.env.OPENROUTER_MODEL || 'openai/gpt-4o',
  OPENROUTER_FALLBACK_MODEL: process.env.OPENROUTER_FALLBACK_MODEL || 'google/gemini-2.5-flash',
  OPENROUTER_BASE_URL: 'https://openrouter.ai/api/v1',

  OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  OPENAI_MODEL: process.env.OPENAI_MODEL || 'gpt-4o',

  // ── Upstox (static) ────────────────────────────────────────
  UPSTOX_BASE_URL: process.env.UPSTOX_BASE_URL || 'https://api.upstox.com',
  UPSTOX_REDIRECT_URI: process.env.UPSTOX_REDIRECT_URI || 'http://localhost:3000/callback',

  // ── Upstox (mode-aware dynamic getters) ────────────────────
  // These read process.env on every access so that switchMode() takes
  // effect immediately without any module reload.

  get UPSTOX_MODE() {
    return (process.env.UPSTOX_MODE || 'sandbox').toLowerCase();
  },

  get UPSTOX_API_KEY() {
    return this.UPSTOX_MODE === 'live'
      ? (process.env.UPSTOX_LIVE_API_KEY || '')
      : (process.env.UPSTOX_SANDBOX_API_KEY || '');
  },

  get UPSTOX_API_SECRET() {
    return this.UPSTOX_MODE === 'live'
      ? (process.env.UPSTOX_LIVE_API_SECRET || '')
      : (process.env.UPSTOX_SANDBOX_API_SECRET || '');
  },

  get UPSTOX_ACCESS_TOKEN() {
    return this.UPSTOX_MODE === 'live'
      ? (process.env.UPSTOX_LIVE_TOKEN || '')
      : (process.env.UPSTOX_SANDBOX_TOKEN || '');
  },

  // Analytics token — separate Upstox Historical Data subscription.
  // Falls back to the trading token if not set.
  get UPSTOX_ANALYTICS_TOKEN() {
    return process.env.UPSTOX_ANALYTICS_TOKEN || this.UPSTOX_ACCESS_TOKEN;
  },

  // ── Trade ──────────────────────────────────────────────────
  TRADE_LOTS: parseInt(process.env.TRADE_LOTS, 10) || 1,
  TRADE_QUANTITY_PER_LOT: parseInt(process.env.TRADE_QUANTITY_PER_LOT, 10) || 50,

  // ── Risk ───────────────────────────────────────────────────
  MAX_TRADES_PER_DAY: parseInt(process.env.MAX_TRADES_PER_DAY, 10) || 5,
  MAX_DAILY_LOSS: parseFloat(process.env.MAX_DAILY_LOSS) || 10000,

  ENABLE_STOP_LOSS: process.env.ENABLE_STOP_LOSS !== 'false',
  ENABLE_TRAILING_SL: process.env.ENABLE_TRAILING_SL !== 'false',
  ENABLE_TARGETS: process.env.ENABLE_TARGETS !== 'false',
};

/**
 * Switch the active Upstox mode at runtime.
 * Updates process.env immediately (takes effect for all subsequent API calls)
 * and persists the change to .env for server restarts.
 *
 * @param {'sandbox'|'live'} newMode
 */
function switchMode(newMode) {
  if (newMode !== 'sandbox' && newMode !== 'live') {
    throw new Error(`Invalid mode "${newMode}". Must be "sandbox" or "live".`);
  }

  process.env.UPSTOX_MODE = newMode;

  try {
    let envContent = fs.readFileSync(ENV_FILE_PATH, 'utf8');
    if (envContent.includes('UPSTOX_MODE=')) {
      envContent = envContent.replace(/^UPSTOX_MODE=.*$/m, `UPSTOX_MODE=${newMode}`);
    } else {
      envContent += `\nUPSTOX_MODE=${newMode}`;
    }
    fs.writeFileSync(ENV_FILE_PATH, envContent, 'utf8');
  } catch (err) {
    // Non-fatal — process.env is already updated so the switch works for
    // this session; it just won't survive a restart if .env write failed.
    const logger = require('../utils/logger');
    logger.warn(`[Config] Could not persist UPSTOX_MODE to .env: ${err.message}`);
  }
}

config.switchMode = switchMode;
module.exports = config;
