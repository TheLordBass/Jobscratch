import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", async (original) => ({ ...(await original<typeof import("next/server")>()), connection: async () => {} }));
import { GET as getSearches } from "@/app/api/helper/searches/route";
import { POST as searchSource } from "@/app/api/helper/sources/route";
import { dismissKeys } from "@/lib/import";
import { jobToRecord, parseJobspyRows } from "@/lib/jobspy";
import { applyOps, fileBackend } from "@/lib/server-data";
import type { Job } from "@/lib/types";

/*
 * Reed and Google Jobs in the morning run: the helper asks the app to search them (official APIs, with
 * the keys set on the server) and sends their jobs with JobSpy's.
 */

const TOKEN = "b".repeat(40);
const KEYS = ["JOBSCRATCH_DATA_FILE", "JOBSCRATCH_HELPER_TOKEN", "APP_PASSWORD", "REED_API_KEY", "SERPAPI_API_KEY"];
const saved: Record<string, string | undefined> = {};
let folder: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "jobscratch-apis-"));
  for (const key of KEYS) saved[key] = process.env[key];
  for (const key of KEYS) delete process.env[key];
  process.env.JOBSCRATCH_DATA_FILE = join(folder, "data.json");
  process.env.JOBSCRATCH_HELPER_TOKEN = TOKEN;
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(folder, { recursive: true, force: true });
});

