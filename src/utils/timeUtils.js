'use strict';

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/**
 * Returns the current time as an IST Date object.
 */
function getISTTime() {
  const now = new Date();
  return new Date(now.getTime() + (now.getTimezoneOffset() * 60000) + IST_OFFSET_MS);
}

/**
 * Returns { inHours: boolean, istTime: Date }
 * Market hours: Mon–Fri, 09:15–15:30 IST
 */
function checkMarketHours() {
  const ist = getISTTime();
  const day = ist.getDay();
  if (day === 0 || day === 6) return { inHours: false, istTime: ist };
  const totalMin = ist.getHours() * 60 + ist.getMinutes();
  const inHours = totalMin >= 9 * 60 + 15 && totalMin <= 15 * 60 + 30;
  return { inHours, istTime: ist };
}

/**
 * Returns true if currently within NSE market hours (Mon–Fri, 09:15–15:30 IST).
 */
function isMarketHours() {
  return checkMarketHours().inHours;
}

module.exports = { checkMarketHours, isMarketHours, getISTTime };
