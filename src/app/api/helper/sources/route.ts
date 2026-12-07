import { z } from "zod";
import { COUNTRIES } from "@/lib/format";
import { openForHelper } from "@/lib/helper-request";
import { MAX_GOOGLE_JOBS_PAGES, MORNING_APIS, type MorningApi } from "@/lib/jobspy-helper";
import { jobToRecord } from "@/lib/jobspy";
import { SOURCE_BY_ID, missingEnvKeys } from "@/lib/sources";
import { searchLinkedInViaGoogle } from "@/lib/sources/linkedin-google";
import { reedDescription } from "@/lib/sources/reed";
import { readValue } from "@/lib/server-data";

// Google Jobs reads its pages one after another.
export const maxDuration = 60;

const Body = z.union([
  /** One search: a job title, near a place. */
  z.object({
    site: z.enum(MORNING_APIS.map((api) => api.id) as [MorningApi, ...MorningApi[]]),
    term: z.string().trim().min(1).max(100),
    location: z.string().trim().max(100).default(""),
  }),
  /** A Reed job's full description, which the search leaves out. */
  z.object({ site: z.literal("reed"), describe: z.string().regex(/^\d{1,12}$/) }),
]);

/**
 * POST /api/helper/sources, for the scheduled JobSpy run: searches one of the app's own job sources
 * (official APIs, with the keys set on the server) for one title, and answers with results-file
 * records, so the run sends them with JobSpy's. Or, with `describe`, a Reed job's full description.
 */
export async function POST(request: Request) {
  const backend = openForHelper(request);
  if (backend instanceof Response) return backend;
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Invalid search" }, { status: 400 });
  const body = parsed.data;
  const api = MORNING_APIS.find((a) => a.id === body.site)!;
  const source = SOURCE_BY_ID.get(api.source)!;
  const missing = missingEnvKeys(source, process.env);
  if (missing.length) {
    return Response.json({ error: `${api.label} isn't set up on the server: add ${missing.join(" and ")} (see the README).` }, { status: 409 });
  }
  const signal = AbortSignal.timeout(50_000);

  try {
    if ("describe" in body) {
      return Response.json({ description: await reedDescription(process.env, body.describe, signal) });
    }
    const settings = (await readValue(backend, "settings")) as { country?: string; googleJobsPages?: unknown } | null;
    const pages = typeof settings?.googleJobsPages === "number" ? settings.googleJobsPages : 1;
    const country = COUNTRIES.some((c) => c.code === settings?.country) ? settings!.country! : "gb";
    const ctx = {
      keywords: [body.term],
      location: body.location || undefined,
      country,
      remoteOnly: false,
      companyBoards: { greenhouse: [], lever: [], ashby: [], feeds: [] },
      env: process.env,
      signal,
      pages: Math.min(Math.max(Math.floor(pages) || 1, 1), MAX_GOOGLE_JOBS_PAGES),
    };
    const available = source.available?.(ctx);
    if (available && !available.ok) return Response.json({ error: `${api.label}: ${available.reason}` }, { status: 409 });
    const jobs = api.id === "linkedin_google" ? await searchLinkedInViaGoogle({ ...ctx, pages: 1 }) : await source.search(ctx);
    return Response.json({ jobs: jobs.filter((job) => job.url).map((job) => jobToRecord(job, api.id)) });
  } catch (error) {
    return Response.json({ error: `${api.label} didn't answer: ${(error as Error).message}` }, { status: 502 });
  }
}
