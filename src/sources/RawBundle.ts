import type { Action } from "@xchainjs/xchain-midgard";
import type { TxStatusResponse } from "@xchainjs/xchain-thornode";
import {
  isViewblockAdd,
  isViewblockSend,
  isViewblockWithdraw,
  memoOf,
  type ViewblockInbound,
  type ViewblockTx,
} from "./viewblock/index.ts";
import type { EvmReceipt, EvmTokenPayout } from "./evm/EvmReceipts.ts";
import { getDistributionDate, type TcyDistributionItem } from "./tcy/TcyDistributionService.ts";
import { type BondChange, getBondChangeDate } from "./thorchain/BondChanges.ts";
import type { CosmosTx } from "./thorchain/CosmosTxService.ts";
import type { TcyClaimData } from "./tcy/TcyClaimService.ts";
import { getActionDate } from "./thorchain/MidgardUtils.ts";
import { type ProtocolId, THORCHAIN } from "../domain/Protocol.ts";
import { isDonateAdd, mayaDistributionList, midgardActionKey, tcyList, VIEWBLOCK_LIST } from "./store/Sources.ts";
import { getPayoutDate, type MayaDistributionPayout } from "./maya/MayaDistributionService.ts";

export type BundleSource = "midgard" | "viewblock" | "thornode-v1" | "tcy" | "maya-distribution" | "thornode-bond";

// Everything one action needs to be mapped: the listed item plus the related txs fetched for it.
// The exporter and the fixture tool build bundles the same way (Source.ts); a golden case's
// input.json holds one.
export interface RawBundle {
  source: BundleSource;
  // Protocol of a midgard action; 'thorchain' for viewblock, tcy and thornode-bond, 'maya' for maya-distribution
  protocol: ProtocolId;
  // The wallet it was listed for
  wallet: string;
  data: Action | ViewblockTx | TcyDistributionItem | MayaDistributionPayout | BondChange;
  // The inbound THORNode tx statuses (gas the wallet paid on an L1 chain)
  thornodeTxs: TxStatusResponse[];
  // The Cosmos tx of a contract action
  cosmosTxs: CosmosTx[];
  // Viewblock's gas for the L1 inbounds (other than EVM) whose THORNode status has none (docs/specs/fees.md)
  viewblockInbounds?: ViewblockInbound[];
  // The receipts of the inbounds sent on an EVM chain: their fee (docs/specs/fees.md)
  evmReceipts?: EvmReceipt[];
  // What an aggregator outbound delivered (docs/specs/activity.md, Aggregator payouts)
  tokenPayout?: EvmTokenPayout;
  // The protocol's native fee at the action's height, in base units, when it is not constant (Maya); it replaces
  // the protocol's default gas (docs/specs/maya.md, Fees)
  nativeFee?: string;
  // RUNE's USD price at the action's time, for an asset with no market price of its own that is worth one RUNE
  // (bRUNE, docs/specs/rujira.md)
  runePriceUsd?: string;
  // USD prices at the action's 5-minute bucket, by THOR.RUNE, MAYA.CACAO or pool, when the run fills reference
  // prices on every row (docs/specs/prices.md)
  usdPrices?: Record<string, string>;
  // The keys of usdPrices whose pool was frozen: their price is the coin's dated market price, not the pool's
  // (docs/specs/prices.md, Frozen pools)
  frozenPools?: string[];
  // THORChain sends that are this action's inbounds although no txid links them: a Maya liquidity auction's
  // deposits (docs/specs/maya.md, attachAuctionDeposits)
  inbounds?: Action[];
  // The USD prices of each of `inbounds` at its own 5-minute bucket, in the same order ({}: none); left out when no
  // inbound has any (docs/specs/prices.md, Maya liquidity-auction positions)
  inboundUsdPrices?: Record<string, string>[];
  // A savers deposit's swap into the synth: the Midgard action of the same inbound txid, left pending, whose coin
  // is what an L1 wallet sent (docs/specs/savers.md)
  depositSwap?: Action;
  // A TCY claim's claim-list entries, and the claiming address's savers positions and loans (docs/specs/thorfi-collapse.md)
  tcyClaim?: TcyClaimData;
  // The USD price of a loan's collateral at each open behind a TCY claim, by the open's txid (docs/specs/prices.md)
  loanOpenUsdPrices?: Record<string, string>;
  // The pending add a Viewblock withdrawal pays back (docs/specs/fees.md, Pending adds that are withdrawn)
  pendingAdd?: ViewblockTx;
  // The RUNE the wallet still had bonded with the node before an unbond, in base units (docs/specs/bond.md,
  // attachBonded)
  bonded?: string;
  // The unbond left nothing with the node, by a read of it, so it paid back all of `bonded` (docs/specs/bond.md)
  emptied?: boolean;
}

