import type { Action } from "@xchainjs/xchain-midgard";
import { assetFromStringEx, AssetType } from "@xchainjs/xchain-util";
import { MAYA, type Protocol, THORCHAIN } from "../../domain/Protocol.ts";

export function parseMidgardDate(nanoTimestamp: string): Date {
  return new Date(parseInt(nanoTimestamp) / 1000000);
}

export function getActionDate(action: Action): Date {
  return parseMidgardDate(action.date);
}

// A Rujira liquid bond of bRUNE needs RUNE's price: bRUNE is worth one RUNE but has no market price
// (docs/specs/rujira.md)
export function needsRunePrice(action: Action): boolean {
  const contract = action.metadata?.contract;
  return contract?.contractType === "wasm-rujira-staking/liquid.bond" && /^\d+x\/brune$/.test(contract.funds ?? "");
}

// The destination address at a memo's field. A memo can give a refund address after the destination,
// as DESTADDR/REFUNDADDR (https://dev.thorchain.org/concepts/memos.html#swap); outputs are paid to the
// destination alone. Undefined when the field is missing or empty.
export function memoDestination(memo: string, field: number): string | undefined {
  return memo.split(":")[field]?.split("/")[0] || undefined;
}

// Whether a memo's destination is a THORName (or Maya's MAYAName) rather than an address: 1 to 30 letters, digits, "-",
// "_" or "+" (https://dev.thorchain.org/concepts/thornames.html). The protocol pays the address the name resolves to, so
// no output carries the name. Addresses are longer, bar some XRP ones; callers ask only when no output matches the field.
export function isMemoName(destination: string): boolean {
  return /^[a-z0-9+_-]{1,30}$/i.test(destination);
}

// The refund address a memo's field gives after its destination (DESTADDR/REFUNDADDR), when it gives one
export function memoRefundAddress(memo: string, field: number): string | undefined {
  return memo.split(":")[field]?.split("/")[1] || undefined;
}

// The one coin of a Midgard tx whose coin is read as a leg, or undefined when it has none. A tx can list several
// coins (a Cosmos MsgSend can carry several denoms); the interpreters map one, so a second would be dropped
// without notice. It throws instead, and the action is reported as failed (docs/specs/activity.md).
export function onlyCoin<C>(tx: { coins: C[] } | undefined, what: string): C | undefined {
  if (tx && tx.coins.length > 1) {
    throw new Error(`${what}: expected 1 coin but there were ${tx.coins.length}`);
  }

  return tx?.coins[0];
}

// The one coin of a tx that must carry exactly one. It throws, failing the action, for several coins (as onlyCoin
// does) and also for no coin or no tx, where onlyCoin gives undefined.
export function oneCoin<C>(tx: { coins: C[] } | undefined, what: string): C {
  if (!tx) {
    throw new Error(`${what}: expected 1 coin but there was no tx`);
  }

  const coin = onlyCoin(tx, what);

  if (!coin) {
    throw new Error(`${what}: expected 1 coin but there were 0`);
  }

  return coin;
}

export function toMidgardNanoTimestamp(date: Date): string {
  return (date.getTime() * 1000000).toString();
}

function tickerRename(ticker: string) {
  const renames: { [key: string]: string } = {
    LUNA: "LUNC",
    UST: "USTC",
  };

  return renames[ticker] ?? ticker;
}

// Assets that live on THORChain (or Maya) but represent another chain's asset, by Midgard notation.
// A synth is pool-backed exposure, a different holding: it always gets its own name. Trade and secured
// assets are the same asset held 1:1 on THORChain, so by default they keep the L1 asset's name; the
// config can prefix them instead (docs/specs/assets.md).
const ASSET_KINDS: { [type: number]: { separator: string; name: string; prefixed: (protocol: Protocol) => boolean } } =
  {
    [AssetType.SYNTH]: { separator: "/", name: "Synth", prefixed: () => true },
    [AssetType.TRADE]: { separator: "~", name: "Trade", prefixed: (protocol) => protocol.prefixTradeAssets ?? false },
    [AssetType.SECURED]: {
      separator: "-",
      name: "Secured",
      prefixed: (protocol) => protocol.prefixSecuredAssets ?? false,
    },
  };

