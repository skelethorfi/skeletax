import { assetFromStringEx } from "@xchainjs/xchain-util";
import type { Activity, Price } from "../domain/Activity.ts";
import { formatPrice } from "../domain/Amount.ts";
import { type Asset, toAsset } from "../domain/Asset.ts";
import { getProtocol, MAYA, THORCHAIN } from "../domain/Protocol.ts";
import { interpret } from "../interpret/registry.ts";
import type { DefiLlamaService } from "./defillama/DefiLlamaService.ts";
import { getBundleDate, type RawBundle } from "./RawBundle.ts";
import { midgardActionKey } from "./store/Sources.ts";
import { parseMidgardDate } from "./thorchain/MidgardUtils.ts";
import { bucketEnd, bucketStart, type MidgardService } from "./thorchain/MidgardService.ts";

// Reference prices (docs/specs/prices.md): each asset's USD price at the 5-minute Midgard bucket of its action

const RUNE = THORCHAIN.nativeAsset;
const CACAO = MAYA.nativeAsset;
// The key bRUNE's price is kept under in usdPrices. Midgard has no pool THOR.BRUNE, so the key is only a label for the
// price, and the price is RUNE's: bRUNE is minted for one RUNE (prices.md, bRUNE). It is not a currency: the CSV's is
// Rujira.BRUNE (assets.md).
const BRUNE = "THOR.BRUNE";

// The x/ denoms with a price. Any other has none: a contract chooses the name freely, so x/tcy need not be THOR.TCY
const DENOM_KEYS: { [denom: string]: string } = { "X/RUJI": "THOR.RUJI", "X/BRUNE": BRUNE };

// What an asset is priced as: RUNE, CACAO, or a pool (synths, trade and secured assets as their L1 asset's pool;
// x/ruji as THOR.RUJI). None for a position, whose price is derived from its assets.
export function priceKey(asset: Asset): string | undefined {
  if (asset.kind === "position") {
    return undefined;
  }

  const notation = asset.notation.toUpperCase();

  if (notation.startsWith("X/")) {
    return DENOM_KEYS[notation];
  }

  if (asset.kind === "synth" || asset.kind === "trade" || asset.kind === "secured") {
    const { chain, symbol } = assetFromStringEx(asset.notation);
    return `${chain}.${symbol}`.toUpperCase();
  }

  // Midgard names pools CHAIN.SYMBOL: any other notation with a path (an ibc/ or factory/ denom) is no pool
  return notation.includes("/") ? undefined : notation;
}

// Where a price key's price comes from, as an activity's price source
function sourceOf(key: string, protocolSource: string, frozenPools: string[] = []): string {
  return frozenPools.includes(key)
    ? "defillama:prices.historical"
    : key === RUNE || key === BRUNE
      ? "midgard:history.rune"
      : key === CACAO
        ? "maya-midgard:history.cacao"
        : `${protocolSource}:history.depths`;
}

// The prices a bundle carries, as each activity's prices for the legs they price. An activity at the bundle's own
// bucket gets usdPrices; a Maya auction's deposits, at other times, each their own (inboundUsdPrices).
export function withBundlePrices(activities: Activity[], bundle: RawBundle): Activity[] {
  const bucket = bucketStart(getBundleDate(bundle));
  const protocolSource = bundle.protocol === THORCHAIN.id ? "midgard" : `${bundle.protocol}-midgard`;
  const ofInbound = new Map(
    (bundle.inbounds ?? []).map((send, i) => [`midgard/${midgardActionKey(send)}`, bundle.inboundUsdPrices?.[i]]),
  );

  return activities.map((activity) => {
    const usdPrices = ofInbound.has(activity.id)
      ? ofInbound.get(activity.id)
      : bucketStart(activity.time) === bucket
        ? bundle.usdPrices
        : undefined;

    if (!usdPrices) {
      return activity;
    }

    const prices: Price[] = [];

    for (const leg of activity.legs) {
      const key = priceKey(leg.asset);
      const usd = key ? usdPrices[key] : undefined;
      const source = key ? sourceOf(key, protocolSource, bundle.frozenPools) : "";
      const has = (price: Price) => price.asset.notation === leg.asset.notation;

      // Once per asset; and not again when the interpreter gave it from the same source (a bRUNE liquid bond)
      if (usd && !prices.some(has) && !activity.prices.some((price) => has(price) && price.source === source)) {
        prices.push({ asset: leg.asset, usd, source });
      }
    }

    return prices.length ? { ...activity, prices: [...activity.prices, ...prices] } : activity;
  });
}

// Fetches the prices of each bundle's legs into the bundle (usdPrices). midgards: each protocol's Midgard; RUNE is
// always THORChain's, CACAO always Maya's.
export class PriceSource {
  private midgards: Map<string, MidgardService>;
  private defillama: DefiLlamaService;
  constructor(midgards: Map<string, MidgardService>, defillama: DefiLlamaService) {
    this.midgards = midgards;
    this.defillama = defillama;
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
    const frozenPools: string[] = [];

    for (const key of [...keys].sort()) {
      const { usd, frozen } = await this.price(key, bundle.protocol, time);

      if (usd) {
        usdPrices[key] = usd;

        if (frozen) {
          frozenPools.push(key);
        }
      }
    }

    const loanOpenUsdPrices = await this.loanOpenPrices(bundle);
    return {
      ...bundle,
      ...(Object.keys(usdPrices).length ? { usdPrices, ...(frozenPools.length ? { frozenPools } : {}) } : {}),
      ...(Object.keys(loanOpenUsdPrices).length ? { loanOpenUsdPrices } : {}),
    };
  }

  // What the collateral of the loans behind a TCY claim was worth at each open, as on the open's own rows
  // (docs/specs/loans.md)
  private async loanOpenPrices(bundle: RawBundle): Promise<Record<string, string>> {
    const prices: Record<string, string> = {};

    for (const loan of bundle.tcyClaim?.openLoans ?? []) {
      const key = priceKey(toAsset(loan.collateralAsset));

      for (const open of key ? loan.opens : []) {
        const { usd } = await this.price(key!, bundle.protocol, parseMidgardDate(open.date));

        if (usd) {
          prices[open.txid] = usd;
        }
      }
    }

    return prices;
  }

  // A USD price, or none: '0' (no pool yet), '' (unknown pool), no Midgard for the protocol, or a frozen pool whose
  // coin has no dated price
  private async price(key: string, protocol: string, time: Date): Promise<{ usd?: string; frozen?: boolean }> {
    key = key === BRUNE ? RUNE : key;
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
      // pools): its coin's dated market price is used instead, at the end of the bucket like the pool's. Until the
      // day after has ended it is judged on the day before; a later run fetches it again.
      if (usd && Number(usd) > 0) {
        const swaps = await midgard.getPoolSwaps(key, time);

        if (!(Number(swaps.before) > 0 && (!swaps.final || Number(swaps.after) > 0))) {
          const price = await this.defillama.getPoolCoinPrice(key, bucketEnd(time));
          return price && price > 0 ? { usd: formatPrice(price), frozen: true } : {};
        }
      }
    }

    return usd && Number(usd) > 0 ? { usd } : {};
  }
}
