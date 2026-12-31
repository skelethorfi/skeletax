import type { Action } from "@xchainjs/xchain-midgard";
import type { V1BlockTime, V1Tx } from "../thorchain/ThornodeV1.ts";
import crypto from "crypto";
import type { TxStatusResponse } from "@xchainjs/xchain-thornode";
import { type ListOptions, monthFolder, type RecordRules } from "./RecordStore.ts";
import type { ViewblockInbound, ViewblockTx } from "../viewblock/ViewblockTx.ts";
import type { EvmReceipt, EvmTokenPayout } from "../evm/EvmReceipts.ts";
import type { TcyDistributionItem } from "../tcy/TcyDistributionService.ts";
import { getPayoutDate, type MayaDistributionPayout } from "../maya/MayaDistributionService.ts";
import type { BondRead } from "../thorchain/BondChanges.ts";
import type { CosmosTx } from "../thorchain/CosmosTxService.ts";
import type { OpenLoan, TcyClaimData } from "../tcy/TcyClaimService.ts";
import type { NativeFee } from "../maya/MayanodeService.ts";

// How each source's records are keyed, filed and compared in the store (docs/specs/snapshots.md). The
// services and the importer of old caches both use these.

// A Midgard action has no id. Its type and first txid are unique among a wallet's actions, except for
// contract actions: one wasm call gives an action per event, so they add the event. The few with no txid
// (e.g. some refunds) fall back to their date. The store is shared by every wallet, so actions that one tx
// gave to several members are told apart by the members' addresses: old Midgard's genesisTx placeholders
// (also by pool), and Maya's donate adds. A FIN trade also adds a hash of the attributes that tell its fill apart:
// one call can fill at several price levels, each a trade event of the same tx.
export function midgardActionKey(action: Action): string {
  return [midgardActionBaseKey(action), fillHash(action), claimAmount(action)].filter(Boolean).join(".");
}

// A TCY claim tx pays every claim-list entry of the address, one action each with the same txid
// (docs/specs/thorfi-collapse.md): the TCY amount tells them apart. Their activities keep the key without it for
// the entry that pays the fee, so the row IDs of single-entry claims exported before stay the same.
export function claimAmount(action: Action): string | undefined {
  return (action.type as string) === "tcy_claim" ? action.out[0]?.coins?.[0]?.amount : undefined;
}

// The key without a FIN trade's fill hash: what a FIN swap's activity, and so its row IDs, are named by. Only the
// swap's first fill gives an activity (docs/specs/rujira.md, FIN fills), so it is unique among them, and the row IDs
// of swaps exported before fills had their own keys stay the same (docs/specs/periods.md, Row IDs).
export function midgardActionBaseKey(action: Action): string {
  const txId = action.in.find((tx) => tx.txID)?.txID || action.out.find((tx) => tx.txID)?.txID;
  const contractType = action.metadata.contract?.contractType;
  const members = action.in.map((tx) => tx.address || "-").join("+");

  if (isGenesisPlaceholder(action)) {
    return [action.type, "genesisTx", ...action.pools, members].join(".");
  }

  if (isDonateAdd(action)) {
    return [action.type, txId, members].join(".");
  }

  return [action.type, txId || `date-${action.date}`, contractType].filter(Boolean).join(".");
}

// The attributes that tell a FIN trade's fills apart: its side, price level and the amounts filled there. Others
// (e.g. the long `ranges`) are left out, so a change in how Midgard reports them does not re-key the record.
export const FILL_ATTRIBUTES = ["side", "price", "bid", "offer"];

// The first 12 hex digits of SHA-256 over a FIN trade's fill attributes; none for other actions
export function fillHash(action: Action): string | undefined {
  const contract = (action.metadata as any).contract;

  if (contract?.contractType !== "wasm-rujira-fin/trade") {
    return undefined;
  }

  const fill = FILL_ATTRIBUTES.map((name) => [name, contract.attributes?.[name] ?? null]);
  return crypto.createHash("sha256").update(JSON.stringify(fill)).digest("hex").slice(0, 12);
}

// Maya made LP positions for many members in one tx, each an add with the memo 'donate:<pool>' and that txid
export function isDonateAdd(action: Action): boolean {
  return action.type === "addLiquidity" && /^donate:/i.test((action.metadata as any).addLiquidity?.memo ?? "");
}

