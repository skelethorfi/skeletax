// The search behind `npm run fixture -- similar`: public txs with the shape of a given one, from random places in a
// wide range of blocks (docs/specs/fixtures.md, Search for a public tx)

import type { Action } from "@xchainjs/xchain-midgard";
import { type Protocol, THORCHAIN } from "../domain/Protocol.ts";
import { THORNODE_V1_LAST_HEIGHT } from "../sources/thorchain/ThornodeService.ts";
import { heightCutoffs } from "./Anonymise.ts";
import { getActionShape, sameShape } from "./Shape.ts";

// Both chains make a block about every 6 s
const BLOCKS_PER_DAY = 14_400;
// The gateway's THORChain node keeps about 6 weeks of Cosmos txs (checked 2026-12-24), and a contract action maps only
// with its Cosmos tx
const CONTRACT_DAYS = 30;
// Blocks left out on each side of the given tx: 30 days, or a sixth of a range too short for that
const GAP_DAYS = 30;
const GAP_SHARE = 6;
// Pages read from each start: many starts find more than one long walk, as a page of a common type spans minutes
const PAGES_PER_START = 3;

export interface SearchRange {
  // Heights searched: from <= height < until, more than gap from own
  from: number;
  until: number;
  own: number;
  gap: number;
}

export interface Match {
  action: Action;
  // Fields only one of the two txs has: "+metadata.swap.x" the match, "-metadata.swap.x" the given tx
  fields: string[];
}

/**
 * The blocks where a tx maps by the same rules as one at height own: between the cutoffs around it, where a mapper's
 * rule (heightCutoffs) or the THORNode API that serves the tx changes. A contract action's are the latest blocks,
 * whatever its own height.
 */
export function searchRange(protocol: Protocol, type: string, own: number, tip: number): SearchRange {
  const cutoffs = [...heightCutoffs(protocol), ...(protocol.id === THORCHAIN.id ? [THORNODE_V1_LAST_HEIGHT + 1] : [])];
  const until = Math.min(tip + 1, ...cutoffs.filter((cutoff) => cutoff > own));
  const from = Math.max(1, ...cutoffs.filter((cutoff) => cutoff <= own));
  const range =
    type === "contract" ? { from: Math.max(1, tip - CONTRACT_DAYS * BLOCKS_PER_DAY), until: tip + 1 } : { from, until };
  const gap = Math.floor(Math.min(GAP_DAYS * BLOCKS_PER_DAY, (range.until - range.from) / GAP_SHARE));
  return { ...range, own, gap };
}

export function inRange({ from, until, own, gap }: SearchRange, height: number): boolean {
  return height >= from && height < until && Math.abs(height - own) > gap;
}

// A height of the range, each equally likely
export function randomHeight({ from, until, own, gap }: SearchRange, random: () => number = Math.random): number {
  // The heights left out, as [start, end) inside the range
  const start = Math.min(Math.max(own - gap, from), until);
  const end = Math.max(Math.min(own + gap + 1, until), start);
  const height = from + Math.floor(random() * (until - from - (end - start)));
  return height < start ? height : height + (end - start);
}

/**
 * Up to `count` public txs with the target's shape, at most one from each random start, those with the target's
 * fields first. getPage gives Midgard's actions of a type back from a height, or the page of a token.
 */
export async function findSimilar(
  target: Action,
  range: SearchRange,
  options: {
    count: number;
    pages: number;
    isPrivate: (action: Action) => boolean;
    getPage: (height: number, token?: string) => Promise<{ actions: Action[]; nextPageToken?: string }>;
    onError: (error: Error) => void;
    // True once no more pages should be asked for: a slow search ends with what it has found
    expired?: () => boolean;
    random?: () => number;
  },
): Promise<Match[]> {
  const shape = getActionShape(target);
  const matches = new Map<string, Match>();
  let failed = 0;
  let pages = 0;
  let lastError: Error | undefined;
  const canAsk = () => pages < options.pages && !options.expired?.();

  while (canAsk() && matches.size < options.count) {
    const start = randomHeight(range, options.random);
    const found: Match[] = [];
    let token: string | undefined;

    for (let page = 0; page < PAGES_PER_START && canAsk() && !found.length; page++) {
      pages++;
      let response;

      // Midgard times out on some searches: another start may not
      try {
        response = await options.getPage(start, token);
      } catch (error) {
        failed++;
        lastError = error as Error;
        options.onError(lastError);
        break;
      }

      found.push(
        ...response.actions
          .filter((action) => inRange(range, Number(action.height)) && !options.isPrivate(action))
          .filter((action) => sameShape(getActionShape(action), shape) && !matches.has(matchKey(action)))
          .map((action) => ({ action, fields: fieldDiff(target, action) })),
      );
      token = response.nextPageToken;
      const last = response.actions.at(-1);

      // Past the range, or into the blocks left out
      if (!token || !last || !inRange(range, Number(last.height))) {
        break;
      }
    }

    const [closest] = found.sort(byFields);

    if (closest) {
      matches.set(matchKey(closest.action), closest);
    }
  }

  if (lastError && failed === pages) {
    throw lastError;
  }

  return [...matches.values()].sort(byFields);
}

const byFields = (a: Match, b: Match) => a.fields.length - b.fields.length;
const matchKey = (action: Action) => `${action.height} ${action.in[0]?.txID}`;

// The fields only one of two actions has. Of one shape, they can still differ: a streamed swap's metadata, or an
// attribute a contract's later version adds
export function fieldDiff(target: Action, match: Action): string[] {
  const before = fieldPaths(target);
  const after = fieldPaths(match);
  return [
    ...[...after].filter((field) => !before.has(field)).map((field) => `+${field}`),
    ...[...before].filter((field) => !after.has(field)).map((field) => `-${field}`),
  ];
}

// "metadata.swap.memo", "in[].coins[].asset", …
function fieldPaths(value: unknown, prefix = "", paths = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    value.forEach((item) => fieldPaths(item, `${prefix}[]`, paths));
  } else if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      const field = prefix ? `${prefix}.${key}` : key;
      paths.add(field);
      fieldPaths(child, field, paths);
    }
  }

  return paths;
}
