import { API_URLS } from "../../config/apiUrls.ts";
import { http } from "../http.ts";
import { RecordStore } from "../store/RecordStore.ts";
import { FIN_CANDLE_RULES, type FinCandle } from "../store/Sources.ts";
import { bucketStart } from "../thorchain/MidgardService.ts";

// bRUNE's price key in a bundle's usdPrices, and its price's source (docs/specs/prices.md, bRUNE)
export const BRUNE_PRICE_KEY = "THOR.BRUNE";
export const BRUNE_PRICE_SOURCE = "rujira:fin.candles+midgard:history.rune";

// Rujira FIN's bRUNE/RUNE pair (base x/brune, quote THOR.RUNE), from Rujira's API (its `fin` pair list)
export const BRUNE_PAIR = "thor1vk6trmz42cjrh4zcxczeaacnsv3snv4f22x8ccu203dqde7vtaxsyevlec";
// The pair's first trade: its first candle. Before it there is no FIN price, and bRUNE takes RUNE's.
export const BRUNE_FIRST_CANDLE = Date.parse("2026-01-30T13:00:00Z") / 1000;

const BUCKET = 300;
const DAY = 86400;
// How long after a bucket's end the indexer may still add a trade to it
const SETTLE = 15 * 60;
// Prices are 12-decimal fixed point (Rujira's API writes a Decimal as an integer times 10^12)
const SCALE = 12;

interface Candle {
  bin: string;
  close: string;
}

// bRUNE's price in RUNE at a time, from FIN's 5-minute candles (docs/specs/prices.md, bRUNE), as a
// `rujira-fin-candle` record. FIN's indexer writes a candle for every bucket, carrying the last close into one with
// no trade, so the latest candle at or before the bucket is FIN's price then, however long ago its trade was.
export class FinCandles {
  private store: RecordStore;
  private url: string;
  constructor(store: RecordStore, url: string = API_URLS.rujira) {
    this.store = store;
    this.url = url;
  }

  // RUNE per bRUNE as a decimal string, '' before the pair's first trade, or undefined when replaying a run made
  // before this source (such a run read nothing from it)
  async bruneRunePrice(date: Date): Promise<string | undefined> {
    if (this.store.addedSinceReplay("rujira-fin-candle")) {
      return undefined;
    }

    const start = bucketStart(date);
    const candle = await this.store.record<FinCandle>(
      "rujira-fin-candle",
      `${BRUNE_PAIR}.${start}`,
      () => this.fetch(start),
      FIN_CANDLE_RULES,
    );
    return candle.close && fromFixed(candle.close);
  }

  private async fetch(start: number): Promise<{ data: FinCandle; url: string }> {
    const id = Buffer.from(`FinPair:${BRUNE_PAIR}`).toString("base64");
    const window = `resolution: "5", after: "${iso(start - DAY)}", before: "${iso(start + 2 * BUCKET)}"`;
    const query = `{ node(id: "${id}") { ... on FinPair { candles(${window}) { edges { node { bin close } } } } } }`;
    const url = `${this.url}?query=${encodeURIComponent(query)}`;
    const response = (await http.get(url)).data;
    const edges = response?.data?.node?.candles?.edges;

    if (!Array.isArray(edges)) {
      throw new Error(`Rujira API: no candles for FIN pair ${BRUNE_PAIR} (${JSON.stringify(response).slice(0, 200)})`);
    }

    const candles: Candle[] = edges.map((edge: any) => edge.node);
    const at = candles.filter((c) => Date.parse(c.bin) / 1000 <= start).sort((a, b) => b.bin.localeCompare(a.bin))[0];
    const later = candles.some((c) => Date.parse(c.bin) / 1000 > start);
    const settled = Date.now() / 1000 >= start + BUCKET + SETTLE;

    if (!at && start + BUCKET > BRUNE_FIRST_CANDLE) {
      // The indexer writes a candle every 5 minutes once the pair has traded: none in a day is a gap in its data
      throw new Error(`Rujira API: no FIN candle for bRUNE in the day before ${iso(start)}`);
    }

    return {
      data: {
        pair: BRUNE_PAIR,
        startTime: String(start),
        bin: at?.bin ?? "",
        close: at?.close ?? "",
        final: !at || (later && settled),
      },
      url,
    };
  }
}

const iso = (seconds: number) => new Date(seconds * 1000).toISOString().replace(".000Z", "Z");

// A 12-decimal fixed-point integer as a decimal string: "1011014228438" → "1.011014228438"
export function fromFixed(value: string): string {
  const digits = value.padStart(SCALE + 1, "0");
  const fraction = digits.slice(-SCALE).replace(/0+$/, "");
  return `${digits.slice(0, -SCALE)}${fraction ? `.${fraction}` : ""}`;
}
