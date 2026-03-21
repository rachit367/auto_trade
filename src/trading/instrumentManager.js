'use strict';

const axios = require('axios');
const zlib = require('zlib');
const mongoose = require('mongoose');
const config = require('../config/config');
const logger = require('../utils/logger');

/**
 * instrumentManager.js
 * Manages the master instrument database using Mongoose.
 * Syncs daily with Upstox JSON master files.
 */

const NSE_MASTER_URL = 'https://assets.upstox.com/market-quote/instruments/exchange/NSE.json.gz';

// ── Schema Definition ─────────────────────────────────────────

const InstrumentSchema = new mongoose.Schema({
  instrument_key: { type: String, required: true, unique: true, index: true },
  exchange: String,
  symbol: { type: String, index: true },
  trading_symbol: { type: String, index: true },
  name: String,
  last_price: Number,
  expiry: Date,
  strike_price: { type: Number, index: true },
  tick_size: Number,
  lot_size: Number,
  instrument_type: String,
  option_type: { type: String, index: true },
  asset: String,
  underlying_symbol: String,
  underlying_key: String,
}, { 
  timestamps: true,
  strict: false // Allow extra fields from Upstox if they add any
});

const Instrument = mongoose.models.Instrument || mongoose.model('Instrument', InstrumentSchema);

/**
 * Connects to MongoDB using Mongoose.
 */
async function connectDB() {
  if (mongoose.connection.readyState >= 1) return;

  try {
    await mongoose.connect(config.MONGODB_URI, {
      serverSelectionTimeoutMS: 5000,
      socketTimeoutMS: 45000,
    });
    logger.info('[InstrumentManager] Connected to MongoDB via Mongoose');
  } catch (err) {
    logger.error(`[InstrumentManager] Mongoose connection failed: ${err.message}`);
    throw err;
  }
}

/**
 * Downloads and syncs master data from Upstox.
 */
async function syncMasterData() {
  try {
    await connectDB();

    logger.info(`[InstrumentManager] Starting sync from ${NSE_MASTER_URL}...`);

    const response = await axios({
      method: 'get',
      url: NSE_MASTER_URL,
      responseType: 'arraybuffer',
    });

    const decompressed = zlib.gunzipSync(response.data);
    const instruments = JSON.parse(decompressed.toString());

    logger.info(`[InstrumentManager] Downloaded ${instruments.length} instruments. Syncing to MongoDB...`);

    // We use bulkWrite for high-speed upserts
    const operations = instruments.map((inst) => ({
      updateOne: {
        filter: { instrument_key: inst.instrument_key },
        update: { $set: inst },
        upsert: true,
      },
    }));

    const chunkSize = 2000;
    for (let i = 0; i < operations.length; i += chunkSize) {
      const chunk = operations.slice(i, i + chunkSize);
      await Instrument.bulkWrite(chunk);
      logger.debug(`[InstrumentManager] Synced chunk ${Math.floor(i/chunkSize) + 1}/${Math.ceil(operations.length/chunkSize)}`);
    }

    logger.info(`[InstrumentManager] Sync successful. Total records stored: ${instruments.length}`);
  } catch (err) {
    logger.error(`[InstrumentManager] Sync failed: ${err.message}`);
    throw err;
  }
}

// ── Symbol Alias Normalization ─────────────────────────────────

