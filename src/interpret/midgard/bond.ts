import type { Action, BondMetadata } from "@xchainjs/xchain-midgard";
import type { Activity, Leg } from "../../domain/Activity.ts";
import { formatAmount, parseAmount } from "../../domain/Amount.ts";
import { toAsset } from "../../domain/Asset.ts";
import { getActionDate, oneCoin } from "../../sources/thorchain/MidgardUtils.ts";
import type { Protocol } from "../../domain/Protocol.ts";
import { getBundleDate, getBundleKey, type RawBundle } from "../../sources/RawBundle.ts";
import type { BondChange } from "../../sources/thorchain/BondChanges.ts";
import type { Interpretation } from "../registry.ts";

// Bond and unbond (docs/specs/activity.md). The wallet sends a MsgDeposit with the BOND or UNBOND memo;
// a bond's RUNE goes from the wallet to the bond module, an unbond's comes back. No source gives the gas
// of a MsgDeposit, so it is the protocol's native fee, as a default.
export function interpretBond(bundle: RawBundle, protocol: Protocol): Activity {
  const action = bundle.data as Action;
  const isBond = (action.type as string) === "bond";
  const request = action.in[0];
  const coin = oneCoin(isBond ? request : action.out[0], isBond ? "bond" : "unbond");

  const requestTxid = request.txID ?? "";
  const principal: Leg = {
    direction: isBond ? "out" : "in",
    wallet: request.address,
    asset: toAsset(coin.asset),
    amount: parseAmount(coin.amount, protocol.decimals(coin.asset)),
    role: "principal",
    basis: "observed",
    txid: isBond ? requestTxid : (action.out[0].txID ?? ""),
  };

  return {
    id: getBundleKey(bundle),
    protocol: protocol.id,
    kind: isBond ? "bond" : "unbond",
    status: action.status as Activity["status"],
    time: getActionDate(action),
    memo: (action.metadata.bond as BondMetadata).memo,
    legs: [principal, { ...nativeGas(request.address, protocol), txid: requestTxid }],
    prices: [],
    details: {
      node: (action.metadata.bond as BondMetadata).nodeAddress,
      // What was still bonded, so what of an unbond is reward (docs/specs/bond.md)
      ...(bundle.bonded !== undefined
        ? { bonded: formatAmount(parseAmount(bundle.bonded, protocol.decimals(coin.asset))) }
        : {}),
      ...(bundle.emptied ? { emptied: "true" } : {}),
    },
  };
}

// A change of the wallet's bond with no action of its own (docs/specs/bond.md, Rewards at each churn): a churn's reward,
// or a loss. One that can't be told apart is entered by hand.
export function interpretBondChange(bundle: RawBundle, protocol: Protocol): Interpretation {
  const { node, change, height, since, unlisted, ...rest } = bundle.data as BondChange;
  const base = BigInt(rest.amount);
  const amount = parseAmount((base < 0n ? -base : base).toString(), protocol.decimals(protocol.nativeAsset));

  if (change === "emptied") {
    return { activities: [], issues: [] };
  }

  if (change === "unread" || change === "unexplained") {
    const moved = `the bond with ${node} ${base < 0n ? "fell" : "rose"} by ${formatAmount(amount)} RUNE between blocks ${since} and ${height}, besides the wallet's own bonds and unbonds`;
    const check = "check for a REBOND, a LEAVE or the operator's unbond";
    const why =
      change === "unread"
        ? `THORNode no longer serves the churns in between: ${base < 0n ? `a loss, less its rewards, or bond that was moved (${check})` : "its rewards, less any loss"}`
        : `neither a churn's reward nor a loss every provider shared: ${check}`;
    return { activities: [], issues: [{ kind: "manual", message: `${moved}. ${why} (docs/specs/bond.md)` }] };
  }

  const isReward = change === "reward";
  return {
    activities: [
      {
        id: getBundleKey(bundle),
        protocol: protocol.id,
        kind: isReward ? "bond.reward" : "bond.loss",
        status: "success",
        time: getBundleDate(bundle),
        legs: [
          {
            direction: isReward ? "in" : "out",
            wallet: bundle.wallet,
            asset: toAsset(protocol.nativeAsset),
            amount,
            role: isReward ? "reward" : "principal",
            basis: "observed",
          },
        ],
        prices: [],
        details: { node, height: String(height), ...(unlisted ? { unlisted: "true" } : {}) },
      },
    ],
    issues: [],
  };
}

export function nativeGas(wallet: string, protocol: Protocol): Leg {
  return {
    direction: "out",
    wallet,
    asset: toAsset(protocol.nativeAsset),
    amount: parseAmount(protocol.defaultGas ?? "0", protocol.decimals(protocol.nativeAsset)),
    role: "gas",
    basis: "default",
  };
}
