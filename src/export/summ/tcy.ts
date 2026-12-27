import type { Activity, Leg } from "../../domain/Activity.ts";
import { formatAmount, formatPrice } from "../../domain/Amount.ts";
import { type SummRow, SummRowType } from "./csv/index.ts";
import { parseMidgardAsset } from "../../sources/thorchain/MidgardUtils.ts";
import { formatBlockchain, type Protocol } from "../../domain/Protocol.ts";
import { LOAN_OPENS_PRICE } from "../../interpret/midgard/tcy.ts";
import { findLeg, leg, legTrace, named, plusSeconds, referencePrice } from "./common.ts";
import { getLpTokenName } from "./ThorchainUtils.ts";

// The fee columns from the gas leg, or no fee columns at all when there is none (as these rows always had)
function feeIfAny(activity: Activity, protocol: Protocol): Pick<SummRow, "feeCurrency" | "feeAmount"> {
  const gas = findLeg(activity, "gas");
  return gas
    ? { feeCurrency: parseMidgardAsset(gas.asset.notation, protocol).currency, feeAmount: formatAmount(gas.amount) }
    : {};
}

// A claim: the TCY received, then staked, since a claim stakes it (docs/specs/thorfi-collapse.md). A savers claim
// gives up the position for the TCY: the position returned, and the TCY received as what the position paid out. A synth
// claim gives up the synth held for the TCY, as a trade. A loan's claim ends the loan (loanClaimRows).
// The claim tx paid the native fee once, whichever entries it paid (docs/specs/thorfi-collapse.md, The claim tx and its fee): its own
// row, on the action that carries the gas leg, and none on the claim's rows
export function tcyClaimRows(activity: Activity, protocol: Protocol): SummRow[] {
  const gas = findLeg(activity, "gas");
  const fee: SummRow[] = gas
    ? [
        {
          wallet: gas.wallet,
          timestamp: activity.time,
          type: SummRowType.Fee,
          baseCurrency: parseMidgardAsset(gas.asset.notation, protocol).currency,
          baseAmount: formatAmount(gas.amount),
          from: gas.wallet,
          to: protocol.counterparty,
          blockchain: protocol.blockchain,
          trace: legTrace(gas),
          description: `Fee: TCY claim tx (it pays every claim-list entry of address ${activity.details.claimedFor}); ${gas.txid ?? ""}`,
        },
      ]
    : [];
  return [...fee, ...claimRows(activity, protocol)];
}

function claimRows(activity: Activity, protocol: Protocol): SummRow[] {
  const tcy = leg(activity, "principal", "in");
  const position = findLeg(activity, "principal", "out");
  const amount = formatAmount(tcy.amount);
  const currency = parseMidgardAsset(tcy.asset.notation, protocol).currency;
  const time = activity.time;
  const txid = tcy.txid ?? "";
  const claimedFor = activity.details.claimedFor;
  const staked: SummRow = {
    wallet: tcy.wallet,
    timestamp: plusSeconds(time, position ? 30 : 10),
    type: SummRowType.StakingDeposit,
    baseCurrency: currency,
    baseAmount: amount,
    from: tcy.wallet,
    to: protocol.counterparty,
    blockchain: protocol.blockchain,
    // Its own role: the same leg as the receive, another row
    trace: { ...legTrace(tcy), role: "stake" },
    description: `${position ? "3/3" : "2/2"} - Stake ${amount} TCY claimed (a claim stakes it); ${txid}`,
  };

  if (!position) {
    return [
      {
        wallet: tcy.wallet,
        timestamp: time,
        type: SummRowType.Receive,
        baseCurrency: currency,
        baseAmount: amount,
        from: protocol.counterparty,
        to: tcy.wallet,
        blockchain: protocol.blockchain,
        trace: legTrace(tcy),
        description: `1/2 - Claim ${amount} TCY for address ${claimedFor}; ${txid}`,
      },
      staked,
    ];
  }

  if (activity.details.claimFor === "loan") {
    return loanClaimRows(activity, protocol, position, staked);
  }

  if (activity.details.claimFor === "synth") {
    const synth = named(position, protocol);
    const by = claimedFor && claimedFor !== tcy.wallet ? ` of address ${claimedFor}` : "";
    const trade = `Give up ${synth.amount} Synth ${synth.displayCurrency}${by} for ${amount} TCY (TCY claim, ThorFi collapse)`;
    return [
      {
        wallet: position.wallet,
        timestamp: time,
        type: SummRowType.BridgeTradeOut,
        baseCurrency: synth.currency,
        baseAmount: synth.amount,
        quoteCurrency: currency,
        quoteAmount: amount,
        from: position.wallet,
        to: protocol.counterparty,
        blockchain: protocol.blockchain,
        trace: legTrace(position),
        description: `1/3 - ${trade}; ${txid}`,
      },
      {
        wallet: tcy.wallet,
        timestamp: plusSeconds(time, 10),
        type: SummRowType.BridgeTradeIn,
        baseCurrency: currency,
        baseAmount: amount,
        from: protocol.counterparty,
        to: tcy.wallet,
        blockchain: protocol.blockchain,
        trace: legTrace(tcy),
        description: `2/3 - ${trade}; ${txid}`,
      },
      {
        ...staked,
        timestamp: plusSeconds(time, 20),
        description: `3/3 - Stake ${amount} TCY claimed (a claim stakes it); ${txid}`,
      },
    ];
  }

  const token = getLpTokenName(position.asset.notation, protocol);
  return [
    {
      wallet: position.wallet,
      timestamp: time,
      type: SummRowType.ReturnLpToken,
      baseCurrency: token,
      baseAmount: formatAmount(position.amount),
      from: position.wallet,
      to: protocol.counterparty,
      blockchain: protocol.blockchain,
      trace: legTrace(position),
      description: `1/3 - Return LP token ${token} for a TCY claim (ThorFi collapse); ${txid}`,
    },
    {
      wallet: tcy.wallet,
      timestamp: plusSeconds(time, 20),
      type: SummRowType.RemoveLiquidity,
      baseCurrency: currency,
      baseAmount: amount,
      from: protocol.counterparty,
      to: tcy.wallet,
      blockchain: protocol.blockchain,
      trace: legTrace(tcy),
      description: `2/3 - Claim ${amount} TCY for ${token} of address ${claimedFor} (ThorFi collapse); ${txid}`,
    },
    staked,
  ];
}