// Cosmos denoms on THORChain such as x/ruji parse as a synth of chain X, but are native tokens
const NATIVE_DENOM_CHAIN = "X";

// The one x/<name> token exported by its ticker: Summ lists the real token. Any other is Rujira.<ticker>, also one not
// seen yet, so Summ never prices it as another token (BRUNE is BitRunes there; docs/specs/assets.md)
const LISTED_DENOM_TICKER = "RUJI";

// The Rujira tokens whose name must stay the same should THORChain list one as a native asset (THOR.BRUNE)
const RUJIRA_TOKENS = new Set(["BRUNE", "YBRUNE", "SRUJI", "STCY", "SNAMI"]);

// A liquid bond's receipt token is the staking contract's `staking-<bond denom>` TokenFactory denom. Named by the
// symbol in its on-chain denom metadata (`/cosmos/bank/v1beta1/denoms_metadata`).
export const RECEIPT_TOKENS: { [denom: string]: string } = {
  "x/staking-x/ruji": "X/SRUJI",
  "x/staking-x/brune": "X/YBRUNE",
  "x/staking-tcy": "X/STCY",
  "x/staking-thor.nami": "X/SNAMI",
};

// Rujira's share denoms hold the denoms of the assets they are a share of: rune, x/ruji, thor.nami, btc-btc,
// eth-usdc-0x… A contract address is 20 characters or more, which no chain or ticker is
const SHARE_ASSET = "(?:rune|tcy|x/[a-z0-9]+|thor\\.[a-z0-9]+|[a-z]+-[a-z0-9]+(?:-[a-z0-9]{20,})?)";

// A share of a lending vault (x/ghost-vault/btc-btc) or of a pool (x/bow-xyk-x/ruji-rune), and the name it gets
const SHARE_DENOMS: [RegExp, string][] = [
  [new RegExp(`^x/ghost-vault/(${SHARE_ASSET})$`, "i"), "RujiraLend"],
  [new RegExp(`^x/bow-xyk-(${SHARE_ASSET})-(${SHARE_ASSET})$`, "i"), "RujiraLP"],
];

// x/bow-xyk-x/ruji-eth-usdc-0x… → RujiraLP.THOR.RUJI.ETH.USDC, x/ghost-vault/btc-btc → RujiraLend.BTC.BTC: the shape
// of ThorLP.BTC.BTC
function shareCurrency(denom: string): string | undefined {
  for (const [pattern, prefix] of SHARE_DENOMS) {
    const assets = denom.match(pattern)?.slice(1);

    if (assets) {
      return [prefix, ...assets.map(shareAsset)].join(".");
    }
  }

  return undefined;
}

// btc-btc → BTC.BTC, eth-usdc-0x… → ETH.USDC, and THORChain's own rune, x/ruji, thor.nami → THOR.RUNE, THOR.RUJI, THOR.NAMI
function shareAsset(denom: string): string {
  const [chain, ticker] = denom.toUpperCase().split("-");
  return ticker ? `${chain}.${ticker}` : `THOR.${chain.replace(/^(X\/|THOR\.)/, "")}`;
}

// Any other denom made of several parts (x/nami-index-…-rcpt, x/<creator>/<name>). Read as an asset it gives one part's
// name, so different tokens would share a name: the whole denom names it instead. Not its on-chain symbol, which is not
// unique either (two index tokens are RJI)
const COMPOUND_DENOM = /^x\/.*[^a-z0-9]/i;

