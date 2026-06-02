// ──────────────────────────────────────────────────────────
// Steam API Client — inventory, pricing, and market listing
// Handles 429 rate-limiting with exponential backoff + jitter
// ──────────────────────────────────────────────────────────

import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';

const STEAM_COMMUNITY = 'https://steamcommunity.com';

export class SteamClient {
  /** @param {import('../config.js').ResolvedConfig} cfg */
  constructor(cfg) {
    this.cfg = cfg;
    this.cookies = `sessionid=${cfg.sessionid}; steamLoginSecure=${cfg.steamLoginSecure}; steamCountry=US`;

    /** Track consecutive 429s to escalate backoff */
    this._consecutive429 = 0;

    /** Minimum time between any two requests (ms) */
    this._lastRequestTime = 0;

    /** Shared cooldown after server-side throttling */
    this._globalCooldownUntil = 0;

    this._priceCacheTtlMs = Math.max(0, Number(cfg.priceCacheTtlMs) || 0);
    this._priceCachePath = resolve(cfg.priceCacheFile || '.steam-market-price-cache.json');
    this._priceCacheDirty = false;
    this._priceCache = this._loadPriceCache();
    this._priceCacheStats = {
      hits: 0,
      misses: 0,
      writes: 0,
    };
  }

  get headers() {
    return {
      'Cookie': this.cookies,
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
        '(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
      'Referer': `${STEAM_COMMUNITY}/market/`,
      'Origin': STEAM_COMMUNITY,
      'Accept': 'application/json, text/javascript, */*; q=0.01',
      'X-Requested-With': 'XMLHttpRequest',
    };
  }

  // ── Public API ────────────────────────────────────────

  /** Fetch the user's Steam inventory (context 6 = trading cards & items). */
  async getFullInventory() {
    const allAssets = [];
    const allDescriptions = [];
    let startAssetId = null;

    while (true) {
      let url =
        `${STEAM_COMMUNITY}/inventory/${this.cfg.steamId}/753/6` +
        `?l=english&count=2000`;
      if (startAssetId) url += `&start_assetid=${startAssetId}`;

      const res = await this._jsonGet(url);
      if (!res.success) {
        throw new Error(
          `Failed to fetch inventory (start=${startAssetId}): ` +
          (res.Error || res.error || JSON.stringify(res))
        );
      }

      if (res.assets) allAssets.push(...res.assets);
      if (res.descriptions) allDescriptions.push(...res.descriptions);

      if (res.more_items === 1 || res.more) {
        startAssetId = res.last_assetid;
      } else {
        break;
      }
    }

    return { assets: allAssets, descriptions: allDescriptions };
  }

  /**
   * Get the real order-book data for a card.
   *
   * Primary: `itemordershistogram` — returns the live order book (asks + bids).
   * Fallback: `priceoverview` — returns last sale price when the histogram
   *   endpoint rejects the item (400 for delisted games, restricted items, etc.)
   *
   * Returns { lowestAskCents, highestBuyOrderCents, wasFallback }
   */
  async getMarketData(marketHashName) {
    const cached = this._getCachedMarketData(marketHashName);
    if (cached) {
      this._priceCacheStats.hits++;
      return {
        ...cached.data,
        cacheHit: true,
        cachedAt: cached.cachedAt,
      };
    }

    this._priceCacheStats.misses++;

    let marketData;
    try {
      marketData = await this._getOrderBook(marketHashName);
    } catch (e) {
      // Only fall back on client errors (400, 404), not 429 rate limits or 401 auth
      const isClientError = e.status >= 400 && e.status < 500 && e.status !== 429;
      if (!isClientError) throw e;

      // Fallback: priceoverview (last sale price, no order book)
      try {
        marketData = await this._getPriceOverview(marketHashName);
      } catch (fallbackErr) {
        // Both failed — throw the original style error
        throw new Error(
          `No market data for "${marketHashName}" (order book + priceoverview both failed)`
        );
      }
    }

    this._setCachedMarketData(marketHashName, marketData);
    return {
      ...marketData,
      cacheHit: false,
      cachedAt: Date.now(),
    };
  }

  getPriceCacheStats() {
    return { ...this._priceCacheStats };
  }