// A pending action (e.g. an unfinished loan repayment or refund) can later be finalised. A copy is only
// another version of the record when it has a member in common with the stored one (membersOf).
export const MIDGARD_RULES: RecordRules<Action> = {
  isPending: (action) => action.status !== "success",
  folderOf: (action) => monthFolder(new Date(Number(action.date) / 1e6)),
  membersOf: (action) => action.in.map((tx) => tx.address).filter(Boolean),
};

// THORNode prunes old txs: a later fetch can lose the tx and its gas, so the copy with more is used.
// A tx still in progress (a stage not completed) can later be finished.
export const THORNODE_RULES: RecordRules<TxStatusResponse> = {
  completeness: (tx) => (tx.tx ? 1 : 0) + ((tx.tx as any)?.gas?.length ? 1 : 0),
  isPending: (tx) => Object.values((tx as any).stages ?? {}).some((stage: any) => stage?.completed === false),
  // An outbound never signed (e.g. a switch, which is minted on THORChain) counts the blocks since it was
  // scheduled, which grows on every fetch
  normalise: (tx) => {
    const outboundSigned = (tx as any).stages?.outbound_signed;

    if (!outboundSigned || !("blocks_since_scheduled" in outboundSigned)) {
      return tx;
    }

    const { blocks_since_scheduled, ...rest } = outboundSigned;
    return { ...tx, stages: { ...(tx as any).stages, outbound_signed: rest } } as TxStatusResponse;
  },
};

// A copy without events (pruned) is not used over one with them. Filed by its block time; one stored
// before the time was kept takes its action's date.
export const COSMOS_TX_RULES: RecordRules<CosmosTx> = {
  completeness: (tx) => (tx.events.length > 0 ? 1 : 0),
  folderOf: (tx) => (tx.timestamp ? monthFolder(new Date(tx.timestamp)) : undefined),
};

// RUNE's USD price over one of Midgard's 5-minute buckets (/v2/history/rune),
// keyed by the bucket's start. A bucket still open when fetched has a partial price, so it is fetched again.
export interface RunePrice {
  startTime: string;
  endTime: string;
  runePriceUSD: string;
  // The bucket had ended when it was fetched
  final: boolean;
}

export const RUNE_PRICE_RULES: RecordRules<RunePrice> = {
  isPending: (price) => !price.final,
  folderOf: (price) => monthFolder(new Date(Number(price.startTime) * 1000)),
};

// CACAO's USD price over one of Maya Midgard's 5-minute buckets (/v2/history/cacao), keyed by the bucket's start
// (docs/specs/prices.md)
export interface CacaoPrice {
  startTime: string;
  endTime: string;
  cacaoPriceUSD: string;
  final: boolean;
}

export const CACAO_PRICE_RULES: RecordRules<CacaoPrice> = RUNE_PRICE_RULES as RecordRules<any>;

// A pool's USD price over a 5-minute bucket (/v2/history/depths/{pool}), keyed '<pool>.<bucket start>'
// (docs/specs/prices.md). assetPriceUSD is '' for a pool Midgard does not know, and '0' before the pool existed:
// both mean no price, and are kept so a replay does not ask again.
export interface PoolPrice {
  pool: string;
  startTime: string;
  endTime: string;
  assetPriceUSD: string;
  final: boolean;
}

export const POOL_PRICE_RULES: RecordRules<PoolPrice> = RUNE_PRICE_RULES as RecordRules<any>;

// A pool's swap counts over the 24 hours before a 5-minute bucket and the 24 hours after it
// (/v2/history/swaps?pool=), keyed '<pool>.<bucket start>': none on either side means the pool's price was frozen
// (docs/specs/prices.md, Frozen pools)
export interface PoolSwaps {
  pool: string;
  // The bucket's start (Unix seconds)
  startTime: string;
  before: string;
  after: string;
  // The window after had ended when fetched
  final: boolean;
}

export const POOL_SWAPS_RULES: RecordRules<PoolSwaps> = RUNE_PRICE_RULES as RecordRules<any>;