// currency is what the CSV exports; displayCurrency is for descriptions, in Midgard's notation.
// See docs/specs/assets.md.
export function parseMidgardAsset(
  assetStr: string,
  protocol: Protocol = THORCHAIN,
): {
  blockchain: string;
  currency: string;
  displayCurrency: string;
} {
  const notation = RECEIPT_TOKENS[assetStr.toLowerCase()] ?? assetStr;

  if (COMPOUND_DENOM.test(notation)) {
    const denom = notation.toUpperCase();
    // Without a slash, which breaks Summ's ledger view
    return {
      blockchain: protocol.nativeChain,
      currency: shareCurrency(notation) ?? denom.replaceAll("/", "."),
      displayCurrency: denom,
    };
  }

  let asset;

  try {
    asset = assetFromStringEx(notation);
  } catch (e) {
    throw new Error(`Failed to parse asset string: "${assetStr}"`);
  }

  // Update ticker if it has been renamed
  const ticker = tickerRename(asset.ticker);

  const denomTicker = asset.ticker.toUpperCase();
  const rujira = `Rujira.${denomTicker}`;

  if (asset.type === AssetType.SYNTH && asset.chain.toUpperCase() === NATIVE_DENOM_CHAIN) {
    const currency = denomTicker === LISTED_DENOM_TICKER ? LISTED_DENOM_TICKER : rujira;
    return { blockchain: protocol.nativeChain, currency, displayCurrency: ticker };
  }

  const kind = ASSET_KINDS[asset.type];

  if (!kind) {
    // Should THORChain ever list a Rujira token as a native asset (THOR.BRUNE, as x/ruji became THOR.RUJI; none
    // today): the denom's name, so a holding never splits
    const native = asset.chain.toUpperCase() === THORCHAIN.nativeChain && RUJIRA_TOKENS.has(denomTicker);
    return { blockchain: asset.chain, currency: native ? rujira : ticker, displayCurrency: ticker };
  }

  // e.g. synth BTC/BTC lives on THORChain: ThorSynth.BTC.BTC, so Summ never mixes it with L1 BTC, and
  // without a slash, which breaks Summ's ledger view
  return {
    blockchain: protocol.nativeChain,
    currency: kind.prefixed(protocol) ? `${protocol.assetNamePrefix}${kind.name}.${asset.chain}.${ticker}` : ticker,
    displayCurrency: `${asset.chain}${kind.separator}${ticker}`,
  };
}

export function parseMidgardPool(pool: string): string {
  const { blockchain, currency } = parseMidgardAsset(pool);
  return `${blockchain}.${currency}`;
}

// Below these heights the protocol took a native deposit's affiliate cut before queueing its swap, and Midgard lists
// the input after the cut with no output for it (docs/specs/fees.md, Affiliate cut taken from a deposit):
// - the protocol's own asset (RUNE, CACAO): until the cut became part of the swap's outbound (THORNode v3.0.0,
//   Mayanode v1.118.0);
// - another native asset (a synth): until the cut became a swap of its own with the same txid, which Midgard adds back
//   to the input (THORNode v2.137.0, Mayanode v1.112.0).
// A trade asset never: before THORNode v2.137.0 the trade account kept the cut, and from it the cut is a swap.
export const SWAP_CUT_BEFORE_HEIGHT: Record<string, { nativeAsset: number; otherAsset: number }> = {
  [THORCHAIN.id]: { nativeAsset: 18972070, otherAsset: 18393714 },
  [MAYA.id]: { nativeAsset: 10253469, otherAsset: 8788026 },
};

