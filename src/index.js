#!/usr/bin/env node
// ──────────────────────────────────────────────────────────
//  Steam Auto-Seller — list trading cards at the lowest price
// ──────────────────────────────────────────────────────────

import { loadConfig } from './config.js';
import { SteamClient } from './steam-client.js';
import { sleep, parsePriceToCents, formatCents, log, buyerPriceToReceivePrice, calculateFees } from './utils.js';
import { createInterface } from 'readline';

// ── CLI mode detection ──────────────────────────────────

const MODES = {
  SELL: 'sell',
  CANCEL_ALL: 'cancel-all',
  CANCEL_CARDS: 'cancel-cards',
  CANCEL_AND_RELIST: 'cancel-and-relist',
};

function detectMode(args) {
  if (args.includes('--cancel-and-relist')) return MODES.CANCEL_AND_RELIST;
  if (args.includes('--cancel-all'))        return MODES.CANCEL_ALL;
  if (args.includes('--cancel-cards'))      return MODES.CANCEL_CARDS;
  return MODES.SELL;
}

// ── Card extraction ─────────────────────────────────────

function extractAllTradingCards(assets, descriptions) {
  const descMap = new Map();
  for (const d of descriptions) {
    descMap.set(`${d.classid}_${d.instanceid || '0'}`, d);
  }

  const cards = [];
  for (const asset of assets) {
    const key = `${asset.classid}_${asset.instanceid || '0'}`;
    const desc = descMap.get(key);
    if (!desc) continue;
    if (desc.marketable !== 1) continue;
    const type = (desc.type || '').toLowerCase();
    if (!type.includes('trading card')) continue;

    cards.push({
      assetId: asset.assetid,
      appId: desc.appid || asset.appid,
      marketHashName: desc.market_hash_name,
      name: desc.name,
      type: desc.type,
      isFoil: type.includes('foil'),
    });
  }
  return cards;
}

// ── Prompt helper ───────────────────────────────────────

function askConfirm(question) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.toLowerCase().startsWith('y'));
    });
  });
}

// ── ANSI helpers ────────────────────────────────────────

const C = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', cyan: '\x1b[36m',
};

// ══════════════════════════════════════════════════════════
//  CANCEL MODE
// ══════════════════════════════════════════════════════════

async function runCancel(client, cfg, filter) {
  // filter: 'all' | 'cards'
  log.header(`Fetching Your Market Listings`);

  let listings;
  try {
    listings = await client.getMyListings();
  } catch (e) {
    log.error(`Failed to fetch listings: ${e.message}`);
    log.dim('Make sure your cookies are valid.');
    process.exit(1);
  }

  log.info(`Total active listings: ${listings.length}`);

  if (listings.length === 0) {
    log.warn('No active listings found.');
    return [];
  }

  // Filter if needed
  let target = listings;
  if (filter === 'cards') {
    target = listings.filter((l) => {
      const type = (l.type || '').toLowerCase();
      return type.includes('trading card');
    });
    log.info(`Trading card listings:  ${target.length}`);

    if (target.length === 0) {
      log.warn('No trading card listings to cancel.');
      return [];
    }
  }

  // Show what we'll cancel
  const totalValue = target.reduce((a, l) => a + l.priceCents, 0);
  log.info(`Listings to cancel:     ${target.length}`);
  log.info(`Total listing value:    ${formatCents(totalValue)}`);

  // Show a sample
  const sample = target.slice(0, 10);
  console.log();
  for (const l of sample) {
    console.log(
      `  ${C.dim}${l.listingId}${C.reset}  ` +
      `${formatCents(l.priceCents).padStart(7)}  ` +
      `${l.isFoil ? '⭐ ' : ''}${l.name}`
    );
  }
  if (target.length > 10) {
    console.log(`  ${C.dim}… and ${target.length - 10} more${C.reset}`);
  }

  if (cfg.dryRun) {
    log.header('Dry Run — no listings were cancelled');
    log.info('Remove --dry-run or set "dryRun": false to actually cancel.');
    return target;
  }

  console.log();
  const confirmed = await askConfirm(
    `Cancel ${target.length} listings worth ${formatCents(totalValue)}? [y/N] `
  );

  if (!confirmed) {
    log.info('Aborted. No listings cancelled.');
    return [];
  }

  // Cancel them all
  log.header('Cancelling Listings');

  let cancelled = 0;
  let failed = 0;
  const batchSize = cfg.batchSize ?? 20;
  const batchPauseMs = cfg.batchPauseMs ?? 60_000;

  for (let i = 0; i < target.length; i++) {
    const { listingId, name, priceCents } = target[i];

    // Batch pause
    if (i > 0 && i % batchSize === 0) {
      log.warn(
        `Batch of ${batchSize} done. Pausing ${(batchPauseMs / 1000).toFixed(0)}s ` +
        `(${cancelled} cancelled so far)…`
      );
      await sleep(batchPauseMs);
    }

    if (i > 0) {
      await sleep(cfg.delayBetweenRequestsMs);
    }

    const tag = `[${i + 1}/${target.length}]`;

    try {
      const result = await client.cancelListing(listingId);

      if (result.success) {
        log.ok(`${tag} Cancelled "${name}" (${formatCents(priceCents)})`);
        cancelled++;
      } else {
        log.error(`${tag} FAILED "${name}": ${result.message || JSON.stringify(result)}`);
        failed++;
      }
    } catch (e) {
      log.error(`${tag} ERROR "${name}": ${e.message}`);
      failed++;

      if (e.message.includes('401') || e.message.includes('403')) {
        log.error('Authentication error — cookies may have expired.');
        break;
      }

      if (e.message.includes('429')) {
        log.warn('Rate limit hit. Pausing 120s before continuing…');
        await sleep(120_000);
      }
    }
  }

  log.header('Cancel Complete');
  console.log(`  Cancelled: ${cancelled}`);
  console.log(`  Failed:    ${failed}`);

  if (failed > 0) {
    log.dim('Some cancellations failed. Re-run to retry.');
  }

  return target;
}