// A coin's dated market price from DefiLlama, for a frozen pool, keyed '<coin>.<time asked for>'
// (docs/specs/prices.md, Frozen pools). null when it has none near that time, kept so a replay does not ask again.
export interface CoinPrice {
  // Its CoinGecko id
  coin: string;
  // The time asked for (Unix seconds)
  startTime: string;
  priceUSD: number | null;
  // The time of the price given (Unix seconds)
  pricedAt: number | null;
  // No nearer price can come any more
  final: boolean;
}

// A later answer with no price is not used over one with a price, but if final it ends the asking
export const COIN_PRICE_RULES: RecordRules<CoinPrice> = {
  ...(RUNE_PRICE_RULES as RecordRules<any>),
  completeness: (price) => (price.priceUSD === null ? 0 : 1),
  isLastAnswer: (price) => price.final,
};

// Viewblock adds each amount's value at today's price (usdNew), which changes on every fetch and would make
// every fetch look like a change in the source data. It is dropped before a tx is stored; the value at
// the time of the tx (usd) is kept.
export function withoutCurrentValues<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(withoutCurrentValues) as T;
  }

  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== "usdNew")
        .map(([key, item]) => [key, withoutCurrentValues(item)]),
    ) as T;
  }

  return value;
}

// A TCY claim tx paying two equal entries lists two actions nothing tells apart (docs/specs/thorfi-collapse.md)
export const MIDGARD_LIST: ListOptions<Action> = {
  keyOf: midgardActionKey,
  rules: MIDGARD_RULES,
  sameTwice: (action) => (action.type as string) === "tcy_claim",
};

// Only the txs before 2022-04 are used, and those do not change: a complete stored list is fetched again only by
// --refetch-all (docs/specs/sends.md)
export const VIEWBLOCK_LIST: ListOptions<ViewblockTx> = {
  keyOf: (tx) => tx.hash,
  fetchOnce: true,
  rules: { normalise: withoutCurrentValues, folderOf: (tx) => monthFolder(new Date(Number((tx as any).timestamp))) },
};

// Viewblock's gas for one inbound (docs/specs/fees.md), filed by the action's date. A hash it did not know may
// be indexed later: it is fetched again until it is stuck (pendingStuckDays), and a copy that has the tx is
// used over one that does not.
export const VIEWBLOCK_TX_RULES: RecordRules<ViewblockInbound> = {
  isPending: (tx) => !tx.found,
  completeness: (tx) => (tx.found ? 1 : 0),
};

// An EVM tx's receipt, keyed by '<chain>.<hash>' (docs/specs/fees.md): final once it is returned, filed by the
// action's date
export const EVM_RECEIPT_RULES: RecordRules<EvmReceipt> = {};
export const EVM_PAYOUT_RULES: RecordRules<EvmTokenPayout> = {};

// Each TCY distribution is a record, keyed by its wallet and date (one a day): unlike an action or a tx,
// a distribution belongs to one wallet, and several wallets are paid on the same day
export function tcyList(wallet: string): ListOptions<TcyDistributionItem> {
  return {
    keyOf: (item) => `${wallet}.${item.date}`,
    rules: { folderOf: (item) => monthFolder(new Date(Number(item.date) * 1000)) },
  };
}

// Each CACAO payout to a MAYA holder is a record, keyed by its wallet and height (docs/specs/maya.md, CACAO to MAYA holders)
export function mayaDistributionList(wallet: string): ListOptions<MayaDistributionPayout> {
  return {
    keyOf: (payout) => `${wallet}.${payout.height}`,
    rules: { folderOf: (payout) => monthFolder(getPayoutDate(payout)) },
  };
}

// Each read of a node's bond is a record, keyed by the wallet it was read for, the node and the height; final, as a past
// height doesn't change (docs/specs/bond.md, Rewards at each churn)
export function bondReadList(wallet: string): ListOptions<BondRead> {
  return {
    keyOf: (read) => `${wallet}.${read.node}.${read.height}`,
    rules: { folderOf: (read) => monthFolder(new Date(Number(BigInt(read.date) / 1_000_000n))) },
  };
}

// Old Midgard (before its 2022-03-22 store migration) reports LP positions that existed then as adds with
// the txid 'genesisTx'. Midgard's archive (Liquify) has the real adds instead, so importing both would
// count those positions twice.
export function isGenesisPlaceholder(action: Action): boolean {
  return action.in.some((tx) => tx.txID === "genesisTx");
}