export function getBundleDate(bundle: RawBundle): Date {
  switch (bundle.source) {
    case "midgard":
      return getActionDate(bundle.data as Action);
    case "viewblock":
    case "thornode-v1":
      return new Date((bundle.data as ViewblockTx).timestamp);
    case "tcy":
      return getDistributionDate(bundle.data as TcyDistributionItem);
    case "maya-distribution":
      return getPayoutDate(bundle.data as MayaDistributionPayout);
    case "thornode-bond":
      return getBondChangeDate(bundle.data as BondChange);
  }
}

// The store folder name of the bundle's listing, e.g. 'midgard' or 'maya-midgard'
export function getBundleSourceName(bundle: RawBundle): string {
  return bundle.source === "midgard" && bundle.protocol !== "thorchain" ? `${bundle.protocol}-midgard` : bundle.source;
}

// The store record a bundle was listed as, e.g. 'midgard/swap.<txid>'. An action listed for two wallets
// is one record, so it has one key.
export function getBundleKey(bundle: RawBundle): string {
  switch (bundle.source) {
    case "midgard":
      return `${getBundleSourceName(bundle)}/${midgardActionKey(bundle.data as Action)}`;
    case "viewblock":
      return `viewblock/${VIEWBLOCK_LIST.keyOf(bundle.data as ViewblockTx)}`;
    case "thornode-v1":
      return `thornode-v1/${(bundle.data as ViewblockTx).hash}`;
    case "tcy":
      return `tcy/${tcyList(bundle.wallet).keyOf(bundle.data as TcyDistributionItem)}`;
    case "maya-distribution":
      return `maya-distribution/${mayaDistributionList(bundle.wallet).keyOf(bundle.data as MayaDistributionPayout)}`;
    case "thornode-bond": {
      const { node, height, change } = bundle.data as BondChange;
      return `thornode-bond/${bundle.wallet}.${node}.${height}.${change}`;
    }
  }
}

// A Midgard action listed for several wallets (e.g. a swap from one to another) is mapped once, from the
// first wallet's listing; it maps the same whichever wallet listed it. Sends (Midgard and Viewblock) and TCY
// distributions are mapped from the listing wallet's side, so every wallet's copy is kept.
export function dedupeBundles(bundles: RawBundle[]): { bundles: RawBundle[]; duplicates: number } {
  const seen = new Set<string>();
  const unique = bundles.filter((bundle) => {
    if (bundle.source !== "midgard" || isMidgardSend(bundle)) {
      return true;
    }

    const key = getBundleKey(bundle);
    const isNew = !seen.has(key);
    seen.add(key);
    return isNew;
  });

  return { bundles: unique, duplicates: bundles.length - unique.length };
}

// Sends before this come from Viewblock too, as Midgard's history is incomplete (docs/specs/sends.md)
export const VIEWBLOCK_SENDS_BEFORE = "2022-04-01";

