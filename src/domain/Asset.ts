import { assetFromStringEx, AssetType } from "@xchainjs/xchain-util";

// Where an asset lives and what it is (docs/specs/assets.md, docs/specs/activity.md):
// native: a chain's own coin or a protocol's token (BTC.BTC, THOR.RUNE, THOR.TCY, x/ruji)
// token: a token on an L1 chain (ETH.USDC-0X…)
// synth, trade, secured: held on THORChain or Maya, for an L1 asset (BTC/BTC, BTC~BTC, BTC-BTC)
// position: a share of a pool, its notation the pool (BTC.BTC, or BTC/BTC for savers)
export type AssetKind = "native" | "token" | "synth" | "trade" | "secured" | "position";

// lp: units of a liquidity pool; savers: a savers position, denominated in the asset saved; runepool:
// RUNEPool units (RUNE lent to the protocol-owned liquidity); merge: shares of a Rujira merge pool
export type PositionKind = "lp" | "savers" | "runepool" | "merge";

export interface Asset {
  // As the source writes it: Midgard notation, or a Cosmos denom (x/ruji). Exporters name it.
  notation: string;
  kind: AssetKind;
  position?: PositionKind;
}

export function toPositionAsset(pool: string): Asset {
  return { notation: pool, kind: "position", position: pool.includes("/") ? "savers" : "lp" };
}

const KINDS: { [type in AssetType]: AssetKind } = {
  [AssetType.NATIVE]: "native",
  [AssetType.TOKEN]: "token",
  [AssetType.SYNTH]: "synth",
  [AssetType.TRADE]: "trade",
  [AssetType.SECURED]: "secured",
};

// Cosmos denoms on THORChain such as x/ruji parse as a synth of chain X (x/bow-xyk-thor.nami-… as an L1 token), but
// are native tokens
const NATIVE_DENOM = /^x\//i;

export function toAsset(notation: string): Asset {
  let parsed;

  try {
    parsed = assetFromStringEx(notation);
  } catch (e) {
    throw new Error(`Failed to parse asset string: "${notation}"`);
  }

  return { notation, kind: NATIVE_DENOM.test(notation) ? "native" : KINDS[parsed.type] };
}
