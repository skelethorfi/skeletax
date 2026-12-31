import type { Activity } from "../../domain/Activity.ts";
import { type SummRow, SummRowType } from "./csv/index.ts";
import type { Protocol } from "../../domain/Protocol.ts";
import type { AccruedBondRewards } from "../../config/ITaxConfig.ts";
import type { Action } from "@xchainjs/xchain-midgard";
import type { RawBundle } from "../../sources/RawBundle.ts";
import { type Amount, formatAmount, parseDecimal } from "../../domain/Amount.ts";
import { addressKey } from "../../utils/Address.ts";
import { fee, leg, legTrace, named } from "./common.ts";

// One staking row: a bond deposits RUNE with the node, an unbond withdraws it. With accruedBondRewards =
// "income-on-unbond", what an unbond pays above the RUNE still bonded is a staking reward, in a row of its own; with
// "income-at-each-churn" it was income when the churn added it, so only the bond comes back (docs/specs/bond.md)
// The description names the request's txid, the tx the wallet sent (its gas leg's)
export function bondRows(activity: Activity, protocol: Protocol, accruedBondRewards?: AccruedBondRewards): SummRow[] {
  const principal = leg(activity, "principal");
  const isBond = activity.kind === "bond";
  const isAtChurn = !isBond && accruedBondRewards === "income-at-each-churn";
  const total = principal.amount;
  const bonded =
    isBond || !accruedBondRewards || activity.details.bonded === undefined
      ? total.base
      : toBase(activity.details.bonded, total.decimals);
  // An unbond that left nothing paid back the whole bond, though less than it after a loss, which has a row of its own
  const isAll = isAtChurn && activity.details.emptied === "true";
  const returned = { ...total, base: isAll || bonded < total.base ? bonded : total.base };
  const reward = { ...total, base: isAtChurn ? 0n : total.base - returned.base };
  const { currency } = named(principal, protocol);

  if (isAtChurn && returned.base === 0n) {
    return [paidRewardsRow(activity, protocol)];
  }

  const paid = returned.base === total.base || !isAtChurn ? "" : `; paid ${formatAmount(total)} RUNE`;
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
      description: `${index + 1}/${rows.length} - ${part.label} ${amount} ${displayCurrency} ${isBond ? "to" : "from"} ${activity.details.node}${paid}; ${leg(activity, "gas").txid ?? ""}`,
    };
  });
}

// An unbond of rewards that were all income at their churns: only its gas is left to record
function paidRewardsRow(activity: Activity, protocol: Protocol): SummRow {
  const gas = leg(activity, "gas");
  const { currency, amount } = named(gas, protocol);

  return {
    wallet: gas.wallet,
    timestamp: activity.time,
    type: SummRowType.Fee,
    baseCurrency: currency,
    baseAmount: amount,
    from: gas.wallet,
    to: protocol.counterparty,
    blockchain: protocol.blockchain,
    trace: legTrace(gas),
    description: `1/1 - Fee: unbond from ${activity.details.node}; paid ${formatAmount(leg(activity, "principal").amount)} RUNE of rewards already counted as income; ${gas.txid ?? ""}`,
  };
}

// A reward a churn added to the bond, or RUNE taken from it: with accruedBondRewards = "income-at-each-churn"
export function bondChangeRows(activity: Activity, protocol: Protocol): SummRow[] {
  const isReward = activity.kind === "bond.reward";
  const change = leg(activity, isReward ? "reward" : "principal");
  const { currency, amount, displayCurrency } = named(change, protocol);
  const what = `${amount} ${displayCurrency} from ${activity.details.node}`;

  return [
    {
      wallet: change.wallet,
      timestamp: activity.time,
      type: isReward ? SummRowType.Staking : SummRowType.Lost,
      baseCurrency: currency,
      baseAmount: amount,
      from: isReward ? protocol.counterparty : change.wallet,
      to: isReward ? change.wallet : protocol.counterparty,
      blockchain: protocol.blockchain,
      trace: legTrace(change),
      description: `1/1 - ${isReward ? `Bond reward ${what}` : `Bond lost ${what} (slashing or the node's fees)`}; height ${activity.details.height}`,
    },
  ];
}

// How much more RUNE the rows give each wallet than it was paid, base units, with "income-at-each-churn": the rewards
// still in its bonds, less what was lost (docs/specs/run-summary.md, Balance check). Per node, an unbond settles no more
// than the reward and loss rows before it, and one that empties the bond settles all of them, so RUNE without a row
// still shows as a difference.
export function rewardsStillBonded(results: { activities: Activity[]; rows: SummRow[] }[]): Map<string, bigint> {
  const byNode = new Map<string, { wallet: string; base: bigint }>();
  const changes = results
    .flatMap(({ activities, rows }) => activities.map((activity) => ({ activity, rows })))
    .filter(({ activity }) => ["bond.reward", "bond.loss", "unbond"].includes(activity.kind))
    // An unbond after the reward or loss found with it
    .sort(
      (a, b) =>
        a.activity.time.getTime() - b.activity.time.getTime() ||
        Number(a.activity.kind === "unbond") - Number(b.activity.kind === "unbond"),
    );

  for (const { activity, rows } of changes) {
    const { wallet, amount } = leg(activity, activity.kind === "bond.reward" ? "reward" : "principal");
    const key = `${addressKey(wallet)}/${activity.details.node}`;
    const still = byNode.get(key)?.base ?? 0n;
    byNode.set(key, { wallet: addressKey(wallet), base: after(activity, rows, still, amount) });
  }

  const bonded = new Map<string, bigint>();
  byNode.forEach(({ wallet, base }) => bonded.set(wallet, (bonded.get(wallet) ?? 0n) + base));
  return bonded;
}

function after(activity: Activity, rows: SummRow[], still: bigint, { base, decimals }: Amount): bigint {
  if (activity.kind !== "unbond") {
    return activity.kind === "bond.reward" ? still + base : still - base;
  }

  const returned = rows
    .filter((row) => row.type === SummRowType.StakingWithdrawal)
    .reduce((sum, row) => sum + toBase(row.baseAmount, decimals), 0n);
  const rewards = base - returned;
  return activity.details.emptied === "true" || (still > 0n && rewards > still)
    ? 0n
    : still > 0n
      ? still - rewards
      : still;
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
          `WARN: ${rewarded.length} unbond(s) paid more RUNE than was bonded (${txids(rewarded)}): the rest is bond rewards, exported as part of the staking withdrawal. Set accruedBondRewards = "income-on-unbond" or "income-at-each-churn" to export it as staking income (docs/specs/bond.md)`,
        ]
      : [];
  }

  if (unknown.length && accruedBondRewards === "income-at-each-churn") {
    return [
      `WARN: ${unknown.length} unbond(s) exported whole, as what was bonded is not known (${txids(unknown)}; docs/specs/bond.md): one may include rewards already exported as income at a churn, so check it by hand`,
    ];
  }

  return unknown.length
    ? [
        `WARN: ${unknown.length} unbond(s) exported without bond rewards, as what was bonded is not known (${txids(unknown)}; docs/specs/bond.md): if one paid rewards, enter them by hand`,
      ]
    : [];
}