// The sends that give rows (docs/specs/sends.md). A THORChain or Maya send that is part of another listed action gives
// no row of its own, as that action gives the rows:
// - its inbound: a swap or TCY unstake sent by MsgSend on THORChain, or RUNE sent to a Maya vault;
// - its outbound: RUNE a Maya vault pays out on THORChain, named by the action's outbound txid, or by a
//   'REFUND:<txid>' / 'OUT:<txid>' memo naming the action's inbound txid. Maya's Midgard can leave a refund it
//   paid this way pending with no outbound; the send is then the refund's outbound, so the refund is paid.
// Of Viewblock's txs, only sends from before VIEWBLOCK_SENDS_BEFORE that Midgard does not list are kept; of THORChain
// v1's, the txs Midgard does not list from then on (docs/specs/sends.md, Txs Midgard omits).
// dropped.viewblock: the Viewblock and v1 txs not kept.
export function selectSends(bundles: RawBundle[]): {
  bundles: RawBundle[];
  dropped: { inbound: number; outbound: number; viewblock: number };
} {
  const midgard = bundles.filter((bundle) => bundle.source === "midgard");
  const actions = midgard.filter((bundle) => !isMidgardSend(bundle));
  const inboundTxids = (sends: boolean) =>
    new Set(
      midgard
        .filter((bundle) => isMidgardSend(bundle) === sends)
        .flatMap((bundle) => (bundle.data as Action).in.map((tx) => tx.txID?.toUpperCase()))
        .filter(Boolean),
    );
  const actionInbounds = inboundTxids(false);
  const actionOutbounds = new Set(
    actions.flatMap((bundle) => (bundle.data as Action).out.map((tx) => tx.txID?.toUpperCase())).filter(Boolean),
  );
  const listed = new Set([...actionInbounds, ...inboundTxids(true)]);
  const cutoff = new Date(`${VIEWBLOCK_SENDS_BEFORE}T00:00:00Z`).getTime();

  const midgardSend = (bundle: RawBundle) => isMidgardSend(bundle);
  const sendTxid = (bundle: RawBundle) => (bundle.data as Action).in[0]?.txID?.toUpperCase();
  const isInbound = (bundle: RawBundle) => midgardSend(bundle) && actionInbounds.has(sendTxid(bundle));
  const payoutFor = (bundle: RawBundle) => (midgardSend(bundle) ? outboundMemoTxid(bundle.data as Action) : undefined);
  const isOutbound = (bundle: RawBundle) =>
    midgardSend(bundle) && (actionOutbounds.has(sendTxid(bundle)) || actionInbounds.has(payoutFor(bundle) ?? ""));
  // Viewblock's txs before the cutoff; THORChain v1's from it on (docs/specs/sends.md, Txs Midgard omits)
  // (by the tx itself, not its hash: both list a tx of a period that spans the cutoff)
  const v1Txs = new Set(bundles.filter((bundle) => bundle.source === "thornode-v1").map((bundle) => bundle.data));
  const unlisted = (tx: ViewblockTx) =>
    !listed.has(tx.hash.toUpperCase()) && (v1Txs.has(tx) ? tx.timestamp >= cutoff : tx.timestamp < cutoff);
  // A withdrawal of a pending add is kept with that add (docs/specs/fees.md, Pending adds that are withdrawn)
  const viewblockTxs = bundles.filter((bundle) => bundle.source === "viewblock" || bundle.source === "thornode-v1");
  // Each add pays back one withdrawal: the earliest withdrawals pair first
  const paired = new Map<RawBundle, ViewblockTx>();
  const used = new Set<string>();
  viewblockTxs
    .filter((bundle) => {
      const tx = bundle.data as ViewblockTx;
      return isViewblockWithdraw(tx) && unlisted(tx) && tx.signer === bundle.wallet;
    })
    .sort((a, b) => (a.data as ViewblockTx).timestamp - (b.data as ViewblockTx).timestamp)
    .forEach((bundle) => {
      const wallet = viewblockTxs
        .filter((other) => other.wallet === bundle.wallet)
        .map((other) => other.data as ViewblockTx);
      const add = pendingAddOf(
        bundle.data as ViewblockTx,
        wallet,
        bundle.wallet,
        (tx) => unlisted(tx) && !used.has(`${bundle.wallet}:${tx.hash}`),
      );
      if (add) {
        paired.set(bundle, add);
        used.add(`${bundle.wallet}:${add.hash}`);
      }
    });
  // An unpaired withdrawal is kept, so the interpreter warns of it (docs/specs/fees.md)
  const withPendingAdd = (bundle: RawBundle): RawBundle => {
    const add = paired.get(bundle);
    return add ? { ...bundle, pendingAdd: add } : bundle;
  };
  const viewblockGap = (bundle: RawBundle): RawBundle | undefined => {
    const tx = bundle.data as ViewblockTx;

    if (!unlisted(tx)) {
      return undefined;
    }

    if (isViewblockSend(tx)) {
      return bundle;
    }

    if (isViewblockWithdraw(tx) && tx.signer === bundle.wallet) {
      return withPendingAdd(bundle);
    }

    // A v1 deposit Midgard does not list that is no pending add: one that did nothing gives a fee row, any other a
    // warning (docs/specs/sends.md, Txs Midgard omits)
    return bundle.source === "thornode-v1" && tx.signer === bundle.wallet && !isViewblockAdd(tx) ? bundle : undefined;
  };

  // A pending refund's outbound found by its memo: the refund was paid
  const payouts = new Map(
    midgard
      .filter(isOutbound)
      .filter(payoutFor)
      .map((bundle) => [payoutFor(bundle)!, bundle.data as Action]),
  );
  const settled = (bundle: RawBundle): RawBundle => {
    const action = bundle.data as Action;
    const payout = payouts.get(action.in[0]?.txID?.toUpperCase() ?? "");

    if (isMidgardSend(bundle) || action.type !== "refund" || action.status === "success" || !payout) {
      return bundle;
    }

    return {
      ...bundle,
      data: {
        ...action,
        status: "success",
        out: payout.out.map((tx) => ({ ...tx, txID: payout.in[0].txID })),
      } as Action,
    };
  };

  const kept = bundles.flatMap((bundle) => {
    if (bundle.source === "viewblock" || bundle.source === "thornode-v1") {
      const gap = viewblockGap(bundle);
      return gap ? [gap] : [];
    }

    if (isInbound(bundle) || isOutbound(bundle)) {
      return [];
    }

    return [bundle.source === "midgard" ? settled(bundle) : bundle];
  });

  return {
    bundles: kept,
    dropped: {
      inbound: bundles.filter(isInbound).length,
      outbound: bundles.filter((bundle) => !isInbound(bundle) && isOutbound(bundle)).length,
      viewblock:
        bundles.filter((bundle) => bundle.source === "viewblock" || bundle.source === "thornode-v1").length -
        kept.filter((bundle) => bundle.source === "viewblock" || bundle.source === "thornode-v1").length,
    },
  };
}

