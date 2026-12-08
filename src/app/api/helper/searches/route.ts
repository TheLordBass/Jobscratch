import { COUNTRIES } from "@/lib/format";
import { openForHelper } from "@/lib/helper-request";
import { DEFAULT_JOBSPY_SEARCH, MAX_GOOGLE_JOBS_PAGES, MORNING_APIS, type HelperSearch, type JobspySite, type MorningApi } from "@/lib/jobspy-helper";
import { morningHours, morningIndex, planMornings, type JobspyList, type ListSearch } from "@/lib/jobspy-lists";
import { SERPAPI_SITES, dailyAllowance, planSerpApiSearches, serpApiAccount, type PlannedSearch } from "@/lib/serpapi-budget";
import { readValue } from "@/lib/server-data";
import { SOURCE_BY_ID, missingEnvKeys } from "@/lib/sources";

/** The parts of the app's settings (lib/store.ts) a run needs. */
interface SavedSettings {
  country?: string;
  jobspy?: Partial<Omit<HelperSearch, "country">>;
  jobspyLists?: JobspyList[];
  /** Sites the morning run leaves out. */
  jobspySkip?: JobspySite[];
  /** Official APIs the morning run searches too. */
  morningApis?: MorningApi[];
  googleJobsPages?: number;
}

/** What a morning run searches: the helper's options, plus the title lists' searches when there are any. */
type MorningSearch = HelperSearch & {
  searches?: ListSearch[];
  batch?: { index: number; count: number };
  /** Official APIs to search too, through /api/helper/sources: those chosen whose keys are set. */
  apiSites: MorningApi[];
  /**
   * The (title, place) searches to run today on each SerpApi site; the other APIs run every search.
   * As many as today's share of the plan allows, taken in turn (lib/serpapi-budget.ts).
   */
  apiPlan?: Partial<Record<MorningApi, [string, string][]>>;
  /** For the log: SerpApi searches left this month (null if it didn't say), and today's share of them. */
  serpApi?: { left: number | null; today: number };
};

/** Today's SerpApi searches, when the run searches a SerpApi site. */
async function serpApiPlan(
  settings: SavedSettings | null,
  apiSites: MorningApi[],
  searches: PlannedSearch[],
): Promise<Pick<MorningSearch, "apiPlan" | "serpApi">> {
  const key = process.env.SERPAPI_API_KEY;
  if (!key || !apiSites.some((site) => SERPAPI_SITES.includes(site))) return {};
  const account = await serpApiAccount(key, AbortSignal.timeout(10_000));
  const today = dailyAllowance(account);
  const pages = Math.min(Math.max(Math.floor(Number(settings?.googleJobsPages)) || 1, 1), MAX_GOOGLE_JOBS_PAGES);
  // The searches used so far this month mark where the last run stopped, so today's carries on from there.
  const plan = planSerpApiSearches(searches, apiSites, today, account?.used ?? 0, { google_jobs: pages });
  const apiPlan = Object.fromEntries(
    Object.entries(plan).map(([site, planned]) => [site, (planned ?? []).map((s): [string, string] => [s.term, s.location])]),
  );
  return { apiPlan, serpApi: { left: account?.left ?? null, today } };
}

/**
 * GET /api/helper/searches, for the scheduled JobSpy run on the user's computer: today's searches,
 * ready to run. With title lists (lib/jobspy-lists.ts) switched on, those, a morning's worth at a
 * time; otherwise the last search made in the app. The sites and other options are the app's, less
 * any sites left out of the morning run (Settings.jobspySkip).
 */
export async function GET(request: Request) {
  const backend = openForHelper(request);
  if (backend instanceof Response) return backend;
  const settings = (await readValue(backend, "settings")) as SavedSettings | null;
  const fromForm = { ...DEFAULT_JOBSPY_SEARCH, ...settings?.jobspy };
  const skip = settings?.jobspySkip ?? [];
  const saved = { ...fromForm, sites: fromForm.sites.filter((site) => !skip.includes(site)) };
  const apiSites = MORNING_APIS.filter(
    (api) => settings?.morningApis?.includes(api.id) && !missingEnvKeys(SOURCE_BY_ID.get(api.source)!, process.env).length,
  ).map((api) => api.id);
  if (!saved.sites.length && !apiSites.length) {
    return Response.json(
      { error: "Every site is left out of the morning run. Put one back in Find jobs > Add a job > Title lists." },
      { status: 404 },
    );
  }
  const country = (COUNTRIES.find((c) => c.code === (settings?.country ?? "gb"))?.name ?? "United Kingdom").toLowerCase();

  const mornings = planMornings(settings?.jobspyLists ?? []);
  if (mornings.length) {
    const index = morningIndex(mornings.length);
    const search: MorningSearch = {
      ...saved,
      country,
      hours: morningHours(mornings.length, saved.hours),
      searches: mornings[index],
      batch: { index, count: mornings.length },
      apiSites,
      ...(await serpApiPlan(settings, apiSites, mornings[index])),
    };
    return Response.json(search);
  }

  if (!saved.search.length) {
    return Response.json(
      { error: "Nothing to search yet. Add a title list, or search once from the app (Find jobs > Add a job > From JobSpy)." },
      { status: 404 },
    );
  }
  const places = saved.location.filter((place) => place.trim());
  const searches = saved.search.flatMap((term) => (places.length ? places : [""]).map((location) => ({ term, location })));
  const search: MorningSearch = {
    ...saved,
    country,
    hours: morningHours(1, saved.hours),
    apiSites,
    ...(await serpApiPlan(settings, apiSites, searches)),
  };
  return Response.json(search);
}
