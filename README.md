# Steam Auto-Seller

Automatically list your Steam trading cards on the Community Market at the current lowest asking price. Perfect for offloading hundreds of cheap cards without the tedious manual clicking.

> **Skip valuable cards!** Configure a price threshold (e.g., $0.50 or $1.00) and cards above that value are left untouched.

## Features

- 🔍 **Auto-detects** all marketable trading cards in your inventory (regular + foil)
- 💰 **Lists at the real lowest ask** — uses the market order book, not stale sale prices
- 🚫 **Skips cards above your threshold** — protects valuable cards
- 🔄 **Cancel & re-list** — wipe old listings and relist at current prices in one command
- 🔎 **Dry-run mode** — preview everything before committing
- 📊 **Fee estimation** — shows what you'll actually receive after Steam's ~15% cut
- ⏱️ **Rate-limited with 429 retry** — honors `Retry-After` and applies a shared cooldown
- 🧠 **TTL price cache** — reuses recent card prices to avoid repeated slow lookups
- 🛡️ **No external dependencies** — runs on built-in Node.js 18+ fetch

## Prerequisites

- [Node.js](https://nodejs.org/) 18 or later
- A Steam account with trading cards in your inventory
- Your Steam `steamLoginSecure` cookie and `sessionid` (see below)

## Setup

### 1. Clone — no install needed

```bash
# Zero npm dependencies — just clone and configure
```

### 2. Get your Steam cookies

You need two values from your browser's cookies for `steamcommunity.com`:

1. Open [steamcommunity.com](https://steamcommunity.com) and **log in**
2. Open DevTools → **Application** tab → **Cookies** → `https://steamcommunity.com`
3. Copy these two values:

| Cookie              | What to copy                                               |
| ------------------- | ---------------------------------------------------------- |
| `sessionid`         | A random-looking string (e.g., `abc123def456`)             |
| `steamLoginSecure`  | A long string like `76561198000000000\|\|ey...`            |

Also note your **64-bit Steam ID** from your profile URL (e.g., `76561198000000000`).

### 3. Create config file

```bash
cp config.json.example config.json
```

Edit `config.json`:

```json
{
  "steamId": "76561198000000000",
  "sessionid": "your_sessionid_cookie_value",
  "steamLoginSecure": "76561198000000000||eyJ...long_token...",

  "priceThreshold": 0.50,
  "minListingPrice": 0.03,
  "sellStrategy": "match_lowest",

  "dryRun": true,

  "delayBetweenRequestsMs": 10000,
  "delayBetweenPriceChecksMs": 8000,
  "minRequestGapMs": 5000,
  "maxRetries": 2,
  "retryBaseDelayMs": 60000,
  "batchSize": 20,
  "batchPauseMs": 60000,
  "priceCacheTtlMs": 300000,
  "priceCacheFile": ".steam-market-price-cache.json",

  "skipCardNames": [],
  "skipAppIds": []
}
```

### 4. Preview first

```bash
node src/index.js --dry-run
```

### 5. List for real

```bash
node src/index.js
```

## Usage

### Sell trading cards

```bash
# Default: list cards at lowest ask, skip anything over $0.50
node src/index.js

# Preview without listing anything
node src/index.js --dry-run

# Change threshold on the fly
node src/index.js --threshold 1.00
```

### Cancel existing listings

```bash
# Cancel ALL your market listings (cards, skins, everything)
node src/index.js --cancel-all

# Cancel only trading card listings (safe — leaves other items alone)
node src/index.js --cancel-cards

# Preview what would be cancelled
node src/index.js --cancel-cards --dry-run
```

### Cancel & re-list (the big one)

Cancels all your card listings, waits for items to return to inventory, then re-lists them at current market prices. Perfect if your old listings are priced wrong and you want a fresh start.

```bash
# Cancel all cards + re-list at current lowest ask
node src/index.js --cancel-and-relist

# Preview the whole flow without doing anything
node src/index.js --cancel-and-relist --dry-run

# Cancel + re-list using instant-sell strategy
node src/index.js --cancel-and-relist --threshold 0.25
```

### npm scripts (shortcuts)

```bash
npm run sell          # normal sell
npm run sell:dry      # preview
npm run cancel-all    # cancel everything
npm run cancel-cards  # cancel cards only
npm run relist        # cancel cards + re-list
npm run relist:dry    # preview cancel + re-list
```

## Configuration

| Option                      | Default          | Description                                                       |
| --------------------------- | ---------------- | ----------------------------------------------------------------- |
| `priceThreshold`            | `0.50`           | Skip cards priced above this value (USD)                          |
| `minListingPrice`           | `0.03`           | Don't list cards below this price (USD)                           |
| `sellStrategy`              | `"match_lowest"` | Pricing strategy (see below)                                      |
| `dryRun`                    | `false`          | Preview mode — no actual listings or cancellations                |
| `delayBetweenRequestsMs`    | `10000`          | Delay between sell/cancel requests (ms)                           |
| `delayBetweenPriceChecksMs` | `8000`           | Delay between market price lookups (ms)                           |
| `minRequestGapMs`           | `5000`           | Hard minimum between any request (ms)                             |
| `maxRetries`                | `2`              | Retries on 429 before giving up                                   |
| `retryBaseDelayMs`          | `60000`          | Base backoff delay — doubles each retry (60s → 120s → 240s…)     |
| `batchSize`                 | `20`             | Pause for a breather every N operations                           |
| `batchPauseMs`              | `60000`          | How long to pause between batches (60s)                           |
| `priceCacheTtlMs`           | `300000`         | Reuse market prices fetched within this TTL (5 minutes)           |
| `priceCacheFile`            | `".steam-market-price-cache.json"` | JSON file used for persistent market price caching |
| `skipCardNames`             | `[]`             | Skip cards whose name contains any of these strings               |
| `skipAppIds`                | `[]`             | Skip cards from these Steam app IDs                               |

### Sell Strategies

| Strategy         | `sellStrategy` value | What it does                                               |
| ---------------- | -------------------- | ---------------------------------------------------------- |
| Match lowest     | `"match_lowest"`     | List at the current cheapest listing — join front of queue |
| Undercut         | `"undercut"`         | List 1¢ below cheapest — you become the new lowest        |
| Instant sell     | `"instant_sell"`     | List at the highest buy order — sale completes immediately |

For dumping hundreds of cards fast, `"instant_sell"` guarantees the quickest turnover.

### CLI Flags

| Flag                   | Example                         | Description                            |
| ---------------------- | ------------------------------- | -------------------------------------- |
| `--dry-run`            | `--dry-run`                     | Force dry-run mode (preview only)      |
| `--threshold <price>`  | `--threshold 1.00`              | Override price threshold (USD)         |
| `--cancel-all`         | `--cancel-all`                  | Cancel all market listings             |
| `--cancel-cards`       | `--cancel-cards`                | Cancel only trading card listings      |
| `--cancel-and-relist`  | `--cancel-and-relist`           | Cancel cards, then re-list at current prices |

Flags can be combined:

```bash
node src/index.js --cancel-and-relist --dry-run --threshold 0.25
```

## How It Works

### Pricing

The tool uses Steam's `itemordershistogram` endpoint — the **real order book** — not the stale "last sale" price from `priceoverview`. This means:

- You get the **actual lowest asking price** (what sellers are listing at right now)
- You get the **actual highest buy order** (what buyers are offering right now)
- No more listing at "old" prices that sit behind cheaper sellers

### Sell flow

1. **Fetches your inventory** using the Steam Web API (context 6 = Steam items)
2. **Filters** for marketable trading cards only (ignores backgrounds, emoticons, etc.)
3. **Looks up** the real order book for each unique card type
   - Reuses cached price data when the same card was fetched recently
4. **Skips** any card priced above your threshold (protects valuable cards)
5. **Lists** qualifying cards at the price determined by your `sellStrategy`
6. Shows a **summary** with total listings, estimated revenue after fees, and any failures

### Cancel & re-list flow

1. Fetches all your active market listings
2. Filters to trading cards only (unless `--cancel-all`)
3. Cancels each listing with rate limiting
4. Waits 30s for Steam to return items to your inventory
5. Runs the normal sell flow to re-list everything at current prices

## FAQ

### Is this allowed by Steam?

This tool uses the same web APIs that the Steam Community Market page uses in your browser. Valve's [Terms of Service](https://store.steampowered.com/subscriber_agreement/) prohibits automated *buying* bots but selling your own items at market price is generally fine. That said, **use at your own risk** — aggressive rate limiting or unusual activity could trigger restrictions on your account.

**Tips to stay safe:**
- Keep `delayBetweenRequestsMs` at 5000ms or higher
- Don't run the tool multiple times simultaneously
- Don't try to list thousands of items in one go
- If you hit 429s, avoid repeated reruns and consider increasing the delays further

### My cookies expired!

Steam cookies expire periodically. Just grab fresh ones from your browser and update `config.json`.

### Some cards failed to list

This is normal. Common reasons:
- Card is already listed on the market
- Steam's anti-spam rate limiting kicked in
- Cookie expired mid-run

Just re-run the script — already-listed items will show as failures harmlessly.

### Why are my cards listed at the wrong price?

Make sure `sellStrategy` is set correctly. If you want guaranteed fast sales, use `"instant_sell"` which lists at the highest buy order (immediate sale) rather than the lowest ask (queue).

### How much will I actually earn?

Steam takes approximately a **15% cut** (5% Steam fee + 10% game developer fee) from every sale. The tool shows an estimated net amount in the summary.

## License

MIT