// The affiliates a swap or add memo names and its fee slots (=:ASSET:DEST:LIMIT:AFFILIATE:FEE,
// +:POOL:PAIRED:AFFILIATE:FEE; several affiliates as 'a/b', fees as '10/20' or '10'; an empty slot is ''). With no
// memo listed, Midgard's affiliate and affiliateFee, which hold one each.
function memoFields(action: Action): { names: string[]; slots: string[] } {
  const meta = action.metadata?.swap ?? action.metadata?.addLiquidity ?? action.metadata?.refund;
  const memo = meta?.memo ?? "";

  if (!memo) {
    return { names: meta?.affiliateAddress ? [meta.affiliateAddress] : [], slots: [meta?.affiliateFee ?? ""] };
  }

  const field = action.type === "addLiquidity" ? 4 : 5;
  const fields = memo.split(":");
  const names = (fields[field - 1] ?? "").split("/").filter(Boolean);
  return { names, slots: names.length ? (fields[field] ?? "").split("/") : [] };
}

// The fee in basis points of each affiliate a memo names: a fee each, or one fee for every one of them (THORNode)
export function affiliateBps(action: Action): bigint[] {
  const { names, slots } = memoFields(action);

  if (names.length === 0) {
    return [];
  }

  const fees = slots.filter((slot) => /^\d+$/.test(slot)).map(BigInt);
  const bps = fees.length === 1 && names.length > 1 ? names.map(() => fees[0]) : fees;
  return bps.filter((b) => b > 0n);
}

// From Mayanode v1.112.0 an affiliate with no fee of its own takes its Maya name's default fee, which no source here
// gives: an empty slot, or a later Maya name (not an address) when one fee is given for several (memo_parser.go)
function hasMayaDefaultFee(action: Action, protocol: Protocol): boolean {
  if (protocol.id !== MAYA.id || Number(action.height) < SWAP_CUT_BEFORE_HEIGHT[MAYA.id].otherAsset) {
    return false;
  }

  const { names, slots } = memoFields(action);
  const laterName = names
    .slice(slots.length)
    .some((name) => !name.toLowerCase().startsWith(protocol.nativeAddressPrefix));
  return names.length > 0 && (slots.some((slot) => !/^\d+$/.test(slot)) || laterName);
}

// A memo's first field says what the tx asks for; '=', 's', 'swap' and the limit orders 'lo' and 'limito' ask for a swap
function isSwapMemo(action: Action): boolean {
  const meta = action.metadata?.swap ?? action.metadata?.refund;
  return ["=", "s", "swap", "lo", "limito"].includes((meta?.memo ?? "").split(":")[0].toLowerCase());
}

// A swap (or the refund of one) of a native deposit whose affiliate cut the protocol took before queueing it: "fee"
// when the memo gives every fee, "unknown" when a Maya name's default fee may have been cut too
function swapCut(action: Action, protocol: Protocol): "fee" | "unknown" | undefined {
  const asset = action.in[0]?.coins?.[0]?.asset ?? "";
  const cutoff = SWAP_CUT_BEFORE_HEIGHT[protocol.id];
  const inScope =
    (action.type === "swap" || (action.type === "refund" && isSwapMemo(action))) &&
    !!cutoff &&
    !asset.includes("~") &&
    Number(action.height) < (asset === protocol.nativeAsset ? cutoff.nativeAsset : cutoff.otherAsset) &&
    action.in.length === 1 &&
    !!action.in[0].address?.toLowerCase().startsWith(protocol.nativeAddressPrefix);
  if (!inScope || memoFields(action).names.length === 0) {
    return undefined;
  }

  return hasMayaDefaultFee(action, protocol) ? "unknown" : affiliateBps(action).length ? "fee" : undefined;
}

export function isSwapAfterCut(action: Action, protocol: Protocol): boolean {
  return swapCut(action, protocol) === "fee";
}

// A swap in scope whose cut is not known: a Maya name's default fee may have been cut
export function isSwapCutUnknown(action: Action, protocol: Protocol): boolean {
  return swapCut(action, protocol) === "unknown";
}

// An add with an affiliate fee: THORNode and Mayanode add the fee's share of each deposit as the affiliate's own
// position, and Midgard lists the wallet's deposits after it
export function isAddAfterCut(action: Action): boolean {
  return action.type === "addLiquidity" && affiliateBps(action).length > 0;
}
