import { afterEach, describe, expect, it, vi } from "vitest";
import { jobToRecord, parseJobspyRows } from "@/lib/jobspy";
import { clearSourceCache } from "@/lib/sources/http";
import { linkedInJobId, readLinkedInTitle, searchLinkedInViaGoogle, snippetLocation, titleFits } from "@/lib/sources/linkedin-google";

/* LinkedIn jobs found through Google's web search (SerpApi), for the morning run. */

afterEach(() => {
  vi.restoreAllMocks();
  clearSourceCache();
});

const ctx = {
  keywords: ["Reporting Analyst"],
  location: "Manchester",
  country: "gb",
  remoteOnly: false,
  companyBoards: { greenhouse: [], lever: [], ashby: [], feeds: [] },
  env: { SERPAPI_API_KEY: "serp-key" },
  signal: new AbortController().signal,
};

describe("LinkedIn via Google", () => {
  it("reads the title, company and place Google gives a LinkedIn job page", () => {
    expect(readLinkedInTitle("Reporting Analyst at Michael Page · Manchester Area | LinkedIn")).toEqual({
      title: "Reporting Analyst",
      company: "Michael Page",
      location: "Manchester Area",
    });
    expect(readLinkedInTitle("Acme hiring Data Analyst in Manchester, England, United Kingdom | LinkedIn")).toEqual({
      title: "Data Analyst",
      company: "Acme",
      location: "Manchester, England, United Kingdom",
    });
    expect(readLinkedInTitle("Credit Controller at Capita - Jobs — Stevenage, England, United Kingdom | LinkedIn")).toEqual({
      title: "Credit Controller",
      company: "Capita",
      location: "Stevenage, England, United Kingdom",
    });
    // A title with " at " and "|" in it, cut short by Google.
    expect(readLinkedInTitle("Operations Analyst | French Speaking at Ryft ...")).toEqual({
      title: "Operations Analyst | French Speaking",
      company: "Ryft",
      location: "",
    });
    expect(readLinkedInTitle("Data Analyst (London / Bristol / Manches...")).toEqual({
      title: "Data Analyst (London / Bristol / Manches",
      company: "",
      location: "",
    });
  });

  it("finds the place in a snippet, and the job's id in any LinkedIn address", () => {
    expect(snippetLocation("Apply for Reporting Analyst at KBR, Inc. in Cumbria, England, United Kingdom. Posted…")).toBe(
      "Cumbria, England, United Kingdom",
    );
    expect(snippetLocation("Manchester, England, United Kingdom 9 hours ago. Data Analyst…")).toBe("Manchester, England, United Kingdom");
    expect(snippetLocation("A great team.")).toBe("");
    expect(linkedInJobId("https://uk.linkedin.com/jobs/view/reporting-analyst-at-acme-4123456789")).toBe("4123456789");
    expect(linkedInJobId("https://www.linkedin.com/jobs/view/4123456789/")).toBe("4123456789");
    expect(linkedInJobId("https://uk.linkedin.com/jobs/data-analyst-jobs-manchester")).toBeUndefined();
    expect(linkedInJobId("https://example.com/jobs/view/4123456789")).toBeUndefined();
  });

  it("keeps only jobs whose title fits the one searched for", () => {
    expect(titleFits("Reporting Analyst", "Senior Financial Reporting Analyst")).toBe(true);
    expect(titleFits("Junior Data Analyst", "Data Analyst (London / Bristol / Manchester)")).toBe(true);
    expect(titleFits("Pricing Assistant", "Pricing Analyst")).toBe(false);
    expect(titleFits("Business Support Administrator", "Office Administrator")).toBe(false);
    expect(titleFits("Inventory Controller", "Credit Controller")).toBe(false);
    expect(titleFits("Data Steward", "Data Steward")).toBe(true);
  });

  it("searches Google for LinkedIn job pages of the last week, and keeps only job pages", async () => {
    let asked: URL | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      asked = new URL(String(input));
      return new Response(
        JSON.stringify({
          organic_results: [
            {
              title: "Reporting Analyst at Acme · Manchester Area | LinkedIn",
              link: "https://uk.linkedin.com/jobs/view/reporting-analyst-at-acme-4123456789",
              snippet: "2 days ago · Acme is looking for a Reporting Analyst to build dashboards.",
            },
            // The same job again, at another address.
            { title: "Reporting Analyst at Acme | LinkedIn", link: "https://www.linkedin.com/jobs/view/4123456789" },
            // Somewhere else: "Manchester" matched a link elsewhere on its page.
            { title: "Reporting Analyst at Hays — Stowmarket, England, United Kingdom | LinkedIn", link: "https://uk.linkedin.com/jobs/view/4999999999" },
            // Another job, found through its page's "People also viewed".
            { title: "Credit Controller at Restore plc · Manchester Area | LinkedIn", link: "https://uk.linkedin.com/jobs/view/4888888888" },
            // A list of jobs, not a job.
            { title: "300 Reporting Analyst jobs in Manchester", link: "https://uk.linkedin.com/jobs/reporting-analyst-jobs-manchester" },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    const jobs = await searchLinkedInViaGoogle(ctx);
    expect(asked?.searchParams.get("engine")).toBe("google");
    expect(asked?.searchParams.get("q")).toBe('site:linkedin.com/jobs/view "Reporting Analyst" Manchester');
    expect(asked?.searchParams.get("tbs")).toBe("qdr:w");
    expect(jobs).toEqual([
      expect.objectContaining({
        title: "Reporting Analyst",
        company: "Acme",
        location: "Manchester Area",
        url: "https://www.linkedin.com/jobs/view/4123456789",
        sourceName: "LinkedIn (via Google)",
        description: "Acme is looking for a Reporting Analyst to build dashboards.",
      }),
    ]);
    expect(jobs[0].postedAt).toBeDefined();
  });

  it("is the same job in the app as the one JobSpy or the bookmark button found", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          organic_results: [{ title: "Reporting Analyst at Acme | LinkedIn", link: "https://uk.linkedin.com/jobs/view/reporting-analyst-at-acme-4123456789" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const [job] = await searchLinkedInViaGoogle(ctx);
    const fromGoogle = parseJobspyRows([jobToRecord(job, "linkedin_google")]).jobs[0];
    const fromJobspy = parseJobspyRows([
      { site: "linkedin", title: "Reporting Analyst", company: "Acme", job_url: "https://www.linkedin.com/jobs/view/4123456789" },
    ]).jobs[0];
    expect(fromGoogle.id).toBe(fromJobspy.id);
    expect(fromGoogle.sourceName).toBe("LinkedIn (via Google)");
    expect(fromGoogle.applyOptions).toEqual([{ label: "LinkedIn", url: "https://www.linkedin.com/jobs/view/4123456789" }]);
  });
});
