// ──────────────────────────────────────────────────────────
// Utilities — rate limiting, price parsing, logging
// ──────────────────────────────────────────────────────────

/**
 * Sleep for `ms` milliseconds.
 * @param {number} ms
 */
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Parse a Steam price string (e.g. "$0.05" or "$1,234.56") to cents.
 * @param {string} priceStr
 * @returns {number}
 */
export function parsePriceToCents(priceStr) {
  if (!priceStr) return 0;
  const cleaned = priceStr.replace(/[^0-9.]/g, '').replace(/,/g, '');
  const dollars = parseFloat(cleaned);
  return Math.round(dollars * 100);
}

/**
 * Format cents as a dollar string.
 * @param {number} cents
 * @returns {string}
 */
export function formatCents(cents) {
  return `$${(cents / 100).toFixed(2)}`;
}

/**
 * Steam Market fee calculation.
 *
 * sellitem's `price` param = what the SELLER receives (not the listing/buyer price).
 * Steam adds fees on top: Steam fee (5%) + publisher fee (typically 10%).
 * Fees are calculated as floor(receive * pct) with a minimum of 1 cent each.
 *
 *   buyer_price = receive + floor(receive * steam_pct) + floor(receive * pub_pct)
 *
 * @param {number} receiveCents  — what the seller receives
 * @param {number} steamFeePct   — e.g. 0.05
 * @param {number} pubFeePct     — e.g. 0.10
 * @returns {{ receive: number, steamFee: number, pubFee: number, buyerPrice: number }}
 */
export function calculateFees(receiveCents, steamFeePct = 0.05, pubFeePct = 0.10) {
  const steamFee = Math.max(1, Math.floor(receiveCents * steamFeePct));
  const pubFee = Math.max(1, Math.floor(receiveCents * pubFeePct));
  const buyerPrice = receiveCents + steamFee + pubFee;
  return { receive: receiveCents, steamFee, pubFee, buyerPrice };
}

/**
 * Reverse fee calculation: given a desired buyer/listing price,
 * find the receive price that produces it.
 *
 * Iterates downward from buyerPrice - 1 until we find a receive price
 * whose fees sum to exactly match the target buyer price.
 *
 * @param {number} buyerPriceCents — the listing price the buyer should see
 * @param {number} steamFeePct
 * @param {number} pubFeePct
 * @returns {number} receiveCents — pass this to sellitem's `price` param
 */
export function buyerPriceToReceivePrice(buyerPriceCents, steamFeePct = 0.05, pubFeePct = 0.10) {
  for (let receive = buyerPriceCents - 1; receive >= 1; receive--) {
    const { buyerPrice } = calculateFees(receive, steamFeePct, pubFeePct);
    if (buyerPrice === buyerPriceCents) return receive;
    if (buyerPrice < buyerPriceCents) return receive; // closest without exceeding
  }
  return 1;
}

/** ANSI color helpers */
const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
};

/** @param {string} msg */
export const log = {
  info: (msg) => console.log(`${C.cyan}[INFO]${C.reset}  ${msg}`),
  ok: (msg) => console.log(`${C.green}[OK]${C.reset}    ${msg}`),
  warn: (msg) => console.log(`${C.yellow}[WARN]${C.reset}  ${msg}`),
  error: (msg) => console.log(`${C.red}[ERROR]${C.reset} ${msg}`),
  dim: (msg) => console.log(`${C.dim}         ${msg}${C.reset}`),
  header: (msg) =>
    console.log(
      `\n${C.bold}${'═'.repeat(60)}${C.reset}\n` +
      `${C.bold}  ${msg}${C.reset}\n` +
      `${C.bold}${'═'.repeat(60)}${C.reset}\n`
    ),
};

/**
 * Rate-limited wrapper — ensures at least `delayMs` between consecutive calls.
 * @template T
 * @param {() => Promise<T>} fn
 * @param {number} delayMs
 * @returns {Promise<T>}
 */
export function rateLimited(fn, delayMs) {
  let lastCall = 0;
  return async () => {
    const now = Date.now();
    const elapsed = now - lastCall;
    if (elapsed < delayMs) {
      await sleep(delayMs - elapsed);
    }
    lastCall = Date.now();
    return fn();
  };
}