// ══════════════════════════════════════════════════════════
//  SELL MODE
// ══════════════════════════════════════════════════════════

async function runSell(client, cfg) {
  const thresholdCents = Math.round(cfg.priceThreshold * 100);
  const minCents = Math.round(cfg.minListingPrice * 100);
  const strategy = cfg.sellStrategy || 'match_lowest';

  const strategyLabel = {
    match_lowest: 'match lowest ask',
    undercut: 'undercut lowest ask by 1¢',
    instant_sell: 'sell at highest buy order (instant)',
  };

  log.header('Steam Auto-Seller — Sell Mode');
  log.info(`Price threshold:  ${formatCents(thresholdCents)} (skip cards above this)`);
  log.info(`Min listing price: ${formatCents(minCents)}`);
  log.info(`Sell strategy:     ${strategyLabel[strategy] || strategy}`);
  log.info(`Price cache TTL:   ${(cfg.priceCacheTtlMs / 1000).toFixed(0)}s`);
  log.info(`Dry run:           ${cfg.dryRun ? 'YES (no actual listings)' : 'NO — will list items!'}`);
  if (cfg.skipCardNames?.length) {
    log.info(`Skip names:        ${cfg.skipCardNames.join(', ')}`);
  }

  // ── Step 1: Fetch inventory ───────────────────────────
  log.header('Step 1: Fetching Inventory');
  let inventory;
  try {
    inventory = await client.getFullInventory();
  } catch (e) {
    log.error(`Failed to fetch inventory: ${e.message}`);
    log.dim('Make sure your steamId and cookies are correct.');
    log.dim('Your inventory privacy must be set to Public or Friends Only.');
    process.exit(1);
  }

  log.info(`Total items in inventory (context 6): ${inventory.assets.length}`);

  const allCards = extractAllTradingCards(inventory.assets, inventory.descriptions);
  log.info(`Marketable trading cards found:        ${allCards.length}`);

  if (allCards.length === 0) {
    log.warn('No trading cards found. Nothing to do!');
    process.exit(0);
  }

  // Group by market name — one price lookup per unique card type
  const priceGroups = new Map();
  for (const card of allCards) {
    if (!priceGroups.has(card.marketHashName)) {
      priceGroups.set(card.marketHashName, {
        ...card,
        count: 0,
        assetIds: [],
      });
    }
    const g = priceGroups.get(card.marketHashName);
    g.count++;
    g.assetIds.push(card.assetId);
  }

  log.info(`Unique card types to price-check:      ${priceGroups.size}`);

  // ── Step 2: Check real market order book ──────────────
  log.header('Step 2: Checking Market Order Book');

  const toSell = [];    // { marketHashName, assetId, buyerPriceCents, receiveCents }
  const toSkip = [];    // { marketHashName, reason }
  const noPrice = [];   // cards without price data

  let idx = 0;
  for (const [name, group] of priceGroups) {
    idx++;

    // Check skip list
    if (cfg.skipAppIds?.includes(Number(group.appId))) {
      toSkip.push({ marketHashName: name, reason: `appId ${group.appId} in skip list` });
      continue;
    }
    const skipMatch = cfg.skipCardNames?.find((s) =>
      name.toLowerCase().includes(s.toLowerCase())
    );
    if (skipMatch) {
      toSkip.push({ marketHashName: name, reason: `matches skip "${skipMatch}"` });
      continue;
    }

    const cachedMarketData = client.getCachedMarketData?.(name);

    if (idx > 1 && !cachedMarketData) {
      await sleep(cfg.delayBetweenPriceChecksMs);
    }

    let marketData;
    try {
      marketData = cachedMarketData ?? await client.getMarketData(name);
    } catch (e) {
      log.warn(`[${idx}/${priceGroups.size}] Failed to get price for "${name}": ${e.message}`);
      noPrice.push({ marketHashName: name, count: group.count });
      continue;
    }

    const { lowestAskCents, highestBuyOrderCents } = marketData;

    // Determine the reference price based on strategy
    let priceCents;
    let priceSource;

    if (strategy === 'instant_sell') {
      if (highestBuyOrderCents !== null) {
        priceCents = highestBuyOrderCents;
        priceSource = `buy order ${formatCents(priceCents)}`;
      } else if (lowestAskCents !== null) {
        priceCents = lowestAskCents;
        priceSource = `lowest ask ${formatCents(priceCents)} (no buy orders)`;
      } else {
        log.dim(`[${idx}/${priceGroups.size}] No market data for "${name}"`);
        noPrice.push({ marketHashName: name, count: group.count });
        continue;
      }
    } else {
      if (lowestAskCents !== null) {
        priceCents = lowestAskCents;
        priceSource = `lowest ask ${formatCents(priceCents)}`;

        if (strategy === 'undercut' && priceCents > minCents) {
          priceCents = Math.max(minCents, priceCents - 1);
          priceSource = `undercut ${formatCents(priceCents)}`;
        }
      } else if (highestBuyOrderCents !== null) {
        priceCents = highestBuyOrderCents;
        priceSource = `buy order ${formatCents(priceCents)} (no ask)`;
      } else {
        log.dim(`[${idx}/${priceGroups.size}] No market data for "${name}"`);
        noPrice.push({ marketHashName: name, count: group.count });
        continue;
      }
    }

    const tag = `[${idx}/${priceGroups.size}]`;
    const qty = `x${group.count}`;

    if (priceCents > thresholdCents) {
      log.info(`${tag} ${qty} ${name} — ${priceSource} (ABOVE threshold, skipping)`);
      toSkip.push({
        marketHashName: name,
        reason: `${formatCents(priceCents)} > ${formatCents(thresholdCents)}`,
      });
    } else if (priceCents < minCents) {
      log.info(`${tag} ${qty} ${name} — ${priceSource} (below minimum, skipping)`);
      toSkip.push({
        marketHashName: name,
        reason: `${formatCents(priceCents)} below min ${formatCents(minCents)}`,
      });
    } else {
      const buyerPriceCents = priceCents;
      const receiveCents = buyerPriceToReceivePrice(buyerPriceCents);
      const cacheLabel = marketData.cacheHit ? ' [cache]' : '';

      log.ok(`${tag} ${qty} ${name} — ${priceSource}${cacheLabel} → WILL LIST`);
      for (const assetId of group.assetIds) {
        toSell.push({ marketHashName: name, assetId, buyerPriceCents, receiveCents });
      }
    }
  }

  const cacheStats = client.getPriceCacheStats?.();
  if (cacheStats && (cacheStats.hits > 0 || cacheStats.misses > 0)) {
    log.info(`Price cache:       ${cacheStats.hits} hits, ${cacheStats.misses} live fetches`);
  }

  // ── Summary before listing ────────────────────────────
  log.header('Summary');

  const totalCards = allCards.length;
  const sellCount = toSell.length;
  const skipCount = toSkip.length;
  const noPriceCount = noPrice.reduce((a, b) => a + b.count, 0);

  console.log(`  Total cards:            ${totalCards}`);
  console.log(`  Will list:              ${C.green}${sellCount}${C.reset}`);
  console.log(`  Skipping (over thresh): ${C.yellow}${skipCount}${C.reset}`);
  console.log(`  No price data:          ${C.dim}${noPriceCount}${C.reset}`);

  if (sellCount > 0) {
    const totalBuyerValue = toSell.reduce((a, b) => a + b.buyerPriceCents, 0);
    const totalReceive = toSell.reduce((a, b) => a + b.receiveCents, 0);
    console.log(`  Total listing value:    ${formatCents(totalBuyerValue)}`);
    console.log(`  Est. you'll receive:    ${formatCents(totalReceive)} (after Steam + publisher fees)`);
  }

  if (sellCount === 0) {
    log.warn('No cards to list. Adjust your threshold or check your inventory.');
    process.exit(0);
  }

  if (cfg.dryRun) {
    log.header('Dry Run — no items were listed');
    log.info('To actually list items, set "dryRun": false in config.json');
    log.info('or run without --dry-run flag.');
    process.exit(0);
  }

  // ── Confirm ───────────────────────────────────────────
  console.log();
  const confirmed = await askConfirm(
    `List ${sellCount} cards? Total value ~${formatCents(
      toSell.reduce((a, b) => a + b.buyerPriceCents, 0)
    )}. [y/N] `
  );

  if (!confirmed) {
    log.info('Aborted. No items listed.');
    process.exit(0);
  }

  // ── Step 3: List items ────────────────────────────────
  log.header('Step 3: Listing Items');

  let listed = 0;
  let failed = 0;
  const batchSize = cfg.batchSize ?? 20;
  const batchPauseMs = cfg.batchPauseMs ?? 60_000;

  for (let i = 0; i < toSell.length; i++) {
    const { marketHashName, assetId, buyerPriceCents, receiveCents } = toSell[i];

    // Batch pause
    if (i > 0 && i % batchSize === 0) {
      log.warn(
        `Batch of ${batchSize} done. Pausing ${(batchPauseMs / 1000).toFixed(0)}s ` +
        `to let Steam cool down… (${listed} listed so far)`
      );
      await sleep(batchPauseMs);
    }

    if (i > 0) {
      await sleep(cfg.delayBetweenRequestsMs);
    }

    const tag = `[${i + 1}/${toSell.length}]`;

    try {
      // sellItem's price param = what seller RECEIVES, not listing price
      const result = await client.sellItem(assetId, receiveCents);

      if (result.success) {
        log.ok(`${tag} Listed "${marketHashName}" at ${formatCents(buyerPriceCents)} (receive ${formatCents(receiveCents)})`);
        listed++;
      } else {
        const errMsg = result.message || result.Error || JSON.stringify(result);
        log.error(`${tag} FAILED "${marketHashName}": ${errMsg}`);
        failed++;
      }
    } catch (e) {
      log.error(`${tag} ERROR "${marketHashName}": ${e.message}`);
      failed++;

      if (e.message.includes('401') || e.message.includes('403')) {
        log.error('Authentication error — your cookies may have expired.');
        log.dim('Update steamLoginSecure and sessionid in config.json.');
        break;
      }

      if (e.message.includes('429')) {
        log.warn('Extended rate limit hit. Pausing 120s before continuing…');
        await sleep(120_000);
      }
    }
  }

  // ── Final report ──────────────────────────────────────
  log.header('Done!');
  console.log(`  Listed:  ${listed}`);
  console.log(`  Failed:  ${failed}`);
  console.log(`  Skipped: ${skipCount} (over threshold or filtered)`);

  if (failed > 0) {
    log.dim('Some listings failed. Re-run the script to retry failed items.');
    log.dim('Already-listed items will show as "skip" in future runs.');
  }
}

