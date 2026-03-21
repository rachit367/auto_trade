'use strict';

const EventEmitter = require('events');

/**
 * Singleton event bus for internal pub/sub across modules.
 *
 * Events emitted:
 *   'ltp'      — throttled live price tick  { trades: TradeObject[] }
 *   'snapshot' — full state after any trade change  { activeTrades, ... }
 */
const eventBus = new EventEmitter();
eventBus.setMaxListeners(50); // allow many SSE clients

module.exports = eventBus;
