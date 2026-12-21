import type { Activity, Leg } from "../../domain/Activity.ts";
import { formatAmount } from "../../domain/Amount.ts";
import { type SummRow, SummRowType } from "./csv/index.ts";
import { parseMidgardAsset } from "../../sources/thorchain/MidgardUtils.ts";
import { formatBlockchain, type Protocol } from "../../domain/Protocol.ts";
import { findLeg, leg, legTrace, plusSeconds, referencePrice } from "./common.ts";
import { formatPrice } from "./prices.ts";

// Rujira rows (docs/specs/rujira.md): an account bond is a staking deposit; liquid bonds, FIN swaps and merges are trades

// The fee columns when the wasm call paid gas; none at all otherwise
function feeIfPaid(activity: Activity, protocol: Protocol): Pick<SummRow, "feeCurrency" | "feeAmount"> {
  const gas = findLeg(activity, "gas");
  return gas
    ? { feeCurrency: parseMidgardAsset(gas.asset.notation, protocol).currency, feeAmount: formatAmount(gas.amount) }
    : {};
}

// A leg's asset as the CSV names it; a merge position is RujiraMerge.<chain>.<asset>, counted in pool shares
function name(item: Leg, protocol: Protocol): { currency: string; displayCurrency: string } {
  const { currency, displayCurrency } = parseMidgardAsset(item.asset.notation, protocol);

  return item.asset.position === "merge"
    ? {
        currency: `RujiraMerge.${protocol.nativeChain}.${currency}`,
        displayCurrency: `${displayCurrency} merge shares`,
      }
    : { currency, displayCurrency };
}

export function rujiraStakeRows(activity: Activity, protocol: Protocol): SummRow[] {
  const funds = leg(activity, "principal", "out");
  const { currency, displayCurrency } = name(funds, protocol);
  const amount = formatAmount(funds.amount);
  const time = activity.time;

  return [
    {
      wallet: funds.wallet,
      timestamp: time,
      type: SummRowType.StakingDeposit,
      baseCurrency: currency,
      baseAmount: amount,
      ...feeIfPaid(activity, protocol),
      from: funds.wallet,
      to: protocol.counterparty,
      blockchain: formatBlockchain(protocol.nativeChain),
      trace: legTrace(funds),
      description: `1/1 - Rujira Account bond ${amount} ${displayCurrency}; ${funds.txid ?? ""}`,
    },
  ];
}

// A trade made inside one THORChain tx is one sell row: Summ values it from whichever side it has a price for, as
// a trade-out/trade-in pair is only joined (and the received side valued) when Summ prices both (rujira.md). A
// merge keeps the pair for now.
const TRADES: { [kind: string]: { label: string; sell: boolean } } = {
  "rujira.liquid.bond": { label: "Liquid bond", sell: true },
  "rujira.fin.trade": { label: "FIN swap", sell: true },
  "rujira.merge.deposit": { label: "Merge deposit", sell: false },
  "rujira.merge.withdraw": { label: "Merge withdraw", sell: false },
};

const BRUNE = "X/BRUNE";

// bRUNE sold for an asset with a price (RUNE on FIN): the value of what came in per bRUNE sent. The trade's own rate,
// so proceeds and the cost base of what came in are one value, not bRUNE at 1 RUNE against RUNE at its price
// (prices.md, bRUNE). Not when what came in has no price (a liquid bond's receipt token): the bRUNE price then.
function valueOfWhatCameIn(
  activity: Activity,
  sent: Leg,
  received: Leg,
  sentAmount: string,
  receivedAmount: string,
): Pick<SummRow, "referencePricePerUnit" | "referencePriceCurrency"> | undefined {
  const usd = activity.prices.find((price) => price.asset.notation === received.asset.notation)?.usd;
  const value = Number(receivedAmount) * Number(usd);

  return sent.asset.notation === BRUNE && usd && value > 0 && Number(sentAmount) > 0
    ? { referencePricePerUnit: formatPrice(value / Number(sentAmount)), referencePriceCurrency: "USD" }
    : undefined;
}

// A sell row, or a trade-out carrying the fee and the trade-in 10 s later; an amount returned unfilled is netted off
export function rujiraTradeRows(activity: Activity, protocol: Protocol): SummRow[] {
  const { label, sell } = TRADES[activity.kind];
  const sent = leg(activity, "principal", "out");
  const received = leg(activity, "principal", "in");
  const returned = findLeg(activity, "returned");
  const input = {
    ...name(sent, protocol),
    amount: formatAmount({ ...sent.amount, base: sent.amount.base - (returned?.amount.base ?? 0n) }),
  };
  const output = { ...name(received, protocol), amount: formatAmount(received.amount) };
  const description = `Rujira ${label} ${input.amount} ${input.displayCurrency} to ${output.amount} ${output.displayCurrency}; ${sent.txid ?? ""}`;
  const time = activity.time;
  const blockchain = formatBlockchain(protocol.nativeChain);

  if (sell) {
    return [
      {
        wallet: sent.wallet,
        timestamp: time,
        type: SummRowType.Sell,
        baseCurrency: input.currency,
        baseAmount: input.amount,
        quoteCurrency: output.currency,
        quoteAmount: output.amount,
        ...feeIfPaid(activity, protocol),
        // e.g. bRUNE, which Summ has no price for
        ...(valueOfWhatCameIn(activity, sent, received, input.amount, output.amount) ??
          referencePrice(activity, "midgard:history.rune", sent.asset.notation)),
        from: sent.wallet,
        to: sent.wallet,
        blockchain,
        trace: { ...legTrace(sent), quoteAsset: received.asset.notation },
        description: `1/1 - ${description}`,
      },
    ];
  }

  return [
    {
      wallet: sent.wallet,
      timestamp: time,
      type: SummRowType.BridgeTradeOut,
      baseCurrency: input.currency,
      baseAmount: input.amount,
      quoteCurrency: output.currency,
      quoteAmount: output.amount,
      ...feeIfPaid(activity, protocol),
      from: sent.wallet,
      to: protocol.counterparty,
      blockchain,
      trace: legTrace(sent),
      description: `1/2 - ${description}`,
    },
    {
      wallet: sent.wallet,
      timestamp: plusSeconds(activity.time, 10),
      type: SummRowType.BridgeTradeIn,
      baseCurrency: output.currency,
      baseAmount: output.amount,
      from: protocol.counterparty,
      to: sent.wallet,
      blockchain,
      trace: legTrace(received),
      description: `2/2 - ${description}`,
    },
  ];
}