// A loan's claim (docs/specs/loans.md, Loans open at the ThorFi collapse): the collateral comes back at its value when
// deposited, and is given up for the debt (a repayment) and the TCY (a trade), shared as the claim counted them: a
// dollar per TOR and per TCY. The trade is priced at what the TCY was worth. No tx of the collateral's chain moved it,
// so its rows have roles of their own, which say to upload them (files.ts, UPLOAD_ROLES)
function loanClaimRows(activity: Activity, protocol: Protocol, position: Leg, staked: SummRow): SummRow[] {
  const tcy = leg(activity, "principal", "in");
  const tcyUsd = activity.prices.find((price) => price.asset.notation === tcy.asset.notation)?.usd;

  if (!tcyUsd) {
    throw new Error(`${activity.id}: no TCY price for a loan's claim`);
  }

  const { base, decimals } = position.amount;
  const debt = Number(activity.details.debtTor);
  const claimed = Number(formatAmount(tcy.amount));
  const traded = { base: BigInt(Math.round((Number(base) * claimed) / (claimed + debt))), decimals };
  const repaid = { base: base - traded.base, decimals };
  const collateral = named(position, protocol);
  const received = named(tcy, protocol);
  // The price the claim counted the collateral at, in USD per unit sent
  const claimPrice = (claimed + debt) / Number(collateral.amount);
  const txid = tcy.txid ?? "";
  const loan = `${collateral.displayCurrency} loan of address ${activity.details.claimedFor}`;
  const trade = `Give up ${formatAmount(traded)} ${collateral.displayCurrency} collateral for ${received.amount} TCY (TCY claim, ThorFi collapse)`;
  const givenUp: Omit<SummRow, "timestamp" | "type" | "baseAmount"> = {
    wallet: position.wallet,
    baseCurrency: collateral.currency,
    from: position.wallet,
    to: protocol.counterparty,
    blockchain: formatBlockchain(collateral.blockchain),
    referencePriceCurrency: "USD",
  };

  const rows: SummRow[] = [
    {
      wallet: position.wallet,
      timestamp: activity.time,
      type: SummRowType.CollateralWithdrawal,
      baseCurrency: collateral.currency,
      baseAmount: collateral.amount,
      from: protocol.counterparty,
      to: position.wallet,
      blockchain: formatBlockchain(collateral.blockchain),
      trace: { ...legTrace(position), role: "loan-end-collateral" },
      ...referencePrice(activity, LOAN_OPENS_PRICE, position.asset.notation),
      description: `Release the collateral of the ${loan}, at its value when deposited`,
    },
    // No debt left: the whole collateral is for the TCY
    ...(repaid.base > 0n
      ? [
          {
            ...givenUp,
            timestamp: activity.time,
            type: SummRowType.LoanRepayment,
            baseAmount: formatAmount(repaid),
            referencePricePerUnit: formatPrice(claimPrice),
            trace: { ...legTrace(position), role: "loan-end-repayment" },
            description: `Give up ${formatAmount(repaid)} ${collateral.displayCurrency} collateral for the debt of ${activity.details.debtTor} TOR of the ${loan}`,
          },
        ]
      : []),
    {
      ...givenUp,
      timestamp: activity.time,
      type: SummRowType.BridgeTradeOut,
      baseAmount: formatAmount(traded),
      quoteCurrency: received.currency,
      quoteAmount: received.amount,
      referencePricePerUnit: formatPrice(claimPrice * Number(tcyUsd)),
      trace: { ...legTrace(position), role: "loan-end-trade" },
      description: trade,
    },
    {
      wallet: tcy.wallet,
      timestamp: activity.time,
      type: SummRowType.BridgeTradeIn,
      baseCurrency: received.currency,
      baseAmount: received.amount,
      from: protocol.counterparty,
      to: tcy.wallet,
      blockchain: protocol.blockchain,
      trace: legTrace(tcy),
      description: trade,
    },
    { ...staked, description: `Stake ${received.amount} TCY claimed (a claim stakes it)` },
  ];

  return rows.map((row, i) => ({
    ...row,
    timestamp: plusSeconds(activity.time, i * 10),
    description: `${i + 1}/${rows.length} - ${row.description}; ${txid}`,
  }));
}