const SYMBOL_ALIASES = {
  // ── Index aliases ──────────────────────────────────────────
  'BNF': 'BANKNIFTY',
  'BANK NIFTY': 'BANKNIFTY',
  'BANKNF': 'BANKNIFTY',
  'NIFTY BANK': 'BANKNIFTY',
  'FIN NIFTY': 'FINNIFTY',
  'FINNIF': 'FINNIFTY',
  'NIFTY FIN': 'FINNIFTY',
  'NIFTY FINANCIAL': 'FINNIFTY',
  'MIDCAP': 'MIDCPNIFTY',
  'MIDCAP NIFTY': 'MIDCPNIFTY',
  'MID CAP': 'MIDCPNIFTY',
  'NIFTY MIDCAP': 'MIDCPNIFTY',
  'NIFTY50': 'NIFTY',
  'NIFTY 50': 'NIFTY',
  'CNX NIFTY': 'NIFTY',
  'SENSEX30': 'SENSEX',
  'BSE SENSEX': 'SENSEX',

  // ── Common stock informal names ────────────────────────────
  'RELIANCE INDUSTRIES': 'RELIANCE',
  'HDFC BANK': 'HDFCBANK',
  'HDFC': 'HDFCBANK',
  'ICICI BANK': 'ICICIBANK',
  'ICICI': 'ICICIBANK',
  'SBI': 'SBIN',
  'STATE BANK': 'SBIN',
  'STATE BANK OF INDIA': 'SBIN',
  'TATA MOTORS': 'TATAMOTORS',
  'TATA STEEL': 'TATASTEEL',
  'INFOSYS': 'INFY',
  'WIPRO LTD': 'WIPRO',
  'AXIS BANK': 'AXISBANK',
  'KOTAK BANK': 'KOTAKBANK',
  'KOTAK MAHINDRA': 'KOTAKBANK',
  'BAJAJ FINANCE': 'BAJFINANCE',
  'BAJAJ FIN': 'BAJFINANCE',
  'ADANI ENTERPRISES': 'ADANIENT',
  'ADANI ENT': 'ADANIENT',
  'ADANI PORTS': 'ADANIPORTS',
  'BHARTI AIRTEL': 'BHARTIARTL',
  'AIRTEL': 'BHARTIARTL',
  'MARUTI SUZUKI': 'MARUTI',
  'MARUTI SUZUKI INDIA': 'MARUTI',
  'HCL TECH': 'HCLTECH',
  'HCL TECHNOLOGIES': 'HCLTECH',
  'OIL AND NATURAL GAS': 'ONGC',
  'NTPC LTD': 'NTPC',
  'POWER GRID': 'POWERGRID',
  'SUN PHARMA': 'SUNPHARMA',
  'SUN PHARMACEUTICAL': 'SUNPHARMA',
  'TATA CONSULTANCY': 'TCS',
  'TATA CONSULTANCY SERVICES': 'TCS',
  'ULTRA TECH': 'ULTRACEMCO',
  'ULTRATECH CEMENT': 'ULTRACEMCO',
  'ASIAN PAINTS': 'ASIANPAINT',
  'HERO MOTOCORP': 'HEROMOTOCO',
  'HERO MOTO': 'HEROMOTOCO',
  'INDUSIND BANK': 'INDUSINDBK',
  'INDUSIND': 'INDUSINDBK',
  'JSPL': 'JINDALSTEL',
  'JINDAL STEEL': 'JINDALSTEL',
  'L&T': 'LT',
  'LARSEN': 'LT',
  'LARSEN AND TOUBRO': 'LT',
  'M&M': 'M&M',
  'MAHINDRA': 'M&M',
  'MAHINDRA AND MAHINDRA': 'M&M',
  'NIFTY IT': 'NIFTYIT',
  'TATA POWER': 'TATAPOWER',
  'ZOMATO LTD': 'ZOMATO',
  'PAYTM': 'PAYTM',
  'ONE97': 'PAYTM',
};

function normalizeSymbol(raw) {
  const up = (raw || '').toUpperCase().trim();
  return SYMBOL_ALIASES[up] || up;
}

/**
 * Dynamic lookup for an instrument.
 * Supports expiry-aware matching: if expiry_date is provided, picks the contract
 * with the closest expiry to that date. Otherwise returns nearest upcoming expiry.
 *
 * @param {object} query
 * @param {string} [query.trading_symbol]  - Exact Upstox trading symbol (highest priority)
 * @param {string} [query.symbol]          - Index/underlying symbol (may be an alias)
 * @param {number} [query.strike]          - Strike price
 * @param {string} [query.type]            - CE | PE
 * @param {string} [query.expiry_date]     - Target expiry date YYYY-MM-DD (optional)
 */
