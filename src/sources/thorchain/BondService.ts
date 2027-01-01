import { API_URLS } from "../../config/apiUrls.ts";
import { FetchError, withRetry } from "../Retry.ts";
import { http } from "../http.ts";
import type { RecordStore } from "../store/RecordStore.ts";
import { bondReadList } from "../store/Sources.ts";
import { type BondMove, bondOf, type BondRead } from "./BondChanges.ts";

// The node no longer keeps the state of a block this old
export class HeightNotServedError extends FetchError {}

interface Churn {
  height: number;
  date: string;
}

// The provider's bond around each churn, from THORNode at past heights: no source lists the rewards
// (docs/specs/bond.md, Rewards at each churn)
export class BondService {
  // No state is served up to this height
  private notServedUpTo = 0;

  private store: RecordStore;
  private source: string;
  constructor(store: RecordStore, source: string = "thornode-bond") {
    this.store = store;
    this.source = source;
  }

  // The reads of every node the wallet bonded to: the block before each churn and the churn, and each of the wallet's
  // unbonds. Each is stored as soon as it is read, so a fetch that fails part way resumes there. Heights no longer
  // served are left out, which bondChanges reports as a gap.
  async getReads(wallet: string, moves: BondMove[]): Promise<BondRead[]> {
    if (this.store.addedSinceReplay(this.source)) {
      throw new FetchError(
        'the replayed run read no bonds at churns: replay it with the accruedBondRewards it had, not "income-at-each-churn"',
      );
    }

    return this.store.list(
      this.source,
      wallet,
      async () => {
        const churns = await this.churns();
        const reads: BondRead[] = [];

        for (const node of new Set(moves.map((move) => move.node))) {
          reads.push(
            ...(await this.nodeReads(
              wallet,
              node,
              moves.filter((move) => move.node === node),
              churns,
            )),
          );
        }

        return { data: reads, url: `${API_URLS.thornode}/thorchain/node/<node>?height=` };
      },
      bondReadList(wallet),
    );
  }

  private async nodeReads(wallet: string, node: string, moves: BondMove[], churns: Churn[]): Promise<BondRead[]> {
    const points = readPoints(node, moves, churns);
    const { keyOf, rules } = bondReadList(wallet);
    const stored = new Set(this.store.keys(this.source));
    const reads: BondRead[] = [];
    console.log(`[Bond] ${wallet}: ${node} at ${points.length} heights`);

    for (const [i, point] of points.entries()) {
      const last = reads.at(-1);
      const isEmpty = !!last && bondOf(last, wallet) === 0n;

      if (isEmpty && !moves.some(({ height }) => height > last.height && height <= point.height)) {
        continue;
      }

      const key = keyOf(point);

      if (point.height <= this.notServedUpTo && !stored.has(key)) {
        continue;
      }

      try {
        reads.push(
          await this.store.record(this.source, key, () => this.fetchRead(point), rules, undefined, {
            // --refetch-all: a stored read whose height is no longer served stays
            onFetchError: (error) => {
              if (!(error instanceof HeightNotServedError)) {
                throw error;
              }
            },
          }),
        );
      } catch (error) {
        if (!(error instanceof HeightNotServedError)) {
          throw error;
        }

        this.notServedUpTo = await this.lastNotServed(points.slice(i));
      }
    }

    return reads;
  }

  // The last of the points (oldest first, the first not served) whose height is not served
  private async lastNotServed(points: BondRead[]): Promise<number> {
    let notServed = 0;
    let served = points.length;

    while (served - notServed > 1) {
      const middle = Math.floor((notServed + served) / 2);

      try {
        await withRetry(() => this.fetchRead(points[middle]), `${this.source} ${points[middle].height}`);
        served = middle;
      } catch (error) {
        if (!(error instanceof HeightNotServedError)) {
          throw error;
        }

        notServed = middle;
      }
    }

    return points[notServed].height;
  }

  private async fetchRead(point: BondRead): Promise<{ data: BondRead; url: string }> {
    const url = `${API_URLS.thornode}/thorchain/node/${point.node}?height=${point.height}`;

    try {
      const { data, headers } = await http.get(url);
      // The block the reply is from; a gateway's cache has given another one's. Not every server says.
      const block = headers?.["grpc-metadata-x-cosmos-block-height"];

      if (block && Number(block) !== point.height) {
        throw new FetchError(
          `THORNode's reply for ${point.node} at block ${point.height} is from block ${block}: run it again later`,
        );
      }

      // A node without providers has the object too, so a reply without it says nothing about the bond
      if (!data.bond_providers) {
        throw new Error(`THORNode's reply for ${point.node} at block ${point.height} has no bond_providers`);
      }

      const providers = (data.bond_providers.providers ?? []).map(({ bond_address, bond }: any) => ({
        address: bond_address,
        bond,
      }));
      return { data: { ...point, providers }, url };
    } catch (error: any) {
      // A 500, or Liquify's 503 for the oldest blocks, but trying again doesn't help
      if (/failed to load state|no commit info|No archive nodes/.test(JSON.stringify(error?.response?.data ?? ""))) {
        throw new HeightNotServedError(`THORNode no longer serves block ${point.height}`);
      }

      throw error;
    }
  }

  // The churns Midgard lists, oldest first
  private async churns(): Promise<Churn[]> {
    const { data } = await withRetry(() => http.get(`${API_URLS.midgard}/v2/churns`), "Midgard churns");
    return (data as { height: string; date: string }[])
      .map(({ height, date }) => ({ height: Number(height), date }))
      .sort((a, b) => a.height - b.height);
  }
}

// Where to read a node, oldest first, from the wallet's first bond on; providers are filled in by the read
function readPoints(node: string, moves: BondMove[], churns: Churn[]): BondRead[] {
  const points = new Map<number, BondRead>();
  const previous = (height: number) => churns.findLast((churn) => churn.height < height)?.height ?? 0;
  const add = (height: number, date: string, churn: boolean, previousChurn: number) => {
    if (height >= moves[0].height) {
      points.set(height, { node, height, date, churn, previousChurn, providers: [] });
    }
  };

  // Churns last: an unbond in a churn's block is read as the churn
  moves.filter(({ amount }) => amount < 0n).forEach(({ height, date }) => add(height, date, false, previous(height)));

  for (const { height, date } of churns) {
    add(height - 1, date, false, previous(height));
    add(height, date, true, previous(height));
  }

  return [...points.values()].sort((a, b) => a.height - b.height);
}
