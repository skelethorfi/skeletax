import type { Action } from "@xchainjs/xchain-midgard";

// What happened to a wallet's node bonds between two reads of them (docs/specs/bond.md, Rewards at each churn)

const ONE_RUNE = 100_000_000n;

// A smaller loss waits until the losses since the last row add up to this: a node pays its own 0.02 RUNE transaction
// fees from its bond, so most falls are a provider's tiny share of one (docs/specs/bond.md)
const LOSS_ROW_FROM = ONE_RUNE / 100n;

// A fall of up to 1 part in 1,000 is a loss without comparing it with the other providers': nobody moves so little
const TINY_LOSS = 1000n;

// With nobody to compare with (other providers often leave with the wallet), 1 part in 10
const SMALL_LOSS = 10n;

// A node's bond after a block, by provider
export interface BondRead {
  node: string;
  height: number;
  // Of the block, Unix nanoseconds; the read before a churn has the churn's
  date: string;
  // The block completed a churn, so it added the rewards
  churn: boolean;
  // The churn Midgard lists before this read's own: a read missing since then leaves a gap
  previousChurn: number;
  // Base units (1e8)
  providers: { address: string; bond: string }[];
}

// The wallet's own bond or unbond on a node
export interface BondMove {
  node: string;
  height: number;
  date: string;
  txid: string;
  // Into the node, base units: below 0 for an unbond
  amount: bigint;
}

// What happened to the wallet's bond between two reads, besides its own bonds and unbonds.
// reward: a churn added it. loss: taken from every provider alike (slashing, the node's fees). emptied: an unbond left
// nothing, so it paid back all the principal. unread: a change over churns with no read. unexplained: none of these.
export interface BondChange {
  node: string;
  change: "reward" | "loss" | "emptied" | "unread" | "unexplained";
  height: number;
  date: string;
  // The block of the read before
  since: number;
  // Base units; an unread or unexplained fall is below 0
  amount: string;
  // A reward found away from a listed churn
  unlisted?: boolean;
  // An unread fall too small to be bond that was moved
  minor?: boolean;
  // The unbond that emptied the bond
  unbond?: string;
}

export function getBondChangeDate(change: BondChange): Date {
  return new Date(Number(BigInt(change.date) / 1_000_000n));
}

// The wallet's own bonds and unbonds, oldest first
export function bondMoves(actions: Action[], wallet: string): BondMove[] {
  const own = wallet.toLowerCase();
  return actions
    .filter((action) => ["bond", "unbond"].includes(action.type) && action.status === "success")
    .filter((action) => {
      // UNBOND:<node>:<amount>:<provider>: an operator's unbond of another provider's bond
      const provider = (action.metadata as any).bond?.memo?.split(":")[3]?.toLowerCase();
      const isOther = (action.type as string) === "unbond" && provider && provider !== own;
      return action.in[0]?.address?.toLowerCase() === own && !isOther;
    })
    .map((action) => {
      const isBond = (action.type as string) === "bond";
      const amount = BigInt((isBond ? action.in[0] : action.out[0])?.coins[0]?.amount ?? 0);
      return {
        node: (action.metadata as any).bond.nodeAddress,
        height: Number(action.height),
        date: action.date,
        txid: action.in[0].txID ?? "",
        amount: isBond ? amount : -amount,
      };
    })
    .sort((a, b) => a.height - b.height || Number(BigInt(a.date) - BigInt(b.date)));
}

export function bondOf(read: BondRead, wallet: string): bigint {
  const own = wallet.toLowerCase();
  return BigInt(read.providers.find(({ address }) => address.toLowerCase() === own)?.bond ?? 0);
}

// Every change of the wallet's bond on each node, from the reads and the wallet's own moves. Pure, and a later read
// never alters an earlier change, so rows already exported stay as they are.
export function bondChanges(reads: BondRead[], moves: BondMove[], wallet: string): BondChange[] {
  return [...new Set(moves.map(({ node }) => node))].flatMap((node) =>
    nodeChanges(
      reads.filter((read) => read.node === node).sort((a, b) => a.height - b.height),
      moves.filter((move) => move.node === node),
      wallet,
    ),
  );
}

