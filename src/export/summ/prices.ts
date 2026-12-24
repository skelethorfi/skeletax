import type { Activity, Leg } from "../../domain/Activity.ts";
import { formatAmount, formatPrice, parseDecimal } from "../../domain/Amount.ts";
import type { MayaLiquidityAuction } from "../../config/ITaxConfig.ts";
import type { SummRow } from "./csv/index.ts";
import { auctionAdds } from "./liquidity.ts";

// Which rows carry a reference price (docs/specs/prices.md): 'all' (default) fills every row whose asset has a
// price; 'swaps' leaves the rows as the mappers make them
export const REFERENCE_PRICES = ["swaps", "all"] as const;
export type ReferencePrices = (typeof REFERENCE_PRICES)[number];

// What a Maya liquidity-auction position is valued from besides its own activity (docs/specs/prices.md)
export interface AuctionContext {
  deposits: Activity[];
  treatment?: MayaLiquidityAuction;
}

// The row with the USD price of its leg's asset at the activity's time, when it has none yet. A price helper never
// gets one: it is there for Summ's own value. A position is valued by what went in or came out, and so is what a TCY
// claim gave up (a synth, frozen with ThorFi, is worth the TCY paid for it, not its pool's price).
export function withReferencePrice(row: SummRow, activity: Activity, auction?: AuctionContext): SummRow {
  if (row.referencePricePerUnit || !row.trace || row.trace.role === "price-helper") {
    return row;
  }

  const item = legOf(activity, row.trace.role, row.trace.asset);
  const usd = !item
    ? undefined
    : item.asset.kind === "position" ||
        (activity.kind === "tcy.claim" && item.direction === "out" && item.role === "principal")
      ? positionPrice(activity, item, auction)
      : priceOf(activity, item);
  return usd ? { ...row, referencePricePerUnit: usd, referencePriceCurrency: "USD" } : row;
}

// The leg a row records: legTrace names it by its role ('in'/'out' for a principal) and asset. A row of another
// role (e.g. what a refund did not return) takes the asset's price.
function legOf(activity: Activity, role: string, asset?: string): Leg | undefined {
  const legRole = (item: Leg) => (item.role === "principal" ? item.direction : item.role);
  const byAsset = activity.legs.filter((item) => item.asset.notation === asset);
  return byAsset.find((item) => legRole(item) === role) ?? byAsset.find((item) => item.asset.kind !== "position");
}

function priceOf(activity: Activity, item: Leg): string | undefined {
  return activity.prices.find((price) => price.asset.notation === item.asset.notation)?.usd;
}

// A position's USD value per unit: the other side's principal legs (the deposits of an add, the assets paid out of
// a withdrawal, the TCY of a claim), each at its price, over the units. None when any of them has no price.
function positionPrice(activity: Activity, position: Leg, auction?: AuctionContext): string | undefined {
  if (activity.status !== "success") {
    return undefined;
  }

  if (activity.kind === "lp.auction.position") {
    return auctionPositionPrice(activity, position, auction);
  }

  const others = activity.legs.filter(
    (item) => item.role === "principal" && item.direction !== position.direction && item.asset.kind !== "position",
  );
  return valuePerUnit(
    others.map((item) => ({ item, usd: priceOf(activity, item) })),
    position,
  );
}

// A Maya liquidity-auction position's value per unit: its add-liquidity rows (docs/specs/maya.md), each at its own
// time's price. That is each deposit found and, with 'income', what the auction supplied. None when the deposits were
// not found, or are more than the position's side: what the position cost is then not known here.
function auctionPositionPrice(activity: Activity, position: Leg, auction?: AuctionContext): string | undefined {
  if (!auction?.treatment || auction.deposits.length === 0) {
    return undefined;
  }

  const deposits = auction.deposits.map((deposit) => {
    const item = deposit.legs.find((each) => each.role === "principal")!;
    return { item, usd: priceOf(deposit, item) };
  });
  const deposited = deposits.reduce((sum, { item }) => sum + item.amount.base, 0n);
  const side = parseDecimal(activity.details.side);
  const [decimals] = deposits.map(({ item }) => item.amount.decimals);

  // `side` has only the decimals it is written with, so each is raised by the other's
  if (deposited * 10n ** BigInt(side.decimals) > side.base * 10n ** BigInt(decimals)) {
    return undefined;
  }

  const adds = auctionAdds(activity, auction.treatment).map((item) => ({ item, usd: priceOf(activity, item) }));
  return valuePerUnit([...deposits, ...adds], position);
}

// Σ amount × price over the position's units
function valuePerUnit(parts: { item: Leg; usd?: string }[], position: Leg): string | undefined {
  const units = Number(formatAmount(position.amount));

  if (parts.length === 0 || parts.some(({ usd }) => !usd) || !(units > 0)) {
    return undefined;
  }

  const value = parts.reduce((sum, { item, usd }) => sum + Number(formatAmount(item.amount)) * Number(usd), 0);
  return formatPrice(value / units);
}
