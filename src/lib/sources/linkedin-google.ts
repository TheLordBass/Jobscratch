import { decodeEntities, parseRelativeDate, tidyText } from "@/lib/text";
import type { Job } from "@/lib/types";
import { fetchJson, withQuery } from "./http";
import type { SearchContext } from "./types";

/*
 * LinkedIn jobs found through Google's ordinary web search (SerpApi's google engine): the LinkedIn job
 * pages Google has indexed. It never contacts LinkedIn, so LinkedIn turning JobSpy away doesn't matter,
 * but all there is of each job is what Google shows: its title, company, place and a snippet.
 */

interface SerpApiWebResponse {
  error?: string;
  organic_results?: Array<{ title?: string; link?: string; snippet?: string; date?: string }>;
}

/** Google's results are 10 a page. */
const PAGE_SIZE = 10;

/** A LinkedIn job page's id, from any of its addresses (uk.linkedin.com/jobs/view/analyst-at-acme-4123456789). */
export function linkedInJobId(link: string): string | undefined {
  try {
    const url = new URL(link);
    if (!/(^|\.)linkedin\.com$/i.test(url.hostname)) return undefined;
    return /\/jobs\/view\/(?:[^/]*?-)?(\d{6,})\/?$/.exec(url.pathname)?.[1];
  } catch {
    return undefined;
  }
}

/**
 * The job title, company and place from the title Google gives a LinkedIn job page, usually
 * "Reporting Analyst at Acme · Manchester Area | LinkedIn", sometimes "Acme hiring Reporting Analyst in
 * Manchester, England, United Kingdom | LinkedIn". Google cuts long ones short with "...", so the company
 * or place can be missing or cut.
 */
export function readLinkedInTitle(raw: string): { title: string; company: string; location: string } | undefined {
  const text = decodeEntities(raw)
    .replace(/\s*(?:\.\.\.|…)\s*$/, "")
    .replace(/\s*(?:\||-|–)\s*LinkedIn\s*$/i, "")
    .trim();
  if (!text) return undefined;
  const hiring = /^(.+?) hiring (.+?)(?: in (.+))?$/i.exec(text);
  if (hiring) return { company: hiring[1].trim(), title: hiring[2].trim(), location: (hiring[3] ?? "").trim() };
  // "at Acme · Manchester Area", or "at Acme — Stevenage, England".
  const [main, ...place] = text.split(/\s+[·•—]\s+/);
  const at = main.lastIndexOf(" at ");
  const company = (at > 0 ? main.slice(at + 4) : "").replace(/\s+-\s+Jobs$/i, "").trim();
  if (at > 0) return { title: main.slice(0, at).trim(), company, location: place.join(", ").trim() };
  return { title: main.trim(), company: "", location: place.join(", ").trim() };
}

/** The place from a snippet: "Apply for Analyst at Acme in Manchester, England, United Kingdom." or one starting "Manchester, England, United Kingdom 2 days ago." */
export function snippetLocation(snippet: string): string {
  const apply = /\bApply for .+? at .+? in ([^.]+?)\.(?:\s|$)/i.exec(snippet);
  if (apply) return apply[1].trim();
  return /^\s*([A-Z][^.]*?,\s*(?:England|Scotland|Wales|Northern Ireland|United Kingdom)[^.]*?)\s+\d+\s+\w+\s+ago/.exec(snippet)?.[1].trim() ?? "";
}

const NOT_THE_ROLE = new Set(["and", "of", "the", "a", "an", "junior", "senior", "lead", "trainee", "graduate"]);
const roleWords = (text: string) => (text.toLowerCase().match(/[a-z]+/g) ?? []).filter((word) => !NOT_THE_ROLE.has(word));

/**
 * Whether a job's title fits the title searched for: it has the role ("Analyst", "Administrator") and,
 * when the search says more, another of its words ("Reporting Analyst" fits "Senior Financial Reporting
 * Analyst", not "Office Administrator" or "Credit Controller").
 */
export function titleFits(searched: string, title: string): boolean {
  const want = roleWords(searched);
  const have = new Set(roleWords(title));
  if (!want.length) return true;
  const role = want[want.length - 1];
  return have.has(role) && (want.length === 1 || want.slice(0, -1).some((word) => have.has(word)));
}

/** Whether a job's place is the one searched for, or the whole country, or remote. */
function inPlace(location: string, wanted: string): boolean {
  const place = wanted.split(",")[0].trim().toLowerCase();
  const where = location.toLowerCase();
  return !place || where.includes(place) || /\bremote\b/.test(where) || /^(united kingdom|uk|england)$/.test(where.trim());
}

/** The snippet without the "3 days ago ·" Google sometimes starts it with. */
function snippetText(snippet: string): string {
  return tidyText(decodeEntities(snippet).replace(/^\s*\d+\s+\w+\s+ago\s*[·—-]\s*/i, ""));
}

/**
 * Searches Google for LinkedIn job pages matching each keyword (and place), posted in the last week,
 * `ctx.pages` pages of 10 (one SerpApi search each).
 */
export async function searchLinkedInViaGoogle(ctx: SearchContext): Promise<Job[]> {
  const pages = Math.max(1, Math.floor(ctx.pages ?? 1));
  const jobs = new Map<string, Job>();
  for (const keyword of ctx.keywords) {
    for (let page = 0; page < pages; page++) {
      let data: SerpApiWebResponse;
      try {
        data = await fetchJson<SerpApiWebResponse>(
          withQuery("https://serpapi.com/search.json", {
            engine: "google",
            q: `site:linkedin.com/jobs/view "${keyword.replace(/"/g, "")}"${ctx.location ? ` ${ctx.location}` : ""}`,
            gl: ctx.country,
            hl: "en",
            tbs: "qdr:w",
            start: page ? page * PAGE_SIZE : undefined,
            api_key: ctx.env.SERPAPI_API_KEY,
          }),
          { signal: ctx.signal, ttlMs: 6 * 60 * 60_000 },
        );
      } catch (error) {
        if (page === 0) throw error;
        break;
      }
      if (data.error) {
        if (/hasn't returned any results/i.test(data.error)) break;
        if (page === 0) throw new Error(data.error);
        break;
      }
      const results = data.organic_results ?? [];
      for (const result of results) {
        const id = result.link ? linkedInJobId(result.link) : undefined;
        const read = id && result.title ? readLinkedInTitle(result.title) : undefined;
        // Google also matches the other jobs a page lists under "People also viewed", so keep only jobs
        // whose own title fits.
        if (!id || !read || jobs.has(id) || !titleFits(keyword, read.title)) continue;
        const url = `https://www.linkedin.com/jobs/view/${id}`;
        const snippet = decodeEntities(result.snippet ?? "");
        const location = read.location || snippetLocation(snippet);
        // The place can match a link elsewhere on the page ("Greater Manchester Police jobs"): leave out
        // jobs that say they're somewhere else.
        if (ctx.location && location && !inPlace(location, ctx.location)) continue;
        jobs.set(id, {
          id: `linkedin-google:${id}`,
          source: "google-jobs",
          sourceName: "LinkedIn (via Google)",
          title: read.title,
          company: read.company || "Unknown company",
          location,
          remote: /\bremote\b/i.test(`${location} ${snippet}`),
          url,
          applyOptions: [{ label: "LinkedIn", url }],
          description: snippetText(snippet),
          postedAt: parseRelativeDate(snippet) ?? parseRelativeDate(result.date),
          tags: [],
        });
      }
      if (results.length < PAGE_SIZE) break;
    }
  }
  return [...jobs.values()];
}
