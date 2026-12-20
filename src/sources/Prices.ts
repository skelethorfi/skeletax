import { assetFromStringEx } from "@xchainjs/xchain-util";
import type { Activity, Price } from "../domain/Activity.ts";
import type { Asset } from "../domain/Asset.ts";
import { getProtocol, MAYA, THORCHAIN } from "../domain/Protocol.ts";
import { interpret } from "../interpret/registry.ts";
import { getBundleDate, type RawBundle } from "./RawBundle.ts";
import { BRUNE_PRICE_KEY, BRUNE_PRICE_SOURCE, type FinCandles } from "./rujira/FinCandles.ts";
import { bucketStart, type MidgardService } from "./thorchain/MidgardService.ts";

// Reference prices (docs/specs/prices.md): each asset's USD price at the 5-minute Midgard bucket of its action

const RUNE = THORCHAIN.nativeAsset;
const CACAO = MAYA.nativeAsset;
// Rujira's bRUNE (x/brune): no Midgard pool; FIN's price in RUNE times RUNE's (docs/specs/prices.md, bRUNE)
const BRUNE = BRUNE_PRICE_KEY;

// What an asset is priced as: RUNE, CACAO, or a pool (synths, trade and secured assets as their L1 asset's pool;
// a Rujira denom x/<name> as THOR.<NAME>). None for a position, whose price is derived from its assets.
export function priceKey(asset: Asset): string | undefined {
  if (asset.kind === "position") {
    return undefined;
  }

  const notation = asset.notation.toUpperCase();

  // A denom with a path of its own (e.g. x/staking-x/ruji) is no pool
  if (notation.startsWith("X/")) {
    return notation.slice(2).includes("/") ? undefined : `THOR.${notation.slice(2)}`;
  }

  if (asset.kind === "synth" || asset.kind === "trade" || asset.kind === "secured") {
    const { chain, symbol } = assetFromStringEx(asset.notation);
    return `${chain}.${symbol}`.toUpperCase();
  }

  // Midgard names pools CHAIN.SYMBOL: any other notation with a path (an ibc/ or factory/ denom) is no pool
  return notation.includes("/") ? undefined : notation;
}

// Where a price key's price comes from, as an activity's price source
function sourceOf(key: string, protocolSource: string): string {
  return key === RUNE
    ? "midgard:history.rune"
    : key === BRUNE
      ? BRUNE_PRICE_SOURCE
      : key === CACAO
        ? "maya-midgard:history.cacao"
        : `${protocolSource}:history.depths`;
}

// The prices a bundle carries (usdPrices), as each activity's prices for the legs they price. Only an activity at
// the bundle's own bucket gets them (a Maya auction's deposits are at other times).
export function withBundlePrices(activities: Activity[], bundle: RawBundle): Activity[] {
  const usdPrices = bundle.usdPrices;

  if (!usdPrices) {
    return activities;
  }

  const bucket = bucketStart(getBundleDate(bundle));
  const protocolSource = bundle.protocol === THORCHAIN.id ? "midgard" : `${bundle.protocol}-midgard`;

  return activities.map((activity) => {
    if (bucketStart(activity.time) !== bucket) {
      return activity;
    }

    const prices: Price[] = [];

    for (const leg of activity.legs) {
      const key = priceKey(leg.asset);
      const usd = key ? usdPrices[key] : undefined;

      const source = key && sourceOf(key, protocolSource);
      const has = (price: Price) => price.asset.notation === leg.asset.notation;
      // Once per asset; and not again when the interpreter gave it from the same source (a bRUNE liquid bond)
      if (usd && !prices.some(has) && !activity.prices.some((price) => has(price) && price.source === source)) {
        prices.push({ asset: leg.asset, usd, source: source! });
      }
    }

    return prices.length ? { ...activity, prices: [...activity.prices, ...prices] } : activity;
  });
}

// Fetches the prices of each bundle's legs into the bundle (usdPrices). midgards: each protocol's Midgard; RUNE is
// always THORChain's, CACAO always Maya's. finCandles: bRUNE's price in RUNE; without it, or replaying a run made
// before it, bRUNE gets no price, as before.
export class PriceSource {
  private midgards: Map<string, MidgardService>;
  private finCandles?: FinCandles;
  // bRUNE priced at 1 RUNE: before FIN's bRUNE/RUNE pair traded
  private bruneAtRune = 0;
  constructor(midgards: Map<string, MidgardService>, finCandles?: FinCandles) {
    this.midgards = midgards;
    this.finCandles = finCandles;
  }

  // What the run should say: how many bRUNE prices had no FIN price and took RUNE's
  warnings(): string[] {
    return this.bruneAtRune
      ? [`${this.bruneAtRune} bRUNE prices are RUNE's: before FIN's bRUNE/RUNE pair had traded (docs/specs/prices.md)`]
      : [];
  }

  async add(bundle: RawBundle): Promise<RawBundle> {
    const time = getBundleDate(bundle);
    const bucket = bucketStart(time);
    const keys = new Set<string>();

    for (const activity of interpret(bundle, getProtocol(bundle.protocol)).activities) {
      if (bucketStart(activity.time) === bucket) {
        // A token an aggregator delivered is valued by what was given up, not by a pool (prices.md)
        activity.legs
          .filter((leg) => !(activity.details.paidVia && leg.role === "principal" && leg.direction === "in"))
          .map((leg) => priceKey(leg.asset))
          .forEach((key) => key && keys.add(key));
      }
    }

    const usdPrices: Record<string, string> = {};

    for (const key of [...keys].sort()) {
      const usd = await this.price(key, bundle.protocol, time);

      if (usd) {
        usdPrices[key] = usd;
      }
    }

    return Object.keys(usdPrices).length ? { ...bundle, usdPrices } : bundle;
  }

  // A USD price, or none: '0' (no pool yet), '' (unknown pool) or no Midgard for the protocol
  private async price(key: string, protocol: string, time: Date): Promise<string | undefined> {
    if (key === BRUNE) {
      return this.brunePrice(time);
    }

    const midgard = this.midgards.get(key === RUNE ? THORCHAIN.id : key === CACAO ? MAYA.id : protocol);
    let usd: string | undefined;

    if (!midgard) {
      usd = undefined;
    } else if (key === RUNE) {
      usd = (await midgard.getRunePrice(time)).runePriceUSD;
    } else if (key === CACAO) {
      usd = (await midgard.getCacaoPrice(time)).cacaoPriceUSD;
    } else {
      usd = (await midgard.getPoolPrice(key, time)).assetPriceUSD;

      // A pool nothing swapped in the day before or the day after has a frozen price (docs/specs/prices.md, Frozen
      // pools). Until the day after has ended it is judged on the day before; a later run fetches it again.
      if (usd && Number(usd) > 0) {
        const swaps = await midgard.getPoolSwaps(key, time);
        usd = Number(swaps.before) > 0 && (!swaps.final || Number(swaps.after) > 0) ? usd : undefined;
      }
    }

    return usd && Number(usd) > 0 ? usd : undefined;
  }

  // bRUNE: FIN's price in RUNE times RUNE's USD price at the bucket; RUNE's before the pair traded
  private async brunePrice(time: Date): Promise<string | undefined> {
    const inRune = await this.finCandles?.bruneRunePrice(time);
    const rune = inRune === undefined ? undefined : await this.price(RUNE, THORCHAIN.id, time);

    if (inRune === undefined || !rune) {
      return undefined;
    }

    if (!inRune) {
      this.bruneAtRune++;
      return rune;
    }

    return String(Number(rune) * Number(inRune));
  }
}