// ══════════════════════════════════════════════════════════
//  MAIN ENTRY POINT
// ══════════════════════════════════════════════════════════

async function main() {
  const args = process.argv.slice(2);
  const mode = detectMode(args);
  const cfg = loadConfig();
  const client = new SteamClient(cfg);

  switch (mode) {
    case MODES.CANCEL_ALL: {
      log.header('Cancel All Listings');
      log.info('This will cancel ALL your active market listings.');
      await runCancel(client, cfg, 'all');
      break;
    }

    case MODES.CANCEL_CARDS: {
      log.header('Cancel Card Listings Only');
      log.info('This will cancel only your trading card listings.');
      await runCancel(client, cfg, 'cards');
      break;
    }

    case MODES.CANCEL_AND_RELIST: {
      log.header('Cancel & Re-list Trading Cards');
      log.info('This will cancel all trading card listings, then re-list them at current prices.');

      // Phase 1: Cancel
      const cancelled = await runCancel(client, cfg, 'cards');

      if (cancelled.length === 0) {
        log.info('Nothing was cancelled. Proceeding to normal sell flow anyway…');
      } else {
        // Give Steam a moment to process the cancellations and return items to inventory
        log.info('Waiting 30s for Steam to return items to your inventory…');
        await sleep(30_000);
      }

      // Phase 2: Sell (uses same config — dry run, threshold, strategy, etc.)
      await runSell(client, cfg);
      break;
    }

    case MODES.SELL:
    default: {
      await runSell(client, cfg);
      break;
    }
  }
}

main().catch((e) => {
  log.error(`Unhandled error: ${e.message}`);
  console.error(e);
  process.exit(1);
});
