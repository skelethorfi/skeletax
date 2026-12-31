import type { IWallet } from "./IWallet.ts";
import type { AssetNamesConfig, ProtocolId } from "../domain/Protocol.ts";
import type { ReferencePrices } from "../export/summ/prices.ts";

export const MAYA_LIQUIDITY_AUCTION = ["income", "pool-units"] as const;
// Earlier name of 'pool-units', still accepted in configs
export const MAYA_LIQUIDITY_AUCTION_OLD_NAMES: Record<string, MayaLiquidityAuction> = { deposit: "pool-units" };
export type MayaLiquidityAuction = (typeof MAYA_LIQUIDITY_AUCTION)[number];

export const ACCRUED_BOND_REWARDS = ["income-on-unbond", "income-at-each-churn"] as const;
export type AccruedBondRewards = (typeof ACCRUED_BOND_REWARDS)[number];

export const FREQUENCIES = ["monthly", "yearly", "none"] as const;
export type Frequency = (typeof FREQUENCIES)[number];

export interface ITaxConfig {
  fromDate: string;
  toDate: string;
  frequency: Frequency;
  // The IANA time zone whose calendar days the periods are made of, e.g. "Europe/London": set it to the
  // tax software's timezone (docs/specs/periods.md). Default: UTC
  timezone?: string;
  // No longer used (every run fetches the latest data); a warning is shown if set
  cacheDataSources?: boolean;
  outputPath: string;
  // No longer used (unsupported actions are saved in each run's folder); a warning is shown if set
  unsupportedActionsPath?: string;
  // The record store (docs/specs/snapshots.md). Default: store/ next to the config
  storePath: string;
  // Deprecated name of storePath
  cachePath?: string;
  // Days after its date that an action or tx still pending counts as stuck: a default run stops fetching
  // it again (docs/specs/snapshots.md, docs/specs/pending.md). Default: 30
  pendingStuckDays: number;
  // Days after its date that an action still pending may yet finalise (docs/specs/pending.md). Default: 3
  pendingGraceDays: number;
  wallets: IWallet[];
  // Protocols whose Midgard is queried for every wallet. Default: ["thorchain"]
  protocols?: ProtocolId[];
  // How assets that live on THORChain or Maya are named (docs/specs/assets.md). Default: L1 names
  assets?: AssetNamesConfig;
  // Maya's 2023 liquidity auction (docs/specs/maya.md): 'income' (what the auction supplied is income at its
  // end) or 'pool-units' (only the pool units are received; their cost is what was deposited). 'deposit' is
  // the earlier name of 'pool-units'. No default: a run that finds an auction position stops until it is set.
  mayaLiquidityAuction?: MayaLiquidityAuction;
  // The rewards THORChain adds to a node bond (docs/specs/bond.md): 'income-on-unbond' (income when an unbond pays
  // them to the wallet) or 'income-at-each-churn' (income when a churn adds them to the bond). Unset: they are part
  // of the staking withdrawal, not income, and the run warns.
  accruedBondRewards?: AccruedBondRewards;
  // Senders whose transfers to the config's wallets are income, e.g. a project's reward distribution wallet
  // (docs/specs/sends.md). Unset: the known distribution wallets' MAYA (KNOWN_DISTRIBUTORS); set, it replaces
  // them, so [] makes every transfer received a receive
  incomeFrom?: string[];
  // Which rows carry a USD reference price (docs/specs/prices.md): 'all' (default: every row whose asset Midgard
  // prices, and position tokens; fetches prices) or 'swaps' (only swaps, bRUNE sells and TCY distributions, as
  // before October 2026; fetches no price)
  referencePrices?: ReferencePrices;
}