// The inbound txid an outbound's memo names ('REFUND:<txid>' or 'OUT:<txid>'), upper case
export function outboundMemoTxid(send: Action): string | undefined {
  const memo = (send.metadata as any)?.send?.memo ?? "";
  return /^(?:REFUND|OUT):([0-9A-Fa-f]{64})$/i.exec(memo.trim())?.[1].toUpperCase();
}

function isMidgardSend(bundle: RawBundle): boolean {
  return bundle.source === "midgard" && (bundle.data as Action).type === "send";
}

// Maya's liquidity auction (docs/specs/maya.md): each participant's deposits, THORChain sends from the add's
// RUNE-side address with the memo '+:THOR.RUNE:<the add's CACAO-side address>…' before the add, become the
// inbounds of their donate add, and give no send rows. Run after selectSends, which drops refunded deposits.
export function attachAuctionDeposits(bundles: RawBundle[]): { bundles: RawBundle[]; attached: number } {
  const deposits = new Map<RawBundle, RawBundle[]>();
  const attached = new Set<RawBundle>();

  for (const add of bundles.filter(
    (bundle) => bundle.source === "midgard" && bundle.protocol !== THORCHAIN.id && isDonateAdd(bundle.data as Action),
  )) {
    const action = add.data as Action;
    const mayaAddress = action.in.find((tx) => tx.txID)?.address?.toLowerCase();
    const runeAddress = action.in.find((tx) => !tx.txID && tx.coins[0]?.asset === "THOR.RUNE")?.address?.toLowerCase();

    if (!mayaAddress || !runeAddress) {
      continue;
    }

    const found = bundles.filter(
      (bundle) =>
        !attached.has(bundle) &&
        bundle.protocol === THORCHAIN.id &&
        isMidgardSend(bundle) &&
        isAuctionDeposit(bundle.data as Action, runeAddress, mayaAddress, action.date),
    );
    found.forEach((bundle) => attached.add(bundle));
    deposits.set(add, found);
  }

  return {
    bundles: bundles
      .filter((bundle) => !attached.has(bundle))
      .map((bundle) => withDeposits(bundle, deposits.get(bundle) ?? [])),
    attached: attached.size,
  };
}

// An auction add with its deposits, and the prices each was given as a send of its own (Exporter.withPrices)
function withDeposits(add: RawBundle, deposits: RawBundle[]): RawBundle {
  if (deposits.length === 0) {
    return add;
  }

  return {
    ...add,
    inbounds: deposits.map((bundle) => bundle.data as Action),
    ...(deposits.some((bundle) => bundle.usdPrices)
      ? { inboundUsdPrices: deposits.map((bundle) => bundle.usdPrices ?? {}) }
      : {}),
  };
}

