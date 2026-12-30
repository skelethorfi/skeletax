import type { Activity } from "../../domain/Activity.ts";
import { type SummRow, SummRowType } from "./csv/index.ts";
import type { Protocol } from "../../domain/Protocol.ts";
import type { AccruedBondRewards } from "../../config/ITaxConfig.ts";
import type { Action } from "@xchainjs/xchain-midgard";
import type { RawBundle } from "../../sources/RawBundle.ts";
import { parseDecimal } from "../../domain/Amount.ts";
import { fee, leg, legTrace, named } from "./common.ts";

// One staking row: a bond deposits RUNE with the node, an unbond withdraws it. With accruedBondRewards =
// "income-on-unbond", what an unbond pays above the RUNE still bonded is a staking reward, in a row of its own
// (docs/specs/bond.md)
// The description names the request's txid, the tx the wallet sent (its gas leg's)
export function bondRows(activity: Activity, protocol: Protocol, accruedBondRewards?: AccruedBondRewards): SummRow[] {
  const principal = leg(activity, "principal");
  const isBond = activity.kind === "bond";
  const total = principal.amount;
  const bonded =
    isBond || !accruedBondRewards || activity.details.bonded === undefined
      ? total.base
      : toBase(activity.details.bonded, total.decimals);
  const returned = { ...total, base: bonded < total.base ? bonded : total.base };
  const reward = { ...total, base: total.base - returned.base };
  const { currency } = named(principal, protocol);

  const parts = [
    // Left out when an unbond paid rewards only
    {
      type: isBond ? SummRowType.StakingDeposit : SummRowType.StakingWithdrawal,
      label: isBond ? "Bond" : "Unbond",
      amount: returned,
      trace: legTrace(principal),
    },
    {
      type: SummRowType.Staking,
      label: "Bond reward",
      amount: reward,
      trace: { role: "reward", asset: principal.asset.notation },
    },
  ];
  const rows = reward.base === 0n ? parts.slice(0, 1) : returned.base === 0n ? parts.slice(1) : parts;

  return rows.map((part, index) => {
    const { amount, displayCurrency } = named(principal, protocol, part.amount);
    return {
      wallet: principal.wallet,
      timestamp: activity.time,
      type: part.type,
      baseCurrency: currency,
      baseAmount: amount,
      // The unbond's gas, once
      ...(index === 0 ? fee(activity, protocol) : { feeCurrency: "", feeAmount: "" }),
      from: isBond ? principal.wallet : protocol.counterparty,
      to: isBond ? protocol.counterparty : principal.wallet,
      blockchain: protocol.blockchain,
      trace: part.trace,
      description: `${index + 1}/${rows.length} - ${part.label} ${amount} ${displayCurrency} ${isBond ? "to" : "from"} ${activity.details.node}; ${leg(activity, "gas").txid ?? ""}`,
    };
  });
}

function toBase(text: string, decimals: number): bigint {
  const amount = parseDecimal(text);
  return amount.base * 10n ** BigInt(decimals - amount.decimals);
}

// The run summary's lines about bond rewards (docs/specs/bond.md)
export function bondRewardWarnings(
  { rewarded, unknown }: { rewarded: RawBundle[]; unknown: RawBundle[] },
  accruedBondRewards?: AccruedBondRewards,
): string[] {
  const txids = (bundles: RawBundle[]) => bundles.map((bundle) => (bundle.data as Action).in[0].txID).join(", ");

  if (!accruedBondRewards) {
    return rewarded.length
      ? [
          `WARN: ${rewarded.length} unbond(s) paid more RUNE than was bonded (${txids(rewarded)}): the rest is bond rewards, exported as part of the staking withdrawal. Set accruedBondRewards = "income-on-unbond" to export it as staking income (docs/specs/bond.md)`,
        ]
      : [];
  }

  return unknown.length
    ? [
        `WARN: ${unknown.length} unbond(s) exported without bond rewards, as what was bonded is not known (${txids(unknown)}; docs/specs/bond.md): if one paid rewards, enter them by hand`,
      ]
    : [];
}
