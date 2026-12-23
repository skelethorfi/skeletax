import { API_URLS } from "../../config/apiUrls.ts";
import { http } from "../http.ts";
import { RecordStore } from "../store/RecordStore.ts";
import { COIN_PRICE_RULES, type CoinPrice } from "../store/Sources.ts";

// The store folder of its prices
const SOURCE = "defillama-price";

// Each pool whose coin has a dated market price, by its CoinGecko id: the chains' own coins, and Terra's two
// (terra-luna and terrausd are the original chain's, now called LUNC and USTC). A token is not here, so a frozen
// token pool has no price. Add a pool only with an id checked against its price on a day the pool was traded.
const COINS: Record<string, string> = {
  "ADA.ADA": "cardano",
  "ARB.ETH": "ethereum",
  "AVAX.AVAX": "avalanche-2",
  "BASE.ETH": "ethereum",
  "BCH.BCH": "bitcoin-cash",
  "BNB.BNB": "binancecoin",
  "BSC.BNB": "binancecoin",
  "BTC.BTC": "bitcoin",
  "DASH.DASH": "dash",
  "DOGE.DOGE": "dogecoin",
  "ETH.ETH": "ethereum",
  "GAIA.ATOM": "cosmos",
  "KUJI.KUJI": "kujira",
  "LTC.LTC": "litecoin",
  "SOL.SOL": "solana",
  "TERRA.LUNA": "terra-luna",
  "TERRA.UST": "terrausd",
  "TRON.TRX": "tron",
  "XRD.XRD": "radix",
  "XRP.XRP": "ripple",
  "ZEC.ZEC": "zcash",
};

// The CoinGecko id of a pool's coin; none for a pool not in COINS
export function getPoolCoin(pool: string): string | undefined {
  return COINS[pool];
}

// The furthest a price may be from the time asked for, either side
const SEARCH_HOURS = 4;

// DefiLlama's dated coin prices (https://defillama.com/docs/api, /prices/historical), no key needed: what a coin was
// worth while its pool was frozen (docs/specs/prices.md, Frozen pools)
export class DefiLlamaService {
  private store: RecordStore;
  private basePath: string;
  constructor(store: RecordStore, basePath: string = API_URLS.defillama) {
    this.store = store;
    this.basePath = basePath;
  }

  // The USD price of a pool's coin nearest `time` (Unix seconds), as a `defillama-price` record keyed
  // '<coin>.<time>'. None for a pool with no coin in COINS, for a time with no price near it (stored, so a replay
  // does not ask again), and when replaying a run from before these prices, which left the row blank.
  async getPoolCoinPrice(pool: string, time: number): Promise<number | undefined> {
    const coin = getPoolCoin(pool);

    if (!coin || this.store.addedSinceReplay(SOURCE)) {
      return undefined;
    }

    const id = `coingecko:${coin}`;
    const url = `${this.basePath}/prices/historical/${time}/${id}?searchWidth=${SEARCH_HOURS}h`;
    const record = await this.store.record<CoinPrice>(
      SOURCE,
      `${coin}.${time}`,
      async () => {
        const coins = (await http.get(url)).data?.coins;

        if (coins === null || typeof coins !== "object") {
          throw new Error(`[DefiLlama] no coins in the answer for ${coin} at ${time}`);
        }

        return {
          data: {
            coin,
            startTime: String(time),
            priceUSD: coins[id]?.price ?? null,
            pricedAt: coins[id]?.timestamp ?? null,
            // A nearer price can still come until the search window has passed
            final: (time + SEARCH_HOURS * 3600) * 1000 <= Date.now(),
          },
          url,
        };
      },
      COIN_PRICE_RULES,
    );

    return record.priceUSD ?? undefined;
  }
}