function nodeChanges(reads: BondRead[], moves: BondMove[], wallet: string): BondChange[] {
  const changes: BondChange[] = [];
  let last: BondRead | undefined;
  // Losses too small for a row yet
  let small = 0n;

  for (const read of reads) {
    const before = last ? bondOf(last, wallet) : 0n;
    const own = moves.filter(({ height }) => height > (last?.height ?? -1) && height <= read.height);

    // Nothing was bonded, so nothing can have changed
    if (before === 0n && own.length === 0) {
      last = read;
      continue;
    }

    const now = bondOf(read, wallet);
    // With nothing bonded, churns before the wallet's own bond don't matter
    const since = before === 0n ? own[0].height - 1 : last!.height;
    const expected = own.reduce((sum, { amount }) => sum + amount, before);
    const difference = now - expected;
    const lastUnbond = own.findLastIndex(({ amount }) => amount < 0n);
    const bondedAfter = own.slice(lastUnbond + 1).reduce((sum, { amount }) => sum + amount, 0n);
    const isEmptied = lastUnbond >= 0 && now === bondedAfter;
    // Nothing can change after the unbond that emptied the bond, though the read may be much later
    const { height, date } = isEmptied ? own[lastUnbond] : read;
    const add = (change: BondChange["change"], amount: bigint, extra: Partial<BondChange> = {}) =>
      changes.push({
        node: read.node,
        change,
        height,
        date,
        since,
        amount: amount.toString(),
        ...extra,
      });

    // The most the wallet had bonded between the reads
    const bonded = own.reduce((sum, { amount }) => (amount > 0n ? sum + amount : sum), before);
    const isAlone = others(last, wallet).length === 0;
    const isUpTo = (part: bigint) => -difference * part <= bonded;
    // THORChain takes 1 RUNE from an operator's first bond
    const isFirstBondFee = before === 0n && -difference <= ONE_RUNE;

    if (before === 0n && own[0].amount < 0n) {
      // It unbonded RUNE that no listed bond put there: that is not a reward
      add("unexplained", difference);
    } else if (difference !== 0n && read.previousChurn > since) {
      add("unread", difference, difference < 0n && (isFirstBondFee || isUpTo(TINY_LOSS)) ? { minor: true } : {});
    } else if (difference > 0n) {
      if (last && (read.churn || isAlone || isShared(difference, [before, bonded], last, read, wallet))) {
        add("reward", difference, read.churn ? {} : { unlisted: true });
      } else {
        add("unexplained", difference);
      }
    } else if (difference < 0n) {
      const isGone = now === 0n && !isEmptied;
      const isLoss =
        isUpTo(TINY_LOSS) ||
        (isEmptied || isAlone ? isUpTo(SMALL_LOSS) : isShared(difference, [before, bonded], last!, read, wallet));

      if (isFirstBondFee || (!isGone && isLoss)) {
        small -= difference;
      } else {
        add("unexplained", difference);
      }
    }

    if (small >= LOSS_ROW_FROM || (isEmptied && small > 0n)) {
      add("loss", small);
      small = 0n;
    }

    if (isEmptied) {
      add("emptied", 0n, { unbond: own[lastUnbond].txid });
    }

    last = read;
  }

  return changes;
}

// The other providers with 1 RUNE or more
function others(read: BondRead | undefined, wallet: string): { address: string; bond: string }[] {
  return (read?.providers ?? []).filter(
    ({ address, bond }) => address.toLowerCase() !== wallet.toLowerCase() && BigInt(bond) >= ONE_RUNE,
  );
}

// A churn's rewards, slashing and the node's fees change every provider's bond by the same part. A REBOND, a LEAVE or an
// operator's unbond of one provider doesn't. One other provider that changed by the same part is enough: the rest may
// have bonded meanwhile. bases: what the wallet had bonded at the time, which its own bond between the reads leaves open.
function isShared(difference: bigint, bases: bigint[], last: BondRead, read: BondRead, wallet: string): boolean {
  return bases
    .filter((base) => base > 0n)
    .some((base) =>
      others(last, wallet).some(({ address, bond }) => {
        const share = (difference * BigInt(bond)) / base;
        // Shares are rounded, and move a little when a provider bonds between two changes
        return abs(bondOf(read, address) - BigInt(bond) - share) <= abs(share) / 100n + 100n;
      }),
    );
}

function abs(value: bigint): bigint {
  return value < 0n ? -value : value;
}