  getCachedMarketData(marketHashName) {
    const cached = this._getCachedMarketData(marketHashName);
    if (!cached) {
      return null;
    }

    this._priceCacheStats.hits++;
    return {
      ...cached.data,
      cacheHit: true,
      cachedAt: cached.cachedAt,
    };
  }

  /**
   * Primary price source: live order book from itemordershistogram.
   */
  async _getOrderBook(marketHashName) {
    const url =
      `${STEAM_COMMUNITY}/market/itemordershistogram` +
      `?country=US&language=english&currency=1` +
      `&item_name=${encodeURIComponent(marketHashName)}&two_factor=0`;

    const res = await this._jsonGet(url);

    const data = {
      lowestAskCents: null,
      highestBuyOrderCents: null,
      wasFallback: false,
    };

    if (res.sell_order_graph && res.sell_order_graph.length > 0) {
      data.lowestAskCents = this._parseGraphPrice(res.sell_order_graph[0]);
    }

    if (res.buy_order_graph && res.buy_order_graph.length > 0) {
      data.highestBuyOrderCents = this._parseGraphPrice(res.buy_order_graph[0]);
    }

    if (data.highestBuyOrderCents === null && res.highest_buy_order) {
      data.highestBuyOrderCents = this._parsePriceString(res.highest_buy_order);
    }

    return data;
  }

  /**
   * Fallback price source: last sale price from priceoverview.
   * Not as accurate (no order book) but works for items the histogram API rejects.
   */
  async _getPriceOverview(marketHashName) {
    const url =
      `${STEAM_COMMUNITY}/market/priceoverview/` +
      `?currency=1&appid=753&market_hash_name=${encodeURIComponent(marketHashName)}`;

    const res = await this._jsonGet(url);

    const data = {
      lowestAskCents: null,
      highestBuyOrderCents: null,
      wasFallback: true,
    };

    if (res.success && res.lowest_price) {
      // priceoverview returns last sale price — treat it as both ask and bid
      // since we have no order book data
      const cents = this._parsePriceString(res.lowest_price);
      data.lowestAskCents = cents;
      data.highestBuyOrderCents = cents;
    }

    return data;
  }

  /**
   * Fetch all active market listings for the logged-in user.
   * Paginates through all pages.
   *
   * Returns an array of:
   *   { listingId, assetId, appId, contextId, priceCents, name, marketHashName, type }
   */
  async getMyListings() {
    const allListings = [];
    let start = 0;
    const pageSize = 100;

    while (true) {
      const url =
        `${STEAM_COMMUNITY}/market/mylistings/render/` +
        `?query=&start=${start}&count=${pageSize}` +
        `&search_descriptions=0&sort_column=price&sort_dir=desc&norender=1`;

      const res = await this._jsonGet(url);

      if (!res.success) {
        throw new Error(`Failed to fetch listings (start=${start})`);
      }

      // assets is nested: { appId: { contextId: { assetId: { …info } } } }
      const assetsMap = res.assets || {};

      const listings = res.listings || [];
      if (listings.length === 0) break;

      for (const listing of listings) {
        // Resolve the item description from the assets map
        const { appid, contextid, id: assetId } = listing.asset;
        const assetInfo = assetsMap?.[appid]?.[contextid]?.[assetId];

        const entry = {
          listingId: listing.listingid,
          assetId,
          appId: appid,
          contextId: contextid,
          priceCents: listing.price ?? listing.converted_price ?? 0,
          fee: listing.fee ?? listing.converted_fee ?? 0,
          currencyId: listing.currencyid,
          status: listing.status,
          timeCreated: listing.time_created,
          name: assetInfo?.name || '(unknown)',
          marketHashName: assetInfo?.market_hash_name || assetInfo?.market_name || '',
          type: assetInfo?.type || '',
          iconUrl: assetInfo?.icon_url
            ? `https://community.cloudflare.steamstatic.com/economy/image/${assetInfo.icon_url}`
            : null,
        };

        allListings.push(entry);
      }

      // Check if there are more pages
      const totalCount = res.total_count ?? 0;
      start += pageSize;
      if (start >= totalCount) break;
    }

    return allListings;
  }