async function findInstrument(query) {
  await connectDB();

  // ── 1. Exact trading_symbol lookup ──────────────────────────
  if (query.trading_symbol) {
    const inst = await Instrument.findOne({
      trading_symbol: query.trading_symbol.toUpperCase(),
    }).lean();
    if (inst) return inst;
  }

  // ── 2. Symbol + strike + option_type, expiry-aware ──────────
  const rawSymbol = query.symbol || '';
  const symbol = normalizeSymbol(rawSymbol);

  if (!symbol) {
    logger.warn(`[InstrumentManager] No symbol provided in query: ${JSON.stringify(query)}`);
    return null;
  }

  const now = new Date();

  const mongoQuery = {
    $or: [{ symbol: symbol }, { underlying_symbol: symbol }],
    expiry: { $gte: now },
  };

  if (query.strike) mongoQuery.strike_price = Number(query.strike);
  if (query.type) mongoQuery.option_type = query.type.toUpperCase();

  // Fetch all matching candidates with upcoming expiries, sorted nearest first
  const candidates = await Instrument.find(mongoQuery)
    .sort({ expiry: 1 })
    .lean();

  if (candidates.length === 0) {
    logger.warn(`[InstrumentManager] ❌ No candidates found for ${symbol} ${query.strike || ''} ${query.type || ''}`);
    return _fuzzyFallback(symbol);
  }

  // ── 3. Expiry date matching ──────────────────────────────────
  if (query.expiry_date) {
    const target = new Date(query.expiry_date);
    if (!isNaN(target.getTime())) {
      // Pick the candidate whose expiry is closest to the target date
      const scored = candidates.map(c => ({
        inst: c,
        diff: Math.abs(new Date(c.expiry).getTime() - target.getTime()),
      }));
      scored.sort((a, b) => a.diff - b.diff);
      const best = scored[0].inst;
      logger.info(
        `[InstrumentManager] ✅ Expiry-matched: ${best.trading_symbol} ` +
        `(target: ${query.expiry_date}, matched: ${new Date(best.expiry).toISOString().slice(0, 10)})`
      );
      return best;
    }
  }

  // ── 4. Default: nearest upcoming expiry ─────────────────────
  const nearest = candidates[0];
  logger.info(
    `[InstrumentManager] ✅ Nearest-expiry match: ${nearest.trading_symbol} ` +
    `(expiry: ${new Date(nearest.expiry).toISOString().slice(0, 10)})`
  );
  return nearest;
}

/**
 * Fuzzy fallback — logs similar symbols so engineers can debug mismatches.
 */
async function _fuzzyFallback(symbol) {
  try {
    const candidates = await Instrument.find(
      { symbol: { $regex: `^${symbol.substring(0, 3)}`, $options: 'i' } },
      { symbol: 1, trading_symbol: 1, _id: 0 }
    ).limit(100).lean();

    if (candidates.length === 0) {
      logger.warn(`[InstrumentManager] No similar symbols found for "${symbol}"`);
      return null;
    }

    const uniqueSymbols = [...new Set(candidates.map(c => c.symbol))];
    const scored = uniqueSymbols.map(sym => ({
      symbol: sym,
      distance: levenshtein(symbol, sym),
    })).sort((a, b) => a.distance - b.distance);

    logger.warn(
      `[InstrumentManager] ❌ Symbol "${symbol}" not found. ` +
      `Did you mean: ${scored.slice(0, 5).map(s => s.symbol).join(', ')}?`
    );
  } catch (err) {
    logger.warn(`[InstrumentManager] Fuzzy search failed: ${err.message}`);
  }
  return null;
}

/**
 * Levenshtein distance between two strings (for fuzzy matching).
 */
function levenshtein(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i-1] === b[j-1]
        ? dp[i-1][j-1]
        : 1 + Math.min(dp[i-1][j], dp[i][j-1], dp[i-1][j-1]);
    }
  }
  return dp[m][n];
}

/**
 * Returns the lot size for a specific instrument.
 */
async function getLotSize(query) {
  const instrument = await findInstrument(query);
  return instrument ? instrument.lot_size : null;
}

module.exports = {
  syncMasterData,
  findInstrument,
  getLotSize,
  connectDB,
  Instrument, // Export model for other uses
};
