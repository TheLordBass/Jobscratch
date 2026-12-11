import type { MorningApi } from "@/lib/jobspy-helper";

/*
 * Keeps the morning run within the SerpApi plan (Google Jobs and LinkedIn via Google): each morning
 * it spends an even share of the searches left until the plan renews, and takes the titles in turn,
 * starting each morning where the last one stopped, so every title still comes round every few days.
 * LinkedIn via Google looks back a week, and Google Jobs keeps jobs up for longer, so a title searched
 * every few days misses little.
 */

/** The morning APIs that spend SerpApi searches. */
export const SERPAPI_SITES: readonly MorningApi[] = ["google_jobs", "linkedin_google"];

/** A share of the free plan (250 a month), when SerpApi can't say what's left. */
export const FALLBACK_DAILY_SEARCHES = 8;

export interface SerpApiAccount {
  /** Searches left this month, extra credits included. */
  left: number;
  /** Searches used this month. */
  used: number;
  /** When the plan renews, YYYY-MM-DD. */
  renews?: string;
}

interface AccountResponse {
  total_searches_left?: number;
  plan_searches_left?: number;
  this_month_usage?: number;
  plan_renewal_date?: string;
}

/** What's left of the SerpApi plan. Asking costs no search. Undefined if SerpApi doesn't answer. */
export async function serpApiAccount(key: string, signal?: AbortSignal): Promise<SerpApiAccount | undefined> {
  try {
    const response = await fetch(`https://serpapi.com/account.json?api_key=${encodeURIComponent(key)}`, { signal, cache: "no-store" });
    if (!response.ok) return undefined;
    const data = (await response.json()) as AccountResponse;
    const left = data.total_searches_left ?? data.plan_searches_left;
    if (typeof left !== "number") return undefined;
    return {
      left: Math.max(0, left),
      used: Math.max(0, data.this_month_usage ?? 0),
      renews: /^\d{4}-\d{2}-\d{2}$/.test(data.plan_renewal_date ?? "") ? data.plan_renewal_date : undefined,
    };
  } catch {
    return undefined;
  }
}

/** Today's share of the searches left: an even split over the days until the plan renews, today included. */
export function dailyAllowance(account: SerpApiAccount | undefined, now = new Date()): number {
  if (!account) return FALLBACK_DAILY_SEARCHES;
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const renews = account.renews ? Date.parse(`${account.renews}T00:00:00Z`) : NaN;
  const days = Number.isFinite(renews) ? Math.max(1, Math.round((renews - today) / 86_400_000)) : 30;
  return Math.floor(account.left / days);
}

export interface PlannedSearch {
  term: string;
  location: string;
}

/**
 * Which SerpApi searches to run today, for each SerpApi site: every (title, place) search for each
 * site, in turn from `start` (wrapping round), while they fit in `allowance`. A Google Jobs search
 * can cost up to `costs.google_jobs` (its pages); the others one each.
 */
export function planSerpApiSearches(
  searches: PlannedSearch[],
  sites: MorningApi[],
  allowance: number,
  start: number,
  costs: Partial<Record<MorningApi, number>> = {},
): Partial<Record<MorningApi, PlannedSearch[]>> {
  const paid = sites.filter((site) => SERPAPI_SITES.includes(site));
  const plan: Partial<Record<MorningApi, PlannedSearch[]>> = Object.fromEntries(paid.map((site) => [site, []]));
  const all = searches.flatMap((search) => paid.map((site) => ({ site, search })));
  if (!all.length) return plan;
  let left = Math.max(0, Math.floor(allowance));
  const from = ((Math.floor(start) % all.length) + all.length) % all.length;
  for (let i = 0; i < all.length; i++) {
    const { site, search } = all[(from + i) % all.length];
    const cost = Math.max(1, Math.floor(costs[site] ?? 1));
    if (cost > left) break;
    left -= cost;
    plan[site]!.push(search);
  }
  return plan;
}