  /**
   * Cancel a single market listing by its listing ID.
   * Steam's removelisting endpoint returns `[]` (empty JSON array) on success
   * and `{ success: false, message: "…" }` on failure. We normalize it.
   */
  async cancelListing(listingId) {
    const body = new URLSearchParams({
      sessionid: this.cfg.sessionid,
    });

    const result = await this._jsonPost(
      `${STEAM_COMMUNITY}/market/removelisting/${listingId}`,
      body
    );

    // Steam returns [] (empty array) on successful removal — normalize to { success: true }
    if (Array.isArray(result) && result.length === 0) {
      return { success: true };
    }

    return result;
  }

  /** List an item on the Steam Community Market. */
  async sellItem(assetId, priceInCents) {
    const body = new URLSearchParams({
      sessionid: this.cfg.sessionid,
      assetid: String(assetId),
      contextid: '6',
      appid: '753',
      amount: '1',
      price: String(priceInCents),
    });

    return this._jsonPost(`${STEAM_COMMUNITY}/market/sellitem/`, body);
  }

  // ── Price parsing helpers ─────────────────────────────

  /**
   * Parse a sell_order_graph / buy_order_graph entry.
   * Entries can be: [ "0.05", 20 ]  or  { "0": "0.05", "1": 20 }
   */
  _parseGraphPrice(entry) {
    if (!entry) return null;
    const raw = Array.isArray(entry) ? entry[0] : (entry.price ?? entry[0]);
    return this._parsePriceString(raw);
  }

  /**
   * Parse a price string like "0.05", "$0.05", "4" (cents) to cents.
   */
  _parsePriceString(val) {
    if (typeof val === 'number') {
      // If < 100 assume dollars, otherwise cents
      return val < 100 ? Math.round(val * 100) : Math.round(val);
    }
    if (!val) return null;
    const s = String(val).replace(/[^0-9.]/g, '').replace(/,/g, '');
    const n = parseFloat(s);
    if (isNaN(n)) return null;
    // Heuristic: if the raw value looks like cents (e.g. "4" for $0.04)
    // vs dollars ("0.04"). Values < 1 are dollars, otherwise ambiguous.
    // The histogram API returns dollar-strings for currency=1.
    return Math.round(n * 100);
  }

  // ── Core request layer with 429 handling ──────────────

  async _jsonGet(url, retries) {
    retries = retries ?? this.cfg.maxRetries ?? 5;
    return this._requestWithRetry(url, retries, async () => {
      const res = await fetch(url, { headers: this.headers });
      return this._handleResponse(res, 'GET', url);
    });
  }

