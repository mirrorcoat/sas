// ──────────────────────────────────────────────────────────
// Config loader — reads config.json with CLI overrides
// ──────────────────────────────────────────────────────────

import { readFileSync, existsSync } from 'fs';
import { resolve } from 'path';

/** @typedef {object} ResolvedConfig
 * @property {string} steamId
 * @property {string} sessionid
 * @property {string} steamLoginSecure
 * @property {number} priceThreshold       // dollars – skip cards priced above this
 * @property {number} minListingPrice       // dollars – don't list below this
 * @property {'match_lowest'|'undercut'|'instant_sell'} sellStrategy
 * @property {boolean} dryRun
 * @property {number} delayBetweenRequestsMs
 * @property {number} delayBetweenPriceChecksMs
 * @property {number} minRequestGapMs
 * @property {number} maxRetries
 * @property {number} retryBaseDelayMs
 * @property {number} batchSize
 * @property {number} batchPauseMs
 * @property {number} priceCacheTtlMs
 * @property {string} priceCacheFile
 * @property {string[]} skipCardNames       // partial match (case-insensitive)
 * @property {number[]} skipAppIds
 */

const DEFAULTS = {
  priceThreshold: 0.50,
  minListingPrice: 0.03,

  // "match_lowest"  — list at the current lowest ask (join front of queue)
  // "undercut"      — list 1¢ below the lowest ask (become the cheapest)
  // "instant_sell"  — list at the highest buy order (immediate sale)
  sellStrategy: 'match_lowest',

  dryRun: false,

  // Rate limiting — Steam is aggressive, these are safe defaults
  delayBetweenRequestsMs: 10_000,    // gap between sellItem calls
  delayBetweenPriceChecksMs: 8_000,  // gap between market price lookups
  minRequestGapMs: 5_000,            // absolute minimum between ANY request
  maxRetries: 2,                     // retries on 429 before giving up
  retryBaseDelayMs: 60_000,          // base backoff delay (60s → 120s → 240s…)
  batchSize: 20,                     // pause for a breather every N listings
  batchPauseMs: 60_000,              // how long to pause between batches (60s)
  priceCacheTtlMs: 300_000,          // reuse market price lookups for 5 minutes
  priceCacheFile: '.steam-market-price-cache.json',

  skipCardNames: [],
  skipAppIds: [],
};

/**
 * Load and merge config from config.json + CLI flags.
 * @returns {ResolvedConfig}
 */
export function loadConfig() {
  const configPath = resolve('config.json');

  if (!existsSync(configPath)) {
    console.error(
      'ERROR: config.json not found.\n' +
      'Copy config.json.example → config.json and fill in your details.\n'
    );
    process.exit(1);
  }

  let raw;
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf-8'));
  } catch (e) {
    console.error(`ERROR: Failed to parse config.json: ${e.message}`);
    process.exit(1);
  }

  // Validate required fields
  const required = ['steamId', 'sessionid', 'steamLoginSecure'];
  for (const field of required) {
    if (!raw[field] || raw[field].startsWith('YOUR_')) {
      console.error(`ERROR: "${field}" must be set in config.json`);
      process.exit(1);
    }
  }

  // Parse CLI overrides
  const args = process.argv.slice(2);
  let cliDryRun = false;
  let cliThreshold = null;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dry-run') cliDryRun = true;
    if (args[i] === '--threshold' && args[i + 1]) {
      cliThreshold = parseFloat(args[i + 1]);
      i++;
    }
  }

  return {
    ...DEFAULTS,
    ...raw,
    ...(cliDryRun && { dryRun: true }),
    ...(cliThreshold !== null && !isNaN(cliThreshold) && { priceThreshold: cliThreshold }),
  };
}
