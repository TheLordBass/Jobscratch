import { afterEach, describe, expect, it, vi } from "vitest";
import { FALLBACK_DAILY_SEARCHES, dailyAllowance, planSerpApiSearches, serpApiAccount } from "@/lib/serpapi-budget";

/* Keeping the morning run within the SerpApi plan. */

afterEach(() => vi.restoreAllMocks());

const titles = ["A", "B", "C", "D"].map((term) => ({ term, location: "Manchester" }));
const terms = (planned?: { term: string }[]) => (planned ?? []).map((search) => search.term);

describe("the SerpApi budget", () => {
  it("shares what's left evenly over the days until the plan renews", () => {
    const now = new Date("2026-12-08T07:00:00Z");
    expect(dailyAllowance({ left: 19, used: 231, renews: "2026-12-10" }, now)).toBe(9);
    expect(dailyAllowance({ left: 250, used: 0, renews: "2027-01-10" }, new Date("2026-12-10T07:00:00Z"))).toBe(8);
    // Renewing today (or a date already gone): all of it.
    expect(dailyAllowance({ left: 5, used: 245, renews: "2026-12-08" }, now)).toBe(5);
    expect(dailyAllowance({ left: 0, used: 250, renews: "2026-12-10" }, now)).toBe(0);
    expect(dailyAllowance(undefined, now)).toBe(FALLBACK_DAILY_SEARCHES);
  });

  it("takes the searches in turn from where the last run stopped, within today's share", () => {
    const plan = planSerpApiSearches(titles, ["reed", "google_jobs", "linkedin_google"], 3, 0);
    expect(Object.keys(plan)).toEqual(["google_jobs", "linkedin_google"]);
    expect(terms(plan.google_jobs)).toEqual(["A", "B"]);
    expect(terms(plan.linkedin_google)).toEqual(["A"]);

    // Next morning, 3 searches later: carries on, and wraps round to the start.
    const next = planSerpApiSearches(titles, ["google_jobs", "linkedin_google"], 6, 3);
    expect(terms(next.linkedin_google)).toEqual(["B", "C", "D"]);
    expect(terms(next.google_jobs)).toEqual(["C", "D", "A"]);

    // Never more than every search once, however much is left.
    const all = planSerpApiSearches(titles, ["linkedin_google"], 100, 2);
    expect(terms(all.linkedin_google)).toEqual(["C", "D", "A", "B"]);
  });

  it("counts every Google Jobs page, and plans nothing when nothing's left", () => {
    const plan = planSerpApiSearches(titles, ["google_jobs"], 7, 0, { google_jobs: 3 });
    expect(terms(plan.google_jobs)).toEqual(["A", "B"]);
    expect(planSerpApiSearches(titles, ["google_jobs", "linkedin_google"], 0, 5)).toEqual({ google_jobs: [], linkedin_google: [] });
  });

  it("asks SerpApi what's left, and says nothing if it doesn't answer", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ total_searches_left: 19, this_month_usage: 231, plan_renewal_date: "2026-12-10" })),
    );
    expect(await serpApiAccount("serp-key")).toEqual({ left: 19, used: 231, renews: "2026-12-10" });
    expect(String(fetch.mock.calls[0][0])).toBe("https://serpapi.com/account.json?api_key=serp-key");
    fetch.mockResolvedValueOnce(new Response("{}", { status: 401 }));
    expect(await serpApiAccount("bad-key")).toBeUndefined();
    fetch.mockRejectedValueOnce(new Error("offline"));
    expect(await serpApiAccount("serp-key")).toBeUndefined();
  });
});