function isAuctionDeposit(send: Action, runeAddress: string, mayaAddress: string, addDate: string): boolean {
  const memo = ((send.metadata as any)?.send?.memo ?? "").toLowerCase();
  return (
    send.status === "success" &&
    send.in[0]?.address?.toLowerCase() === runeAddress &&
    memo.startsWith(`+:thor.rune:${mayaAddress}`) &&
    BigInt(send.date) < BigInt(addDate)
  );
}

// The bundle of one change of a wallet's node bond (BondSource, and a golden case of bond reads)
export function bondChangeBundle(wallet: string, change: BondChange): RawBundle {
  return { source: "thornode-bond", protocol: THORCHAIN.id, wallet, data: change, thornodeTxs: [], cosmosTxs: [] };
}

// Each unbond with the RUNE its wallet still had bonded with that node, from the bonds and unbonds listed before it
// (docs/specs/bond.md): what an unbond pays above it is bond rewards. The bond comes back first, so an unbond takes
// from it until nothing is left. An unbond whose bonded amount is not known is left as it is: no earlier bond, a
// REBOND moved some of it, or an operator's unbond of another provider's bond (then the provider's later ones too).
// Where the node's bond was read (thornode-bond bundles), an unbond that emptied it is marked, and one after a change
// that may have moved some of the bond is not known either, until the bond is emptied.
// rewarded, unknown: the unbonds that paid more than was bonded, and those left as they are.
export function attachBonded(bundles: RawBundle[]): {
  bundles: RawBundle[];
  rewarded: RawBundle[];
  unknown: RawBundle[];
} {
  const bonded = new Map<string, bigint>();
  // The wallets and nodes with bond moved by an action that doesn't say how much was left
  const unclear = new Set<string>();
  const before = new Map<RawBundle, bigint>();
  const rewarded: RawBundle[] = [];
  const unknown: RawBundle[] = [];
  const changes = bundles.filter((bundle) => bundle.source === "thornode-bond");
  const emptied = new Set(changes.map((bundle) => (bundle.data as BondChange).unbond).filter(Boolean));
  // An unread rise is rewards, to enter by hand, and a minor fall the node's fees: the bond itself is as listed
  const unexplained = changes
    .map((bundle) => ({ ...(bundle.data as BondChange), wallet: bundle.wallet.toLowerCase() }))
    .filter(
      ({ change, amount, minor }) => change === "unexplained" || (change === "unread" && BigInt(amount) < 0n && !minor),
    );
  // The height each bond was last emptied at
  const emptiedAt = new Map<string, number>();
  const moves = bundles
    .filter((bundle) => bundle.source === "midgard" && bundle.protocol === THORCHAIN.id)
    .filter((bundle) => {
      const action = bundle.data as Action;
      return ["bond", "unbond", "rebond"].includes(action.type) && action.status === "success" && !!action.in[0];
    })
    .sort((a, b) => Number(BigInt((a.data as Action).date) - BigInt((b.data as Action).date)));

  for (const bundle of moves) {
    const action = bundle.data as Action;
    const type = action.type as string;
    const { nodeAddress, memo, newBondAddress } = (action.metadata as any)[type === "rebond" ? "rebond" : "bond"] ?? {};
    const wallet = action.in[0].address.toLowerCase();
    const key = `${wallet}/${nodeAddress}`;

    if (type === "rebond") {
      unclear.add(key).add(`${(newBondAddress ?? "").toLowerCase()}/${nodeAddress}`);
      continue;
    }

    const coins = (type === "bond" ? action.in[0] : action.out[0])?.coins ?? [];
    const amount = BigInt(coins[0]?.amount ?? 0);
    const left = bonded.get(key);

    if (type === "bond") {
      bonded.set(key, (left ?? 0n) + amount);
      continue;
    }

    // UNBOND:<node>:<amount>:<provider>
    const provider = (memo ?? "").split(":")[3]?.toLowerCase();

    if (provider && provider !== wallet) {
      unclear.add(`${provider}/${nodeAddress}`);
      unknown.push(bundle);
      continue;
    }

    const height = Number(action.height);
    const isUnclear =
      unclear.has(key) ||
      unexplained.some(
        (change) =>
          `${change.wallet}/${change.node}` === key &&
          change.height <= height &&
          change.height > (emptiedAt.get(key) ?? 0),
      );
    const isEmptied = emptied.has(action.in[0].txID);

    if (isEmptied) {
      // Whatever moved before no longer matters
      unclear.delete(key);
      emptiedAt.set(key, height);
      bonded.set(key, 0n);
    }

    if (left === undefined || isUnclear) {
      unknown.push(bundle);
      continue;
    }

    before.set(bundle, left);

    if (!isEmptied) {
      bonded.set(key, amount < left ? left - amount : 0n);
    }

    if (amount > left) {
      rewarded.push(bundle);
    }
  }

  return {
    bundles: bundles.map((bundle) => {
      const isEmptied = moves.includes(bundle) && emptied.has((bundle.data as Action).in[0].txID);
      return before.has(bundle) || isEmptied
        ? {
            ...bundle,
            ...(before.has(bundle) ? { bonded: before.get(bundle)!.toString() } : {}),
            ...(isEmptied ? { emptied: true } : {}),
          }
        : bundle;
    }),
    rewarded,
    unknown,
  };
}

