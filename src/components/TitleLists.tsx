"use client";

import { ListPlus, Trash2 } from "lucide-react";
import { useState } from "react";
import {
  MAX_LISTS,
  MAX_LIST_LOCATIONS,
  MAX_LIST_TITLES,
  SEARCHES_PER_MORNING,
  morningHours,
  planMornings,
  splitItems,
  uniqueListName,
  type JobspyList,
} from "@/lib/jobspy-lists";
import { useSources } from "@/components/useSources";
import { JOBSPY_SITES, MAX_GOOGLE_JOBS_PAGES, MIN_LINKEDIN_PACE, MORNING_APIS, type JobspySite, type MorningApi } from "@/lib/jobspy-helper";
import { newId, useHydrated, useSettings } from "@/lib/store";

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/**
 * Title lists for the morning JobSpy run, in Add a job > From JobSpy: named groups of job titles,
 * each with its own places, switched on or off. Saved with the settings, so they can be edited on
 * any device.
 */
export function TitleLists() {
  const [settings, setSettings] = useSettings();
  const hydrated = useHydrated();
  const lists = settings.jobspyLists;
  const setLists = (update: (previous: JobspyList[]) => JobspyList[]) =>
    setSettings((previous) => ({ ...previous, jobspyLists: update(previous.jobspyLists ?? []) }));

  const mornings = planMornings(lists);
  const sizes = mornings.map((morning) => new Set(morning.map((s) => `${s.term}\n${s.location}`.toLowerCase())).size);
  const searches = sizes.reduce((sum, size) => sum + size, 0);
  const on = lists.filter((list) => list.enabled && list.titles.length).length;
  const fromForm = settings.jobspy.search;
  const skip = settings.jobspySkip ?? [];
  const morningSites = settings.jobspy.sites.filter((site) => !skip.includes(site));
  const apis = settings.morningApis ?? [];
  const sources = useSources();
  // Whether each API's key is set on the server (undefined until the sources have loaded).
  const configured = (api: (typeof MORNING_APIS)[number]) => sources?.sources.find((source) => source.id === api.source)?.configured;
  const toggleApi = (api: MorningApi) =>
    setSettings((previous) => {
      const on = previous.morningApis ?? [];
      return { ...previous, morningApis: on.includes(api) ? on.filter((a) => a !== api) : [...on, api] };
    });
  const searchesAnything = morningSites.length > 0 || MORNING_APIS.some((api) => apis.includes(api.id) && configured(api) !== false);
  const toggleSkip = (site: JobspySite) =>
    setSettings((previous) => {
      const skipped = previous.jobspySkip ?? [];
      return { ...previous, jobspySkip: skipped.includes(site) ? skipped.filter((s) => s !== site) : [...skipped, site] };
    });
  // LinkedIn is searched one search at a time, at least MIN_LINKEDIN_PACE minutes apart, so it sets how long a morning takes.
  const longest = Math.max(0, ...sizes);
  const linkedInHours = morningSites.includes("linkedin")
    ? (longest * Math.max(MIN_LINKEDIN_PACE, settings.jobspy.linkedinPace)) / 60
    : 0;

  function add(list?: Partial<JobspyList>) {
    setLists((previous) => [
      ...previous,
      {
        id: newId(),
        titles: [],
        locations: [],
        enabled: true,
        ...list,
        name: uniqueListName(list?.name ?? `List ${previous.length + 1}`, previous),
      },
    ]);
  }

  if (!hydrated) return null;
  return (
    <details className="rounded-xl border border-zinc-200 p-3 dark:border-zinc-800" open={lists.length > 0 || undefined}>
      <summary className="cursor-pointer text-sm font-semibold">
        Title lists for the morning run{lists.length > 0 && <span className="muted font-normal"> ({lists.length})</span>}
      </summary>
      <div className="mt-3 space-y-3">
        <p className="muted text-sm">
          Group the job titles you’re after, each with its own places. The morning run searches every list that’s on, with
          the sites and other options from the search form below. Without lists, it repeats your last search instead.
        </p>

        <fieldset className="space-y-1.5">
          <legend className="label">Sites the morning run searches</legend>
          <div className="flex flex-wrap gap-x-4 gap-y-1.5">
            {JOBSPY_SITES.filter((site) => settings.jobspy.sites.includes(site.id)).map((site) => (
              <label key={site.id} className="flex items-center gap-1.5 text-sm">
                <input type="checkbox" checked={!skip.includes(site.id)} onChange={() => toggleSkip(site.id)} />
                {site.label}
              </label>
            ))}
            {MORNING_APIS.map((api) => (
              <label key={api.id} className="flex items-center gap-1.5 text-sm">
                <input
                  type="checkbox"
                  checked={apis.includes(api.id)}
                  disabled={configured(api) === false && !apis.includes(api.id)}
                  onChange={() => toggleApi(api.id)}
                />
                {api.label}
                {configured(api) === false && <span className="muted text-xs">(no API key on the server)</span>}
                {api.id === "google_jobs" && apis.includes(api.id) && configured(api) !== false && (
                  <select
                    aria-label="Google Jobs pages for each title"
                    className="ml-1 text-xs"
                    value={settings.googleJobsPages ?? 1}
                    onChange={(event) => setSettings((previous) => ({ ...previous, googleJobsPages: Number(event.target.value) }))}
                  >
                    {Array.from({ length: MAX_GOOGLE_JOBS_PAGES }, (_, i) => i + 1).map((pages) => (
                      <option key={pages} value={pages}>
                        {pages === 1 ? "1 page (10 jobs) a title" : `${pages} pages (up to ${pages * 10} jobs) a title`}
                      </option>
                    ))}
                  </select>
                )}
              </label>
            ))}
          </div>
          <p className="muted text-xs">
            {!searchesAnything
              ? "Every site is left out, so the morning run won’t search. Tick one to start it again."
              : "Untick a site to leave it out of the morning run for now (say, while it’s blocking searches); searches from the form below still use it. Reed and Google Jobs are official APIs the app searches, not scraped, so they can’t block the run. Google Jobs uses one SerpApi search per title and page each morning (fewer when a title has fewer jobs). LinkedIn via Google finds LinkedIn’s job pages through Google (LinkedIn itself is never contacted), with Google’s short snippet instead of the full description; one SerpApi search per title. The two share your SerpApi plan: each morning the run spends an even share of the searches left until the plan renews and takes the titles in turn, so on the free plan (250 a month) each title comes round every few days rather than every morning."}
          </p>
        </fieldset>

        {lists.map((list) => (
          <ListEditor
            key={list.id}
            list={list}
            onChange={(patch) =>
              setLists((previous) =>
                previous.map((l) =>
                  l.id !== list.id
                    ? l
                    : {
                        ...l,
                        ...patch,
                        ...(patch.name !== undefined && { name: uniqueListName(patch.name, previous.filter((o) => o.id !== l.id)) }),
                      },
                ),
              )
            }
            onRemove={() => {
              if (window.confirm(`Delete the list “${list.name}”?`)) setLists((previous) => previous.filter((l) => l.id !== list.id));
            }}
          />
        ))}

        <div className="flex flex-wrap items-center gap-2">
          {lists.length < MAX_LISTS && (
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => add()}>
              <ListPlus size={14} aria-hidden /> Add a list
            </button>
          )}
          {lists.length === 0 && fromForm.length > 0 && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() =>
                add({ name: "My search", titles: fromForm.slice(0, MAX_LIST_TITLES), locations: settings.jobspy.location.slice(0, MAX_LIST_LOCATIONS) })
              }
            >
              Start with my last search ({plural(fromForm.length, "title")})
            </button>
          )}
        </div>

        {on > 0 && (
          <p className="text-sm" role="status">
            {plural(on, "list")} on: {plural(searches, "search", "searches")}.{" "}
            {mornings.length > 1 ? (
              <>
                That’s more than {SEARCHES_PER_MORNING} a morning, so the run takes turns: it gets through all of them every{" "}
                {mornings.length} mornings, looking back {Math.round(morningHours(mornings.length, settings.jobspy.hours) / 24)} days each
                time so nothing is missed.
              </>
            ) : (
              "All of them run every morning."
            )}
            {linkedInHours >= 1 && (
              <>
                {" "}
                With LinkedIn searched {Math.max(MIN_LINKEDIN_PACE, settings.jobspy.linkedinPace)} minutes apart, a morning takes about{" "}
                {Math.round(linkedInHours)} {Math.round(linkedInHours) === 1 ? "hour" : "hours"}
                {linkedInHours > 8 && ": fewer titles would have it done sooner"}.
              </>
            )}
          </p>
        )}
      </div>
    </details>
  );
}

