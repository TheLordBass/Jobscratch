/*
 * Talks to the JobSpy helper (scripts/jobspy/helper.py), which runs on your own
 * computer. The browser calls it directly; nothing goes through the server.
 */

export const HELPER_URL = "http://127.0.0.1:8765";

export const JOBSPY_SITES = [
  { id: "indeed", label: "Indeed" },
  { id: "linkedin", label: "LinkedIn" },
  { id: "glassdoor", label: "Glassdoor" },
  { id: "google", label: "Google" },
  { id: "zip_recruiter", label: "ZipRecruiter" },
] as const;

export type JobspySite = (typeof JOBSPY_SITES)[number]["id"];

/**
 * Official job APIs the morning run can search as well, through the app (with the keys set on the
 * server), so it isn't left with nothing when a site blocks JobSpy. `source` is the app's own source.
 */
export const MORNING_APIS = [
  { id: "reed", label: "Reed", source: "reed" },
  { id: "google_jobs", label: "Google Jobs", source: "google-jobs" },
  // LinkedIn's job pages that Google has indexed, found with Google's web search (the same SerpApi key).
  { id: "linkedin_google", label: "LinkedIn via Google", source: "google-jobs" },
] as const;

/** Google Jobs gives 10 jobs a page, and each page is a SerpApi search: the most the morning run reads for one title. */
export const MAX_GOOGLE_JOBS_PAGES = 5;

export type MorningApi = (typeof MORNING_APIS)[number]["id"];

export interface HelperStatus {
  app: "jobscratch-jobspy-helper";
  version: number;
  busy: boolean;
  /** When it stops by itself if there's no search before then. */
  stopsAt: string | null;
}

export interface HelperSearch {
  search: string[];
  location: string[];
  sites: JobspySite[];
  results: number;
  hours: number | null;
  remote: boolean;
  linkedinDescriptions: boolean;
  /** Minutes between LinkedIn searches, run after the other sites so LinkedIn is less likely to block (MIN_LINKEDIN_PACE or more). */
  linkedinPace: number;
  distance: number;
  /** For Indeed and Glassdoor, e.g. "united kingdom". */
  country: string;
}

/** A JobSpy search until one is saved (Settings.jobspy). */
export const DEFAULT_JOBSPY_SEARCH: Omit<HelperSearch, "country"> = {
  search: [],
  location: [],
  sites: ["indeed", "linkedin"],
  results: 25,
  hours: null,
  remote: false,
  linkedinDescriptions: false,
  distance: 50,
  linkedinPace: 10,
};

/** The shortest gap between LinkedIn searches, in minutes: closer together, LinkedIn turns many more away. The helper keeps to it too. */
export const MIN_LINKEDIN_PACE = 10;

/** The most job titles, and searches (titles × places), the helper takes at once. */
export const MAX_TITLES = 50;
export const MAX_SEARCHES = 100;

export interface HelperSearchState {
  id: string;
  status: "running" | "done" | "failed" | "cancelled";
  startedAt: string;
  finishedAt: string | null;
  done: number;
  total: number;
  /** The search running now, e.g. “data analyst” in Manchester. */
  current: string | null;
  found: number;
  failed: string[];
  error: string | null;
  /** Roughly when the whole run will finish. */
  endsAround: string | null;
  /** During a long wait: until when, and for what (e.g. "the next LinkedIn search"). */
  waitingUntil: string | null;
  waitingFor: string | null;
  /** A JobSpy results file (see lib/jobspy.ts), once finished. */
  result: unknown;
}

async function call<T>(path: string, body?: unknown, timeoutMs = 5000): Promise<T> {
  const response = await fetch(HELPER_URL + path, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? `The helper answered ${response.status}`);
  return data;
}

/** The helper's status, or null when it isn't running (or the browser won't let the page reach it). */
export async function getHelperStatus(): Promise<HelperStatus | null> {
  try {
    const status = await call<HelperStatus>("/status", undefined, 2500);
    return status.app === "jobscratch-jobspy-helper" ? status : null;
  } catch {
    return null;
  }
}

export const startHelperSearch = (search: HelperSearch) => call<HelperSearchState>("/search", search);
// Finished, the reply carries every job found, so it can take a moment.
export const getHelperSearch = (id: string) => call<HelperSearchState>(`/search?id=${encodeURIComponent(id)}`, undefined, 30000);
/** The jobs a running search has found so far, as a results file. */
export const getHelperPartial = (id: string) => call<unknown>(`/search/partial?id=${encodeURIComponent(id)}`, undefined, 15000);
export const cancelHelperSearch = () => call<{ ok: true }>("/search/cancel", {});
export const stopHelper = () => call<{ ok: true }>("/stop", {});