// The pool a liquidity memo names: 'ADD:<pool>:…', '+:<pool>:…' or '-:<pool>:<basis points>'
function memoPool(memo: string): string | undefined {
  const [action, pool] = memo.trim().split(":");
  return ["ADD", "A", "+", "-", "WD", "WITHDRAW"].includes((action ?? "").toUpperCase()) && pool?.includes(".")
    ? pool.toUpperCase()
    : undefined;
}

// Two names of one pool: a token's contract may be shortened to its end ('ETH.XRUNE-71C'); a name with a contract
// is not the same pool as one without
function samePool(a: string, b: string): boolean {
  const [nameA, contractA = ""] = a.split("-");
  const [nameB, contractB = ""] = b.split("-");
  const contracts =
    !contractA && !contractB
      ? true
      : !!contractA && !!contractB && (contractA.endsWith(contractB) || contractB.endsWith(contractA));
  return nameA === nameB && contracts;
}

// The pending add a withdrawal pays back (docs/specs/fees.md, Pending adds that are withdrawn): the latest
// earlier add to the same pool that Midgard does not list, sent from or naming the wallet, of at least the
// amount paid out in its asset. None when the withdrawal pays nothing.
export function pendingAddOf(
  withdraw: ViewblockTx,
  txs: ViewblockTx[],
  wallet: string,
  unlisted: (tx: ViewblockTx) => boolean,
): ViewblockTx | undefined {
  const pool = memoPool(memoOf(withdraw));
  const payouts = withdraw.outbounds ?? [];

  if (!pool || !payouts.length) {
    return undefined;
  }

  return txs
    .filter((tx) => isViewblockAdd(tx) && unlisted(tx) && tx.timestamp < withdraw.timestamp && tx.input)
    .filter((tx) => {
      const addPool = memoPool(memoOf(tx));
      const memo = memoOf(tx).toLowerCase();
      const fromWallet = tx.signer === wallet || tx.observation?.from === wallet;
      // A pending withdrawal pays back only the pending asset
      const inAsset = payouts.every((out) => out.asset.toUpperCase() === tx.input.asset.toUpperCase());
      const paid = inAsset ? payouts.reduce((sum, out) => sum + BigInt(out.amount), 0n) : 0n;
      return (
        !!addPool &&
        samePool(addPool, pool) &&
        (fromWallet || memo.includes(wallet.toLowerCase())) &&
        paid > 0n &&
        BigInt(tx.input.amount) >= paid
      );
    })
    .sort((a, b) => b.timestamp - a.timestamp)[0];
}

// The THORChain v1 txs whose rows the run dates in its periods [from, to) (ms), to be moved to their block's time
// (docs/specs/sends.md, Txs Midgard omits): a deposit that did nothing, a withdrawal of a pending add and that add,
// each by its own time (an add's rows are at the add's). The other kept v1 txs only warn
export function v1TxsToTime(bundles: RawBundle[], from: number, to: number): ViewblockTx[] {
  const v1Txs = new Set(bundles.filter((bundle) => bundle.source === "thornode-v1").map((bundle) => bundle.data));

  if (v1Txs.size === 0) {
    return [];
  }

  const txs = selectSends(dedupeBundles(bundles).bundles)
    .bundles.filter((bundle) => bundle.source === "thornode-v1")
    .filter((bundle) => bundle.pendingAdd || (bundle.data as ViewblockTx).types.includes("noop"))
    .flatMap((bundle) => [bundle.data as ViewblockTx, ...(bundle.pendingAdd ? [bundle.pendingAdd] : [])])
    .filter((tx) => v1Txs.has(tx) && tx.timestamp >= from && tx.timestamp < to);
  return [...new Set(txs)];
}
