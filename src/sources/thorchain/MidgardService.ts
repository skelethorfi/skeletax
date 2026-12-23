import { RecordStore } from "../store/RecordStore.ts";
import {
  CACAO_PRICE_RULES,
  type CacaoPrice,
  MIDGARD_LIST,
  POOL_PRICE_RULES,
  POOL_SWAPS_RULES,
  type PoolPrice,
  type PoolSwaps,
  RUNE_PRICE_RULES,
  type RunePrice,
} from "../store/Sources.ts";
import { type Action, Configuration, DefaultApi } from "@xchainjs/xchain-midgard";
import { FetchError, withRetry } from "../Retry.ts";
import { API_URLS } from "../../config/apiUrls.ts";
import { http } from "../http.ts";
import { checksumAddress, isEvmAddress } from "../../utils/Address.ts";

// https://github.com/xchainjs/xchainjs-lib/tree/master/packages/xchain-midgard
// midgard api: https://midgard.thorswap.net/v2/doc
// midgard swagger json: https://midgard.thorchain.info/v2/swagger.json (a copy: docs/reference/midgard-api-2.32.9.json)

// Actions per page of a wallet's list (Midgard's maximum)
const ACTIONS_PAGE = 50;

// Seconds in one of Midgard's 5min history buckets
const RUNE_PRICE_INTERVAL = 300;

// Midgard matches the `address` filter exactly. EVM senders are lowercase, and Midgard lowercases other EVM
// addresses only for events on the chains it treats as case-insensitive (ETH on THORChain; ETH and ARB on Maya);
// otherwise (e.g. an outbound on AVAX, BSC or BASE for a swap from BTC) the address keeps the case of the memo, which
// is usually the lowercase or the checksum (EIP-55) spelling. So an EVM wallet is queried in those spellings and as
// configured (Midgard splits the filter on commas and returns an action matching any). Other formats are
// case-sensitive and are queried as given.
export function midgardAddress(address: string): string {
  if (!isEvmAddress(address)) {
    return address;
  }

  return [...new Set([address.toLowerCase(), checksumAddress(address), address])].join(",");
}

// A pool price counts only if the pool was swapped within this many seconds before the bucket and after it
const SWAPS_WINDOW = 24 * 60 * 60;

// The start (Unix seconds) of the 5-minute history bucket holding `date`
export function bucketStart(date: Date): number {
  return Math.floor(date.getTime() / 1000 / RUNE_PRICE_INTERVAL) * RUNE_PRICE_INTERVAL;
}

// The end (Unix seconds) of that bucket: the time of the price Midgard gives for it
export function bucketEnd(date: Date): number {
  return bucketStart(date) + RUNE_PRICE_INTERVAL;
}

function findBucket(intervals: any[], start: number, what: string): any {
  const bucket = intervals.find((item) => Number(item.startTime) === start);

  if (!bucket) {
    throw new Error(`[Midgard] no ${what} price for the bucket starting ${start}`);
  }

  return bucket;
}

// The bucket had ended when it was fetched; an open one has a partial price
function isFinal(bucket: { endTime: string }): boolean {
  return Number(bucket.endTime) * 1000 <= Date.now();
}

// Midgard answers '400 Bad Request: Unknown pool: <pool>' for a pool it has never had
function isUnknownPool(error: any): boolean {
  const body = error?.response?.data;
  return (
    error?.response?.status === 400 && /unknown pool/i.test(typeof body === "string" ? body : JSON.stringify(body))
  );
}

export class MidgardService {
  api: DefaultApi;

  // source: the store folder, e.g. 'midgard' or 'maya-midgard'
  private store: RecordStore;
  private source: string;
  private basePath: string;
  constructor(
    store: RecordStore = new RecordStore("_cache"),
    source: string = "midgard",
    basePath: string = API_URLS.midgard,
  ) {
    this.store = store;
    this.source = source;
    this.basePath = basePath;
    this.api = new DefaultApi(new Configuration({ basePath }), basePath, http);
  }

  async getActions(address: string): Promise<Action[]> {
    console.log(`[Midgard] getActions('${address}')`);

    return this.store.list(
      this.source,
      address,
      async () => ({
        data: await this.fetchActions(midgardAddress(address)),
        url: `${this.basePath}/v2/actions?address=${midgardAddress(address)}`,
      }),
      MIDGARD_LIST,
    );
  }

  // Price and swap-count records are filed by their bucket's start and given no date: an open bucket or window
  // always ends, so it is fetched again however old its action is (with the action's date it would count as stuck
  // after pendingStuckDays, docs/specs/snapshots.md)
  // RUNE's USD price in the 5-minute bucket holding `date`, as a `<source>-rune-price` record
  async getRunePrice(date: Date): Promise<RunePrice> {
    const start = bucketStart(date);
    const url = `${this.basePath}/v2/history/rune?interval=5min&from=${start}&to=${start + RUNE_PRICE_INTERVAL}`;

    return this.store.record<RunePrice>(
      `${this.source}-rune-price`,
      String(start),
      async () => {
        const bucket = findBucket((await http.get(url)).data.intervals, start, "RUNE");
        return {
          data: {
            startTime: bucket.startTime,
            endTime: bucket.endTime,
            runePriceUSD: bucket.runePriceUSD,
            final: isFinal(bucket),
          },
          url,
        };
      },
      RUNE_PRICE_RULES,
    );
  }