export function tcyStakeRows(activity: Activity, protocol: Protocol): SummRow[] {
  const isStake = activity.kind === "tcy.stake";
  const tcy = leg(activity, "principal");
  const amount = formatAmount(tcy.amount);
  const time = activity.time;

  return [
    {
      wallet: tcy.wallet,
      timestamp: time,
      type: isStake ? SummRowType.StakingDeposit : SummRowType.StakingWithdrawal,
      baseCurrency: parseMidgardAsset(tcy.asset.notation, protocol).currency,
      baseAmount: amount,
      ...feeIfAny(activity, protocol),
      from: isStake ? tcy.wallet : protocol.counterparty,
      to: isStake ? protocol.counterparty : tcy.wallet,
      blockchain: protocol.blockchain,
      trace: legTrace(tcy),
      description: `1/1 - ${isStake ? "Stake" : "Unstake"} ${amount} TCY; ${tcy.txid ?? ""}`,
    },
  ];
}

// A THORName is an expense: the RUNE paid when registering or renewing, and the fee. An update that pays nothing but
// the fee is a Fee row of its own: Summ drops a row with no base amount (docs/specs/fees.md)
export function thornameRows(activity: Activity, protocol: Protocol): SummRow[] {
  const paid = findLeg(activity, "principal", "out");
  const gas = leg(activity, "gas");
  const wallet = paid?.wallet ?? gas.wallet;
  const time = activity.time;

  if (!paid) {
    return [
      {
        wallet,
        timestamp: time,
        type: SummRowType.Fee,
        baseCurrency: parseMidgardAsset(gas.asset.notation, protocol).currency,
        baseAmount: formatAmount(gas.amount),
        from: wallet,
        to: protocol.counterparty,
        blockchain: protocol.blockchain,
        trace: legTrace(gas),
        description: `1/1 - Update Thorname; ${gas.txid ?? ""}`,
      },
    ];
  }

  const amount = formatAmount(paid.amount);
  return [
    {
      wallet,
      timestamp: time,
      type: SummRowType.Expense,
      baseCurrency: parseMidgardAsset(paid.asset.notation, protocol).currency,
      baseAmount: amount,
      ...feeIfAny(activity, protocol),
      from: wallet,
      to: protocol.counterparty,
      blockchain: protocol.blockchain,
      trace: legTrace(paid),
      description: `1/1 - Register/fund Thorname with ${amount} RUNE; ${gas.txid ?? ""}`,
    },
  ];
}

// A TCY distribution is staking income, priced at the RUNE price the API gave for the day
export function tcyDistributionRows(activity: Activity, protocol: Protocol): SummRow[] {
  const reward = leg(activity, "reward");
  const amount = formatAmount(reward.amount);
  const time = activity.time;

  return [
    {
      wallet: reward.wallet,
      timestamp: time,
      type: SummRowType.Staking,
      baseCurrency: parseMidgardAsset(reward.asset.notation, protocol).currency,
      baseAmount: amount,
      from: protocol.counterparty,
      to: reward.wallet,
      blockchain: protocol.blockchain,
      description: `1/1 - Received ${amount} RUNE from TCY staking`,
      trace: legTrace(reward),
      referencePricePerUnit: activity.prices.find((price) => price.source === "midgard:tcy.distribution.price")?.usd,
      referencePriceCurrency: "USD",
    },
  ];
}
