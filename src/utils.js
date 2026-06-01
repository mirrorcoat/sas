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