  // CACAO's USD price in the 5-minute bucket holding `date` (Maya Midgard), as a `<source>-cacao-price` record
  async getCacaoPrice(date: Date): Promise<CacaoPrice> {
    const start = bucketStart(date);
    const url = `${this.basePath}/v2/history/cacao?interval=5min&from=${start}&to=${start + RUNE_PRICE_INTERVAL}`;

    return this.store.record<CacaoPrice>(
      `${this.source}-cacao-price`,
      String(start),
      async () => {
        const bucket = findBucket((await http.get(url)).data.intervals, start, "CACAO");
        return {
          data: {
            startTime: bucket.startTime,
            endTime: bucket.endTime,
            cacaoPriceUSD: bucket.cacaoPriceUSD,
            final: isFinal(bucket),
          },
          url,
        };
      },
      CACAO_PRICE_RULES,
    );
  }

  // A pool's USD price (assetPriceUSD) in the 5-minute bucket holding `date`, as a `<source>-pool-price` record keyed
  // '<pool>.<bucket start>' (docs/specs/prices.md). A pool Midgard does not know is stored with no price.
  async getPoolPrice(pool: string, date: Date): Promise<PoolPrice> {
    const start = bucketStart(date);
    const url = `${this.basePath}/v2/history/depths/${pool}?interval=5min&from=${start}&to=${start + RUNE_PRICE_INTERVAL}`;

    return this.store.record<PoolPrice>(
      `${this.source}-pool-price`,
      `${pool}.${start}`,
      async () => {
        const end = String(start + RUNE_PRICE_INTERVAL);
        let intervals;

        try {
          intervals = (await http.get(url)).data.intervals;
        } catch (error: any) {
          if (isUnknownPool(error)) {
            return { data: { pool, startTime: String(start), endTime: end, assetPriceUSD: "", final: true }, url };
          }

          throw error;
        }

        const bucket = findBucket(intervals, start, pool);
        return {
          data: {
            pool,
            startTime: bucket.startTime,
            endTime: bucket.endTime,
            assetPriceUSD: bucket.assetPriceUSD,
            final: isFinal(bucket),
          },
          url,
        };
      },
      POOL_PRICE_RULES,
    );
  }

  // How many times a pool was swapped in the 24 hours before the bucket holding `date` and in the 24 hours after
  // it, as a `<source>-pool-swaps` record keyed '<pool>.<bucket start>' (docs/specs/prices.md, Frozen pools)
  async getPoolSwaps(pool: string, date: Date): Promise<PoolSwaps> {
    const start = bucketStart(date);
    const url = (from: number, to: number) => `${this.basePath}/v2/history/swaps?pool=${pool}&from=${from}&to=${to}`;
    const count = async (from: number, to: number) => {
      const total = (await http.get(url(from, to))).data?.meta?.totalCount;

      if (total === undefined) {
        throw new Error(`[Midgard] no swap count for ${pool} from ${from} to ${to}`);
      }

      return String(total);
    };

    return this.store.record<PoolSwaps>(
      `${this.source}-pool-swaps`,
      `${pool}.${start}`,
      async () => {
        const end = start + SWAPS_WINDOW;
        return {
          data: {
            pool,
            startTime: String(start),
            before: await count(start - SWAPS_WINDOW, start),
            after: await count(start, end),
            final: isFinal({ endTime: String(end) }),
          },
          url: url(start - SWAPS_WINDOW, end),
        };
      },
      POOL_SWAPS_RULES,
    );
  }

  // Pages with Midgard's cursor: each page's `meta.nextPageToken` names where the next one starts, so actions added
  // while the list is fetched don't shift items between pages (offset paging did, and was capped at 101 pages).
  // The list ends at an empty token or an empty page. The token is a 64-bit integer, past what a JS number holds
  // exactly, so it is sent as the string Midgard returned (the xchainjs client types it as a number). Each page is
  // retried on its own, so a transient error doesn't restart the list; once its retries are spent, the error is
  // not transient, so the store doesn't restart the list either. A page with no `actions` array (e.g. a gateway's
  // error page answered with 200) is an error, not the end of the list. `count` is only a check: Midgard leaves it
  // out of cursor pages and answers -1 for some addresses.
  private async fetchActions(address: string): Promise<Action[]> {
    let actions: Action[] = [];
    let count: number | undefined;
    let token = "";

    for (let page = 0; ; page++) {
      const params = new URLSearchParams({ address, limit: String(ACTIONS_PAGE) });

      if (token) {
        params.set("nextPageToken", token);
      }

      const url = `${this.basePath}/v2/actions?${params}`;
      let data: any;

      try {
        data = (await withRetry(() => http.get(url), `${this.source} actions page ${page}`)).data;
      } catch (error: any) {
        const status = error?.response?.status;
        const reason = status ? `HTTP ${status}` : (error?.code ?? error?.cause?.code ?? error?.message);
        throw new FetchError(`[Midgard] actions of ${address}, page ${page}: ${reason}`);
      }

      if (!Array.isArray(data?.actions)) {
        throw new FetchError(`[Midgard] actions of ${address}, page ${page}: no actions in the answer`);
      }

      const pageActions: Action[] = data.actions;

      if (page === 0 && data?.count !== undefined) {
        count = parseInt(data.count);
      }

      actions = actions.concat(pageActions);

      if (pageActions.length > 0) {
        console.log(
          `[Midgard] page ${page}: ${pageActions.length} actions, back to ${new Date(parseInt(pageActions[pageActions.length - 1].date) / 1e6).toISOString()}`,
        );
      }

      const next = data.meta?.nextPageToken ?? "";

      if (pageActions.length === 0 || !next) {
        break;
      }

      if (next === token) {
        throw new Error(`[Midgard] actions of ${address}: page ${page} gave the same nextPageToken ${next} again`);
      }

      token = next;
    }

    if (count !== undefined && count >= 0 && count !== actions.length) {
      console.log(`[Midgard] actions of ${address}: Midgard counted ${count}, the pages gave ${actions.length}`);
    }

    return actions;
  }
}