/** One list. Text is saved when you leave the box, so typing a new line isn't tidied away mid-word. */
function ListEditor({
  list,
  onChange,
  onRemove,
}: {
  list: JobspyList;
  onChange: (patch: Partial<JobspyList>) => void;
  onRemove: () => void;
}) {
  const [name, setName] = useState(list.name);
  const [titles, setTitles] = useState(list.titles.join("\n"));
  const [places, setPlaces] = useState(list.locations.join(", "));
  // The box being typed in, if any.
  const [typing, setTyping] = useState<"name" | "titles" | "places" | null>(null);
  // The list changed under the boxes (saved here, or synced from another device): show it, except in
  // the box being typed in, so a change made elsewhere is never written back over with old text.
  const [shown, setShown] = useState(list);
  if (shown !== list) {
    setShown(list);
    if (typing !== "name") setName(list.name);
    if (typing !== "titles") setTitles(list.titles.join("\n"));
    if (typing !== "places") setPlaces(list.locations.join(", "));
  }
  const count = list.titles.length * Math.max(1, list.locations.length);
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((item, i) => item === b[i]);

  return (
    <fieldset className={`space-y-2 rounded-lg border border-zinc-100 p-3 dark:border-zinc-800 ${list.enabled ? "" : "opacity-70"}`}>
      <div className="flex flex-wrap items-center gap-2">
        <input
          className="input min-w-0 flex-1 py-1.5 font-semibold"
          value={name}
          maxLength={60}
          onChange={(e) => setName(e.target.value)}
          onFocus={() => setTyping("name")}
          onBlur={() => {
            setTyping(null);
            if (name.trim() && name.trim() !== list.name) onChange({ name: name.trim() });
            else setName(list.name);
          }}
          aria-label="List name"
        />
        <label className="flex items-center gap-1.5 text-sm">
          <input type="checkbox" checked={list.enabled} onChange={(e) => onChange({ enabled: e.target.checked })} />
          In the morning run
        </label>
        <button type="button" className="btn btn-ghost btn-icon btn-sm" onClick={onRemove} aria-label={`Delete ${list.name}`}>
          <Trash2 size={15} aria-hidden />
        </button>
      </div>
      <div className="grid gap-2 sm:grid-cols-[2fr_1fr]">
        <div>
          <label className="label" htmlFor={`titles-${list.id}`}>
            Job titles <span className="font-normal">(one per line, up to {MAX_LIST_TITLES})</span>
          </label>
          <textarea
            id={`titles-${list.id}`}
            className="input min-h-24 resize-y text-sm"
            value={titles}
            onChange={(e) => setTitles(e.target.value)}
            onFocus={() => setTyping("titles")}
            onBlur={() => {
              setTyping(null);
              const items = splitItems(titles, MAX_LIST_TITLES);
              setTitles(items.join("\n"));
              if (!same(items, list.titles)) onChange({ titles: items });
            }}
            placeholder={"operations analyst\nbusiness analyst\nreporting analyst"}
          />
        </div>
        <div>
          <label className="label" htmlFor={`places-${list.id}`}>
            Places <span className="font-normal">(up to {MAX_LIST_LOCATIONS})</span>
          </label>
          <input
            id={`places-${list.id}`}
            className="input text-sm"
            value={places}
            onChange={(e) => setPlaces(e.target.value)}
            onFocus={() => setTyping("places")}
            onBlur={() => {
              setTyping(null);
              const items = splitItems(places, MAX_LIST_LOCATIONS);
              setPlaces(items.join(", "));
              if (!same(items, list.locations)) onChange({ locations: items });
            }}
            placeholder="Manchester, Remote (blank for anywhere)"
          />
          <p className="muted mt-1 text-xs">
            {count ? `${plural(list.titles.length, "title")} × ${plural(Math.max(1, list.locations.length), "place")} = ${plural(count, "search", "searches")}` : "No titles yet"}
          </p>
        </div>
      </div>
    </fieldset>
  );
}