const helperRequest = (path: string, body?: unknown) =>
  new Request(`http://localhost${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

describe("the morning run's official APIs", () => {
  it("are offered to the helper only when chosen and their key is set", async () => {
    const backend = fileBackend(process.env.JOBSCRATCH_DATA_FILE!);
    await applyOps(backend, [
      { key: "settings", value: { jobspy: { search: ["analyst"], sites: ["indeed"] }, morningApis: ["reed", "google_jobs"] } },
    ]);
    process.env.REED_API_KEY = "reed-key";
    expect((await (await getSearches(helperRequest("/api/helper/searches"))).json()).apiSites).toEqual(["reed"]);

    // With every JobSpy site left out, the APIs alone are still a run.
    await applyOps(backend, [
      { key: "settings", value: { jobspy: { search: ["analyst"], sites: ["indeed"] }, jobspySkip: ["indeed"], morningApis: ["reed"] } },
    ]);
    const search = await (await getSearches(helperRequest("/api/helper/searches"))).json();
    expect(search.sites).toEqual([]);
    expect(search.apiSites).toEqual(["reed"]);
  });

  it("plan today's SerpApi searches within an even share of what's left of the plan", async () => {
    const backend = fileBackend(process.env.JOBSCRATCH_DATA_FILE!);
    await applyOps(backend, [
      {
        key: "settings",
        value: {
          jobspy: { search: ["Data Analyst", "BI Analyst", "Data Steward"], location: ["Leeds"], sites: ["indeed"] },
          morningApis: ["reed", "google_jobs", "linkedin_google"],
        },
      },
    ]);
    process.env.REED_API_KEY = "reed-key";
    process.env.SERPAPI_API_KEY = "serp-key";
    vi.useFakeTimers({ now: new Date("2026-12-08T07:00:00Z"), toFake: ["Date"] });
    // 6 left over 2 days: 3 today, carrying on from the 5th search (used: 4).
    vi.spyOn(globalThis, "fetch").mockResolvedValue(answer({ total_searches_left: 6, this_month_usage: 4, plan_renewal_date: "2026-12-10" }));
    const search = await (await getSearches(helperRequest("/api/helper/searches"))).json();
    vi.useRealTimers();
    expect(search.apiSites).toEqual(["reed", "google_jobs", "linkedin_google"]);
    expect(search.serpApi).toEqual({ left: 6, today: 3 });
    expect(search.apiPlan).toEqual({
      google_jobs: [["Data Steward", "Leeds"], ["Data Analyst", "Leeds"]],
      linkedin_google: [["Data Steward", "Leeds"]],
    });
  });

  it("search Reed for one title, and give a Reed job's full description", async () => {
    process.env.REED_API_KEY = "reed-key";
    const fetched: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      fetched.push(url);
      if (url.includes("/api/1.0/jobs/123")) return answer({ jobDescription: "<p>The whole description</p>" });
      return answer({
        results: [
          { jobId: 123, jobTitle: "Data Analyst", employerName: "Acme", locationName: "Manchester", jobDescription: "The start…", jobUrl: "https://www.reed.co.uk/jobs/data-analyst/123", minimumSalary: 30000, maximumSalary: 35000 },
        ],
      });
    });
    const found = await searchSource(helperRequest("/api/helper/sources", { site: "reed", term: "Data Analyst", location: "Manchester" }));
    expect(found.status).toBe(200);
    const { jobs } = await found.json();
    expect(jobs).toEqual([
      expect.objectContaining({ site: "reed", job_url: "https://www.reed.co.uk/jobs/data-analyst/123", title: "Data Analyst", min_amount: 30000, interval: "yearly" }),
    ]);
    expect(fetched[0]).toContain("keywords=Data+Analyst");

    const described = await searchSource(helperRequest("/api/helper/sources", { site: "reed", describe: "123" }));
    expect((await described.json()).description).toBe("<p>The whole description</p>");
  });

  it("read as many Google Jobs pages as chosen, each from the one before's token", async () => {
    process.env.SERPAPI_API_KEY = "serp-key";
    await applyOps(fileBackend(process.env.JOBSCRATCH_DATA_FILE!), [{ key: "settings", value: { googleJobsPages: 3 } }]);
    const fetched: URL[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      fetched.push(url);
      const page = Number(url.searchParams.get("next_page_token")?.slice(4) ?? 0);
      return answer({
        jobs_results: Array.from({ length: 10 }, (_, i) => ({
          job_id: `p${page}-${i}`,
          title: "Pages Analyst",
          company_name: "Acme",
          via: "LinkedIn",
          share_link: `https://www.google.com/search?jobs=p${page}-${i}`,
        })),
        // A fourth page is there, but three were chosen.
        serpapi_pagination: { next_page_token: `page${page + 1}` },
      });
    });
    const found = await searchSource(helperRequest("/api/helper/sources", { site: "google_jobs", term: "Pages Analyst", location: "Leeds" }));
    const { jobs } = await found.json();
    expect(fetched.map((url) => url.searchParams.get("next_page_token"))).toEqual([null, "page1", "page2"]);
    expect(jobs).toHaveLength(30);
    expect(jobs[25]).toEqual(expect.objectContaining({ site: "google_jobs", source_name: "Google Jobs · LinkedIn" }));
  });

  it("search LinkedIn via Google with Google's web search, one page a title", async () => {
    process.env.SERPAPI_API_KEY = "serp-key";
    await applyOps(fileBackend(process.env.JOBSCRATCH_DATA_FILE!), [{ key: "settings", value: { jobspy: { search: ["analyst"], sites: ["indeed"] }, googleJobsPages: 3, morningApis: ["linkedin_google"] } }]);
    expect((await (await getSearches(helperRequest("/api/helper/searches"))).json()).apiSites).toEqual(["linkedin_google"]);
    const fetched: URL[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      fetched.push(new URL(String(input)));
      return answer({
        organic_results: Array.from({ length: 10 }, (_, i) => ({
          title: `Route Analyst ${i} at Acme · Manchester Area | LinkedIn`,
          link: `https://uk.linkedin.com/jobs/view/route-analyst-at-acme-41234567${i}0`,
        })),
      });
    });
    const found = await searchSource(helperRequest("/api/helper/sources", { site: "linkedin_google", term: "Route Analyst", location: "Manchester" }));
    const { jobs } = await found.json();
    expect(fetched).toHaveLength(1);
    expect(fetched[0].searchParams.get("engine")).toBe("google");
    expect(jobs).toHaveLength(10);
    expect(jobs[0]).toEqual(expect.objectContaining({ site: "linkedin_google", job_url: "https://www.linkedin.com/jobs/view/4123456700", company: "Acme" }));
  });

  it("keep the Google Jobs pages already read when a later one fails", async () => {
    process.env.SERPAPI_API_KEY = "serp-key";
    await applyOps(fileBackend(process.env.JOBSCRATCH_DATA_FILE!), [{ key: "settings", value: { googleJobsPages: 2 } }]);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      new URL(String(input)).searchParams.has("next_page_token")
        ? new Response("busy", { status: 503 })
        : answer({ jobs_results: [{ job_id: "only", title: "Fail Analyst", share_link: "https://www.google.com/search?jobs=only" }], serpapi_pagination: { next_page_token: "next" } }),
    );
    const found = await searchSource(helperRequest("/api/helper/sources", { site: "google_jobs", term: "Fail Analyst" }));
    expect(found.status).toBe(200);
    expect((await found.json()).jobs).toHaveLength(1);
  });

  it("say which key is missing, and refuse anything else", async () => {
    const missing = await searchSource(helperRequest("/api/helper/sources", { site: "google_jobs", term: "Analyst" }));
    expect(missing.status).toBe(409);
    expect((await missing.json()).error).toMatch(/SERPAPI_API_KEY/);
    expect((await searchSource(helperRequest("/api/helper/sources", { site: "monster", term: "Analyst" }))).status).toBe(400);
    expect((await searchSource(helperRequest("/api/helper/sources", { site: "reed", describe: "../x" }))).status).toBe(400);
  });

  it("come back from the helper as jobs named for where they're from, not JobSpy", () => {
    const viaLinkedIn: Job = {
      id: "google-jobs:abc",
      source: "google-jobs",
      sourceName: "Google Jobs · LinkedIn",
      title: "Data Analyst",
      company: "Acme",
      location: "Manchester",
      remote: false,
      url: "https://www.linkedin.com/jobs/view/4496360195",
      applyOptions: [
        { label: "LinkedIn", url: "https://www.linkedin.com/jobs/view/4496360195" },
        { label: "Acme careers", url: "https://acme.example/jobs/1" },
      ],
      description: "All about it",
      salary: { text: "£30k–£35k a year" },
      tags: [],
    };
    const { jobs } = parseJobspyRows([jobToRecord(viaLinkedIn, "google_jobs")]);
    expect(jobs[0]).toMatchObject({
      sourceName: "Google Jobs · LinkedIn",
      applyOptions: viaLinkedIn.applyOptions,
      salary: { text: "£30k–£35k a year" },
    });
    // The same job as LinkedIn's own listing, so a run that finds both keeps one, and earlier runs count.
    const { jobs: fromJobspy } = parseJobspyRows([{ site: "linkedin", job_url: "https://www.linkedin.com/jobs/view/4496360195", title: "Data Analyst", company: "Acme" }]);
    expect(jobs[0].id).toBe(fromJobspy[0].id);
    expect(dismissKeys(jobs[0])).toEqual(dismissKeys(fromJobspy[0]));
  });
});