export interface ListSource {
  kind: "list";
  options: (wallet: string) => ListOptions<any>;
  // Left out when importing old caches
  skip?: (item: any) => boolean;
  // An old cache's file name for a wallet, and the items in it, if not the wallet and the list itself
  legacyWallet?: (name: string) => string;
  legacyItems?: (data: any) => any[];
}

// What a TCY claim was for (docs/specs/thorfi-collapse.md): final once fetched, since the claim list is fixed and
// no savers or loan event followed the collapse. It has no date of its own: it is filed by the claim's.
export const TCY_CLAIM_RULES: RecordRules<TcyClaimData> = {};

// A THORChain address's synth balances in the block before its TCY claim: final once fetched
export const TCY_CLAIM_SYNTHS_RULES: RecordRules<{ asset: string; amount: string }[]> = {};

// The debt and opens of the loans a TCY claim's address had open (docs/specs/loans.md): final once fetched, as lending
// had ended
export const TCY_CLAIM_LOANS_RULES: RecordRules<OpenLoan[]> = {};

// Maya's native fee at a height (docs/specs/maya.md, Fees): final once fetched, since a past height's setting
// does not change. It has no date of its own: it is filed by the action's.
export const MAYANODE_FEE_RULES: RecordRules<NativeFee> = {};

// THORChain v1's native txs of a wallet (docs/specs/sends.md, Txs Midgard omits): the v1 chain ended, so a complete
// list is not fetched again
export const V1_SENDS_LIST: ListOptions<V1Tx> = { keyOf: (tx) => tx.hash, fetchOnce: true };

// A v1 block's time: final once fetched
export const V1_BLOCK_TIME_RULES: RecordRules<V1BlockTime> = {};

// The sources in a store: wallet lists, and records looked up one at a time (a THORNode tx status has no
// date of its own: it is filed by the date of the action it was fetched for)
export const SOURCES: { [source: string]: ListSource | { kind: "record"; rules: RecordRules<any> } } = {
  midgard: { kind: "list", options: () => MIDGARD_LIST, skip: isGenesisPlaceholder },
  "maya-midgard": { kind: "list", options: () => MIDGARD_LIST, skip: isGenesisPlaceholder },
  viewblock: { kind: "list", options: () => VIEWBLOCK_LIST },
  tcy: {
    kind: "list",
    options: tcyList,
    legacyWallet: (name) => name.replace(/^tcy_distribution_/, ""),
    legacyItems: (data) => data.distributions ?? [],
  },
  "maya-distribution": { kind: "list", options: mayaDistributionList },
  "thornode-bond": { kind: "list", options: bondReadList },
  thornode: { kind: "record", rules: THORNODE_RULES },
  "thornode-cosmos": { kind: "record", rules: COSMOS_TX_RULES },
  "midgard-rune-price": { kind: "record", rules: RUNE_PRICE_RULES },
  "midgard-pool-price": { kind: "record", rules: POOL_PRICE_RULES },
  "maya-midgard-pool-price": { kind: "record", rules: POOL_PRICE_RULES },
  "midgard-pool-swaps": { kind: "record", rules: POOL_SWAPS_RULES },
  "maya-midgard-pool-swaps": { kind: "record", rules: POOL_SWAPS_RULES },
  "defillama-price": { kind: "record", rules: COIN_PRICE_RULES },
  "maya-midgard-cacao-price": { kind: "record", rules: CACAO_PRICE_RULES },
  "viewblock-tx": { kind: "record", rules: VIEWBLOCK_TX_RULES },
  "evm-receipt": { kind: "record", rules: EVM_RECEIPT_RULES },
  "evm-payout": { kind: "record", rules: EVM_PAYOUT_RULES },
  "tcy-claim": { kind: "record", rules: TCY_CLAIM_RULES },
  "tcy-claim-synths": { kind: "record", rules: TCY_CLAIM_SYNTHS_RULES },
  "tcy-claim-loans": { kind: "record", rules: TCY_CLAIM_LOANS_RULES },
  "thornode-v1-sends": { kind: "list", options: () => V1_SENDS_LIST },
  "thornode-v1-block": { kind: "record", rules: V1_BLOCK_TIME_RULES },
  "mayanode-fee": { kind: "record", rules: MAYANODE_FEE_RULES },
};