  async _jsonPost(url, body, retries) {
    retries = retries ?? this.cfg.maxRetries ?? 5;
    return this._requestWithRetry(url, retries, async () => {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          ...this.headers,
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        },
        body: body.toString(),
      });
      return this._handleResponse(res, 'POST', url);
    });
  }

  async _requestWithRetry(url, maxRetries, fn) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        await this._enforceRateLimit();
        const result = await fn();
        this._consecutive429 = 0;
        return result;
      } catch (e) {
        const is429 = e.status === 429 || e.message?.includes('429');
        const isRetryable = is429 || e.message?.includes('rate');

        if (!isRetryable || attempt >= maxRetries) {
          throw e;
        }

        const baseDelay = this.cfg.retryBaseDelayMs ?? 30_000;
        const exp = Math.pow(2, attempt);
        const jitter = Math.random() * 0.3 + 0.85;
        const backoffMs = Math.round(baseDelay * exp * jitter);
        const retryAfterMs = this._parseRetryAfterMs(e.retryAfter);
        const waitMs = Math.max(backoffMs, retryAfterMs);

        this._consecutive429++;
        this._globalCooldownUntil = Math.max(this._globalCooldownUntil, Date.now() + waitMs);
        const nextAttempt = attempt + 1;
        const retryAfterLabel = retryAfterMs > 0
          ? ` Server asked for ${(retryAfterMs / 1000).toFixed(1)}s.`
          : '';

        console.log(
          `\x1b[33m[RETRY]\x1b[0m  ` +
          `429 rate-limited (attempt ${nextAttempt}/${maxRetries}). ` +
          `Waiting ${(waitMs / 1000).toFixed(1)}s before retry…${retryAfterLabel}`
        );

        await sleep(waitMs);
      }
    }
  }

  async _handleResponse(res, method, url) {
    if (res.status === 429) {
      const err = new Error(`HTTP 429 (rate limited) ${method} ${url}`);
      err.status = 429;
      err.retryAfter = res.headers.get('retry-after');
      throw err;
    }

    if (!res.ok) {
      let text = '';
      try { text = await res.text(); } catch (_) { /* ignore */ }

      // Try to extract Steam's own error message from JSON
      let steamMsg = '';
      try {
        const json = JSON.parse(text);
        steamMsg = json.message || json.Message || json.error || '';
      } catch (_) { /* not JSON, use raw text */ }

      const detail = steamMsg || text.slice(0, 200);
      const err = new Error(
        `HTTP ${res.status} ${method} ${url}: ${detail}`
      );
      err.status = res.status;
      throw err;
    }

    return res.json();
  }

  async _enforceRateLimit() {
    const cooldownRemaining = this._globalCooldownUntil - Date.now();
    if (cooldownRemaining > 0) {
      await sleep(cooldownRemaining);
    }

    const minGap = this.cfg.minRequestGapMs ?? 1000;
    const now = Date.now();
    const elapsed = now - this._lastRequestTime;
    if (elapsed < minGap) {
      await sleep(minGap - elapsed);
    }
    this._lastRequestTime = Date.now();
  }

  _loadPriceCache() {
    if (this._priceCacheTtlMs <= 0) {
      return {};
    }

    try {
      const raw = JSON.parse(readFileSync(this._priceCachePath, 'utf-8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return {};
      }

      const now = Date.now();
      const entries = raw.entries && typeof raw.entries === 'object' ? raw.entries : raw;
      const nextCache = {};

      for (const [marketHashName, entry] of Object.entries(entries)) {
        if (!this._isValidCacheEntry(entry)) continue;
        if (now - entry.cachedAt > this._priceCacheTtlMs) continue;
        nextCache[marketHashName] = entry;
      }

      return nextCache;
    } catch (error) {
      return {};
    }
  }

  _getCachedMarketData(marketHashName) {
    if (this._priceCacheTtlMs <= 0) {
      return null;
    }

    const entry = this._priceCache[marketHashName];
    if (!this._isValidCacheEntry(entry)) {
      delete this._priceCache[marketHashName];
      return null;
    }

    if (Date.now() - entry.cachedAt > this._priceCacheTtlMs) {
      delete this._priceCache[marketHashName];
      this._priceCacheDirty = true;
      return null;
    }

    return entry;
  }

  _setCachedMarketData(marketHashName, data) {
    if (this._priceCacheTtlMs <= 0) {
      return;
    }

    this._priceCache[marketHashName] = {
      cachedAt: Date.now(),
      data: {
        lowestAskCents: data.lowestAskCents ?? null,
        highestBuyOrderCents: data.highestBuyOrderCents ?? null,
        wasFallback: Boolean(data.wasFallback),
      },
    };

    this._persistPriceCache();
  }

  _persistPriceCache() {
    if (!this._priceCacheDirty && Object.keys(this._priceCache).length === 0) {
      return;
    }

    mkdirSync(dirname(this._priceCachePath), { recursive: true });
    writeFileSync(
      this._priceCachePath,
      JSON.stringify({ entries: this._priceCache }, null, 2),
      'utf-8'
    );
    this._priceCacheDirty = false;
    this._priceCacheStats.writes++;
  }

  _isValidCacheEntry(entry) {
    return Boolean(
      entry &&
      typeof entry === 'object' &&
      typeof entry.cachedAt === 'number' &&
      entry.data &&
      typeof entry.data === 'object'
    );
  }

  _parseRetryAfterMs(retryAfter) {
    if (!retryAfter) {
      return 0;
    }

    const trimmed = String(retryAfter).trim();
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.round(seconds * 1000);
    }

    const retryAt = Date.parse(trimmed);
    if (Number.isNaN(retryAt)) {
      return 0;
    }

    return Math.max(0, retryAt - Date.now());
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
