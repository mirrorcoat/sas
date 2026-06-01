// ──────────────────────────────────────────────────────────
// Steam API Client — inventory, pricing, and market listing
// Handles 429 rate-limiting with exponential backoff + jitter
// ──────────────────────────────────────────────────────────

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
  }

  get headers() {
    return {
      'Cookie': this.cookies,
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
        '(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
      'Referer': `${STEAM_COMMUNITY}/profiles/${this.cfg.steamId}/inventory`,
      'Origin': STEAM_COMMUNITY,
      'Accept': 'application/json, text/javascript, */*; q=0.01',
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
   * Uses `itemordershistogram` which returns actual current sell/buy orders.
   *
   * Returns { lowestAskCents, highestBuyOrderCents }
   *   - lowestAskCents:      the cheapest current listing (what you match to sell fast)
   *   - highestBuyOrderCents: the best buy order (list at/below this for instant sale)
   *
   * Either field may be null if no orders exist on that side.
   */
  async getMarketData(marketHashName) {
    const url =
      `${STEAM_COMMUNITY}/market/itemordershistogram` +
      `?language=english&currency=1` +
      `&item_name=${encodeURIComponent(marketHashName)}&two_factor=0`;

    const res = await this._jsonGet(url);

    const data = {
      lowestAskCents: null,
      highestBuyOrderCents: null,
    };

    // sell_order_graph is sorted cheapest-first: [ [priceStr, qty], … ]
    if (res.sell_order_graph && res.sell_order_graph.length > 0) {
      data.lowestAskCents = this._parseGraphPrice(res.sell_order_graph[0]);
    }

    // buy_order_graph is sorted highest-first: [ [priceStr, qty], … ]
    if (res.buy_order_graph && res.buy_order_graph.length > 0) {
      data.highestBuyOrderCents = this._parseGraphPrice(res.buy_order_graph[0]);
    }

    // Fallback fields
    if (data.highestBuyOrderCents === null && res.highest_buy_order) {
      data.highestBuyOrderCents = this._parsePriceString(res.highest_buy_order);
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

  /** Cancel a single market listing by its listing ID. */
  async cancelListing(listingId) {
    const body = new URLSearchParams({
      sessionid: this.cfg.sessionid,
    });

    return this._jsonPost(
      `${STEAM_COMMUNITY}/market/removelisting/${listingId}`,
      body
    );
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
        const exp = Math.pow(2, attempt + this._consecutive429);
        const jitter = Math.random() * 0.3 + 0.85;
        const waitMs = Math.round(baseDelay * exp * jitter);

        this._consecutive429++;
        const nextAttempt = attempt + 1;

        console.log(
          `\x1b[33m[RETRY]\x1b[0m  ` +
          `429 rate-limited (attempt ${nextAttempt}/${maxRetries}). ` +
          `Waiting ${(waitMs / 1000).toFixed(1)}s before retry…`
        );

        await sleep(waitMs);
      }
    }
  }

  async _handleResponse(res, method, url) {
    if (res.status === 429) {
      const err = new Error(`HTTP 429 (rate limited) ${method} ${url}`);
      err.status = 429;
      throw err;
    }

    if (!res.ok) {
      const text = await res.text();
      const err = new Error(`HTTP ${res.status} ${method} ${url}: ${text.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }

    return res.json();
  }

  async _enforceRateLimit() {
    const minGap = this.cfg.minRequestGapMs ?? 1000;
    const now = Date.now();
    const elapsed = now - this._lastRequestTime;
    if (elapsed < minGap) {
      await sleep(minGap - elapsed);
    }
    this._lastRequestTime = Date.now();
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
