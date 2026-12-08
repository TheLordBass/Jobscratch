"""
Search LinkedIn, Indeed, Glassdoor, Google Jobs and ZipRecruiter with JobSpy
(https://github.com/speedyapply/JobSpy) and save the results as a file that
JobScratch can load (Find jobs > Add a job > From JobSpy).

Unofficial: these sites' terms forbid automated scraping, which is why the app
itself never does this. Run it yourself, on your own computer, for your own job
search. Sites may block it, especially LinkedIn after a few pages.

Give several job titles and several locations to search every combination; the
results are merged into one file without duplicates.

    pip install -r scripts/jobspy/requirements.txt
    python scripts/jobspy/search.py "data analyst" --location London
    python scripts/jobspy/search.py "junior data analyst" "data analyst" "senior data analyst" --location Manchester London "United Kingdom"
    python scripts/jobspy/search.py "product manager" --location Remote --sites linkedin indeed --hours 72
"""

import argparse
import gzip
import json
import logging
import os
import random
import re
import sys
import time
from collections import Counter
from datetime import datetime, timedelta, timezone

SITES = ["indeed", "linkedin", "glassdoor", "google", "zip_recruiter"]
# Official job APIs the morning run searches too, through JobScratch (its /api/helper/sources, with the
# keys set on the server), so it isn't left with nothing when a site blocks JobSpy.
API_SITES = {"reed": "Reed", "google_jobs": "Google Jobs", "linkedin_google": "LinkedIn via Google"}

# The columns JobScratch reads; the rest of JobSpy's output is left out.
FIELDS = [
    "site",
    "job_url",
    "job_url_direct",
    "title",
    "company",
    "location",
    "date_posted",
    "job_type",
    "is_remote",
    "min_amount",
    "max_amount",
    "currency",
    "interval",
    "description",
    "company_logo",
]

# Above this many searches, say how many requests that means before starting.
MANY_SEARCHES = 6


def parse_args():
    parser = argparse.ArgumentParser(
        description="Search job sites with JobSpy and save the results for JobScratch.",
    )
    parser.add_argument(
        "search",
        nargs="+",
        help='one or more job titles or keywords, each in quotes, e.g. "data analyst" "BI analyst"',
    )
    parser.add_argument(
        "--location",
        nargs="+",
        default=[""],
        help='one or more locations, each in quotes if it has a space, e.g. Manchester London "United Kingdom"',
    )
    parser.add_argument(
        "--distance",
        type=int,
        default=50,
        help="how far from each location to look, in miles (default: 50; try 10 for the city itself)",
    )
    parser.add_argument(
        "--country",
        default="uk",
        help="country for Indeed and Glassdoor, e.g. uk, usa, canada, germany (default: uk)",
    )
    parser.add_argument(
        "--sites",
        nargs="+",
        choices=SITES,
        default=["indeed", "linkedin"],
        help="sites to search (default: indeed linkedin)",
    )
    parser.add_argument("--results", type=int, default=25, help="results wanted per site, per search (default: 25)")
    parser.add_argument("--hours", type=int, help="only jobs posted in the last N hours")
    parser.add_argument("--remote", action="store_true", help="remote jobs only")
    parser.add_argument(
        "--linkedin-descriptions",
        action="store_true",
        help="also fetch full LinkedIn descriptions: each new job's page, a few seconds apart (slower; "
        "pages read before are remembered for two weeks, in linkedin-pages.json.gz)",
    )
    parser.add_argument(
        "--pause",
        type=float,
        default=3,
        help="seconds to wait between searches, to make blocking less likely (default: 3)",
    )
    parser.add_argument(
        "--linkedin-pace",
        type=float,
        default=0,
        help="search LinkedIn on its own after the other sites, this many minutes apart, so it's less likely "
        "to block (e.g. 2; default: 0, at the same pace as the others)",
    )
    parser.add_argument("--out", default="jobspy-results.json", help="file to write (default: jobspy-results.json)")
    return parser.parse_args()


def unique(values):
    """Trimmed, without blanks or repeats (case-insensitive), in the order given."""
    seen, result = set(), []
    for value in (v.strip() for v in values):
        if value.lower() not in seen:
            seen.add(value.lower())
            result.append(value)
    return result


class LinkedInWatch(logging.Handler):
    """Notices LinkedIn turning a search away, which JobSpy logs rather than raising."""

    def __init__(self):
        super().__init__(logging.ERROR)
        self.blocked = False

    def emit(self, record):
        message = record.getMessage()
        if "status code 429" in message or "status code 999" in message or "blocked" in message:
            self.blocked = True


def search_once(scrape_jobs, args, term, location, sites=None):
    """One JobSpy search, as JobScratch records, and whether LinkedIn turned it away."""
    where = f" near {location}" if location else ""
    watch = LinkedInWatch()
    linkedin_log = logging.getLogger("JobSpy:LinkedIn")
    linkedin_log.addHandler(watch)
    try:
        jobs = scrape_jobs(
            site_name=sites or args.sites,
            search_term=term,
            google_search_term=f"{term} jobs{where}",
            location=location or None,
            distance=args.distance,
            results_wanted=args.results,
            hours_old=args.hours,
            country_indeed=args.country,
            is_remote=args.remote,
            # Never here: JobSpy would open every job's page straight after the search, with no gap,
            # which is what makes LinkedIn turn the run away. LinkedInPages reads the new ones instead.
            linkedin_fetch_description=False,
            description_format="html",
            verbose=1,
        )
    finally:
        linkedin_log.removeHandler(watch)
    # pandas turns missing values into null and dates into ISO strings here.
    rows = json.loads(jobs.to_json(orient="records", date_format="iso")) if len(jobs) else []
    return [{field: row.get(field) for field in FIELDS} for row in rows], watch.blocked


def plan(search, location, pairs=None):
    """
    The keywords, locations and every (keyword, location) search to run: every combination of
    `search` and `location`, or exactly the (keyword, location, list name) searches in `pairs`
    (the morning run's title lists, each with its own places), once each.
    """
    if pairs:
        seen, searches = set(), []
        for term, place, _ in pairs:
            key = (term.strip().lower(), place.strip().lower())
            if key[0] and key not in seen:
                seen.add(key)
                searches.append((term.strip(), place.strip()))
        terms = unique(term for term, _ in searches)
        locations = [place for place in unique(place for _, place in searches) if place] or [""]
        return terms, locations, searches
    terms = [term for term in unique(search) if term]
    # An empty location means "anywhere"; keep it only if it's the only one.
    locations = [place for place in unique(location) if place] or [""]
    return terms, locations, [(term, place) for term in terms for place in locations]


def list_names(pairs):
    """For each (keyword, location) search in `pairs`, the names of the title lists it came from."""
    names = {}
    for term, place, name in pairs or []:
        key = (term.strip().lower(), place.strip().lower())
        if name and name not in names.setdefault(key, []):
            names[key].append(name)
    return names


def log(message):
    print(message, file=sys.stderr, flush=True)


def results_file(terms, locations, records, lists=None):
    """What JobScratch loads: the jobs found, and what was searched for (and from which title lists)."""
    query = {"search": terms, "location": [location for location in locations if location]}
    if lists:
        query["lists"] = lists
    return {
        "format": "jobscratch-jobspy",
        "version": 1,
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "query": query,
        "jobs": records,
    }


# Full LinkedIn descriptions. A search's results only have each job's title, company and link; the
# description is on the job's own page. Most jobs a morning run finds were found by earlier runs too,
# so each page is read once, a few seconds after the one before, and what it said is remembered for
# PAGES_KEEP_DAYS. Reading every page straight after each search, as JobSpy does, means hundreds of
# requests a run, and LinkedIn turns the run away.
PAGES_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "linkedin-pages.json.gz")
PAGES_KEEP_DAYS = 14
# Seconds between two pages (picked at random in this range).
PAGE_GAP = (4, 8)
# After LinkedIn turns away this many pages in a run, the rest are left for the next run.
PAGE_BLOCKS = 2
# The fields of a JobScratch record that a job's page fills in.
PAGE_FIELDS = ["description", "job_type", "min_amount", "max_amount", "currency", "interval", "company_logo"]
LINKEDIN_JOB = re.compile(r"linkedin\.com/jobs/view/(\d+)")
# Reed's search gives only the start of each description; the rest is a second request (through
# JobScratch) per job, made once per job and remembered the same way.
REED_PAGES_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "reed-descriptions.json.gz")
REED_JOB = re.compile(r"reed\.co\.uk/jobs/[^/?#]+/(\d+)")
REED_GAP = (0.5, 1.5)
# Shorter than this, a description is only the start of one (JobScratch matches only full ones).
FULL_DESCRIPTION = 600


class PageWatch(logging.Handler):
    """Notices LinkedIn turning a job page away, which JobSpy logs as a warning."""

    def __init__(self):
        super().__init__(logging.WARNING)
        self.blocked = False

    def emit(self, record):
        message = record.getMessage()
        if "status code 429" in message or "status code 999" in message:
            self.blocked = True


def read_linkedin_page():
    """
    A reader for one LinkedIn job page, with JobSpy: given the job's id, the PAGE_FIELDS the page
    shows, {} when it can't be read, or None when LinkedIn turned it away.
    """
    from jobspy.linkedin import LinkedIn
    from jobspy.model import DescriptionFormat, ScraperInput

    scraper = LinkedIn()
    scraper.scraper_input = ScraperInput(description_format=DescriptionFormat.HTML)
    linkedin_log = logging.getLogger("JobSpy:LinkedIn")

    def read(job_id):
        watch = PageWatch()
        linkedin_log.addHandler(watch)
        try:
            details = scraper._fetch_details(job_id)
        finally:
            linkedin_log.removeHandler(watch)
        if watch.blocked:
            return None
        fields = {}
        if details.get("description"):
            fields["description"] = details["description"]
        if details.get("job_type"):
            fields["job_type"] = ", ".join(job_type.value[0] for job_type in details["job_type"])
        pay = details.get("compensation")
        if pay and (pay.min_amount or pay.max_amount):
            fields.update(
                min_amount=pay.min_amount,
                max_amount=pay.max_amount,
                currency=pay.currency,
                interval=pay.interval.value if pay.interval else None,
            )
        if details.get("company_logo"):
            fields["company_logo"] = details["company_logo"]
        return fields

    return read


class JobPages:
    """
    Fills in one site's jobs' descriptions (LinkedIn's by default): from what their pages said before,
    or by reading the pages of jobs not seen before, one at a time. What was read is kept in `path`
    (None: not kept). `job_id` finds a job's id in its link; a record whose description is at least
    `full` characters long is left as it is.
    """

    def __init__(self, path=PAGES_FILE, read=None, gap=PAGE_GAP, now=None, site="linkedin", job_id=LINKEDIN_JOB, full=1):
        self.path = path
        self.read = read
        self.gap = gap
        self.site = site
        self.job_id = job_id
        self.full = full
        self.now = now or (lambda: datetime.now(timezone.utc))
        self.blocks = 0
        self.changed = False
        self.known = self.load()

    def load(self):
        if not self.path or not os.path.exists(self.path):
            return {}
        try:
            with gzip.open(self.path, "rt", encoding="utf-8") as file:
                known = json.load(file)
        except (OSError, ValueError):
            return {}  # Unreadable: the pages are read again.
        oldest = (self.now() - timedelta(days=PAGES_KEEP_DAYS)).isoformat()
        return {
            job_id: page
            for job_id, page in known.items()
            if isinstance(page, dict) and isinstance(page.get("fields"), dict) and page.get("at", "") >= oldest
        }

    def save(self):
        if not self.path or not self.changed:
            return
        try:
            with gzip.open(self.path + ".tmp", "wt", encoding="utf-8") as file:
                json.dump(self.known, file, ensure_ascii=False)
            os.replace(self.path + ".tmp", self.path)
            self.changed = False
        except OSError as error:
            log(f"    Couldn't keep the LinkedIn pages read: {error}")

    def describe(self, records, wait):
        """
        Fills in the LinkedIn records without a description, reading new jobs' pages with
        wait(seconds, waiting_for) between them (False when the run's been stopped). Returns
        (pages read, filled in from earlier runs, left without).
        """
        read = remembered = left = 0
        first = True
        for record in records:
            match = self.job_id.search(record.get("job_url") or "")
            if record.get("site") != self.site or len(record.get("description") or "") >= self.full or not match:
                continue
            job_id = match.group(1)
            page = self.known.get(job_id)
            if page is not None:
                remembered += 1
            elif self.blocks < PAGE_BLOCKS:
                if not first and not wait(random.uniform(*self.gap), "the next job page"):
                    self.blocks = PAGE_BLOCKS  # Stopped: no more pages this run.
                else:
                    first = False
                    if self.read is None and self.site == "linkedin":
                        self.read = read_linkedin_page()
                    fields = self.read(job_id)
                    if fields is None:
                        self.blocks += 1
                    elif fields.get("description"):
                        page = {"at": self.now().isoformat(), "fields": fields}
                        self.known[job_id] = page
                        self.changed = True
                        read += 1
            if page is None:
                left += 1
                continue
            for field, value in page["fields"].items():
                if value is not None and field in PAGE_FIELDS:
                    record[field] = value
        self.save()
        return read, remembered, left


# When LinkedIn turns a paced search away: minutes to wait before trying it again, longer each time
# in a row. After this many blocks in a row, the rest of the LinkedIn searches are skipped.
LINKEDIN_COOLDOWNS = [10, 20, 30]
LINKEDIN_MAX_BLOCKS = 4
# While the internet's down, how often to check whether it's back.
OFFLINE_CHECK_SECONDS = 30
# How many times one search is done again after the connection dropped during it.
OFFLINE_REDOS = 3


def run_searches(scrape_jobs, args, on_progress=None, should_stop=None, on_found=None, on_status=None, online=None):
    """
    Run every search in `args` and merge the results into one JobScratch file.

    With args.linkedin_pace (minutes), LinkedIn is searched on its own after the other sites, one
    search at a time that far apart (give or take a little), and a search LinkedIn turns away is
    tried again after a rest (LINKEDIN_COOLDOWNS).

    on_progress(done, total, label, found) is called before each search and at the end;
    on_found(file) after each search with the jobs found so far; on_status(**fields) with
    waitingUntil/waitingFor during a long wait and endsAround (roughly when it'll finish);
    should_stop() is checked between searches and during waits. With online() (whether the computer
    can reach the internet), searching pauses while the connection is down and carries on once it's
    back, and a search that found nothing because the connection dropped during it is done again.
    Returns (file contents, failed searches). Used by this script, helper.py and scheduled.py.
    """
    pairs = getattr(args, "pairs", None)
    terms, locations, searches = plan(args.search, args.location, pairs)
    # Each job is labelled with the title lists whose searches found it (the morning run's lists).
    names_for = list_names(pairs)
    lists = unique(name for _, _, name in pairs or [] if name)
    pace = max(0.0, float(getattr(args, "linkedin_pace", 0) or 0)) * 60
    cooldowns = getattr(args, "linkedin_cooldowns", LINKEDIN_COOLDOWNS)
    paced = pace > 0 and "linkedin" in args.sites
    others = [site for site in args.sites if not (paced and site == "linkedin")]
    steps = [(term, place, others) for term, place in searches] if others else []
    if paced:
        steps += [(term, place, ["linkedin"]) for term, place in searches]
    is_slow = lambda step: paced and step[2] == ["linkedin"]  # noqa: E731
    status = on_status or (lambda **fields: None)
    pages = (
        JobPages(getattr(args, "linkedin_pages_file", PAGES_FILE), getattr(args, "linkedin_page_reader", None))
        if getattr(args, "linkedin_descriptions", False) and "linkedin" in args.sites
        else None
    )
    # Official APIs, through JobScratch: api_search(site, term, location) gives a search's records,
    # api_describe(site, job id) a Reed job's full description.
    api_search = getattr(args, "api_search", None)
    api_sites = [site for site in getattr(args, "api_sites", None) or [] if site in API_SITES] if api_search else []
    api_describe = getattr(args, "api_describe", None)
    reed_pages = None
    if "reed" in api_sites and api_describe:

        def read_reed(job_id):
            try:
                description = api_describe("reed", job_id)
            except Exception as error:
                log(f"    Couldn't get a Reed description: {error}")
                return None
            return {"description": description} if description else {}

        reed_pages = JobPages(
            getattr(args, "reed_pages_file", REED_PAGES_FILE), read_reed, gap=REED_GAP, site="reed", job_id=REED_JOB, full=FULL_DESCRIPTION
        )
    # The APIs go after JobSpy's other sites and before LinkedIn's slow, spaced-out searches.
    linkedin_at = next((i for i, step in enumerate(steps) if is_slow(step)), len(steps))
    # A site with a plan (SerpApi's, kept within today's share of it) runs only the searches in it.
    api_plan = getattr(args, "api_plan", None) or {}

    def api_sites_for(term, place):
        key = (term.strip().lower(), place.strip().lower())
        return [site for site in api_sites if site not in api_plan or key in api_plan[site]]

    api_steps = [(term, place, api_sites_for(term, place)) for term, place in searches] if api_sites else []
    steps[linkedin_at:linkedin_at] = [step for step in api_steps if step[2]]
    stopped = lambda: bool(should_stop and should_stop())  # noqa: E731
    took = {"fast": [], "slow": []}

    def wait(seconds, waiting_for):
        """Waits in short steps, so a stop request isn't held up. False if stopped meanwhile."""
        if seconds >= 20:
            until = datetime.now(timezone.utc) + timedelta(seconds=seconds)
            status(waitingUntil=until.isoformat(), waitingFor=waiting_for)
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline and not stopped():
            time.sleep(0.2)
        status(waitingUntil=None, waitingFor=None)
        return not stopped()

    def ends_around(next_step, extra=0):
        """Roughly when the run will finish, from how long its searches have taken so far (plus `extra` seconds)."""
        average = lambda times, guess: sum(times) / len(times) if times else guess  # noqa: E731
        fast = average(took["fast"], 5) + args.pause
        slow = average(took["slow"], 10) + pace
        seconds = extra + sum(slow if is_slow(step) else fast for step in steps[next_step:])
        return (datetime.now(timezone.utc) + timedelta(seconds=seconds)).isoformat()

    def wait_until_online():
        """While the internet's down: waits, checking every so often. False if stopped meanwhile."""
        if online is None or online():
            return True
        log("    The internet connection dropped; searching is paused until it's back…")
        started = time.monotonic()
        while not online():
            if not wait(OFFLINE_CHECK_SECONDS, "the internet connection to come back"):
                return False
        log(f"    Back online after {round((time.monotonic() - started) / 60)} minutes; carrying on.")
        return True

    by_url, failed = {}, []
    blocks_in_a_row = 0
    for index, step in enumerate(steps):
        term, location, sites = step
        slow = is_slow(step)
        searched = f"“{term}”" + (f" in {location}" if location else "")
        api = bool(sites) and sites[0] in API_SITES
        label = f"LinkedIn: {searched}" if slow else searched
        if slow and blocks_in_a_row >= LINKEDIN_MAX_BLOCKS:
            failed.append(label)
            continue
        if index:
            between_linkedin = slow and is_slow(steps[index - 1])
            gap = pace * random.uniform(0.8, 1.2) if between_linkedin else args.pause
            if gap > 0 and not wait(gap, "the next LinkedIn search" if between_linkedin else "the next search"):
                break
        if not wait_until_online() or stopped():
            break
        status(endsAround=ends_around(index))
        if on_progress:
            on_progress(index, len(steps), label, len(by_url))
        names = ", ".join(API_SITES[site] for site in sites) if api else ", ".join(sites)
        log(f"[{index + 1}/{len(steps)}] Searching {names} for {searched}…")

        records, attempt, redone = [], 0, 0
        each = []
        for site in sites if api else []:
            try:
                found = api_search(site, term, location)
            except Exception as error:  # One that fails shouldn't lose the others.
                log(f"    {API_SITES[site]} failed: {error}")
                failed.append(f"{API_SITES[site]}: {searched}")
                continue
            records += found
            each.append(f"{API_SITES[site]} {len(found)}")
        if len(each) > 1:
            log(f"    {', '.join(each)}")
        while not api:
            attempt += 1
            started = time.monotonic()
            try:
                found, blocked = search_once(scrape_jobs, args, term, location, sites)
            except Exception as error:  # One failed search shouldn't lose the others.
                if redone < OFFLINE_REDOS and online is not None and not online():
                    redone += 1
                    attempt -= 1
                    if not wait_until_online():
                        break
                    continue
                log(f"    Failed: {error}")
                failed.append(label)
                break
            # Nothing found because the connection dropped during the search (JobSpy logs that and
            # carries on): done again once it's back.
            if not found and redone < OFFLINE_REDOS and online is not None and not online():
                redone += 1
                attempt -= 1
                if not wait_until_online():
                    break
                continue
            took["slow" if slow else "fast"].append(time.monotonic() - started)
            records += found
            if not (slow and blocked):
                blocks_in_a_row = 0 if slow else blocks_in_a_row
                break
            blocks_in_a_row += 1
            if attempt >= 2 or blocks_in_a_row >= LINKEDIN_MAX_BLOCKS:
                log("    LinkedIn turned it away again, so it's skipped.")
                failed.append(label)
                break
            minutes = cooldowns[min(blocks_in_a_row - 1, len(cooldowns) - 1)]
            log(f"    LinkedIn turned this search away. Waiting {minutes:g} minutes, then trying it again.")
            status(endsAround=ends_around(index, minutes * 60))
            if not wait(minutes * 60, "LinkedIn to stop blocking"):
                break

        if reed_pages and any(record.get("site") == "reed" for record in records) and not stopped():
            read, remembered, left = reed_pages.describe(records, wait)
            if read or remembered or left:
                note = f", {left} left without for the next run" if left else ""
                log(f"    Reed descriptions: {read} read, {remembered} from earlier runs{note}")
        if pages and any(record.get("site") == "linkedin" for record in records) and not stopped():
            had_blocks = pages.blocks
            read, remembered, left = pages.describe(records, wait)
            if read or remembered or left:
                note = f", {left} left without for the next run" if left else ""
                log(f"    LinkedIn descriptions: {read} pages read, {remembered} from earlier runs{note}")
            if pages.blocks >= PAGE_BLOCKS > had_blocks:
                log("    LinkedIn turned job pages away, so the rest of this run's LinkedIn jobs go without descriptions.")

        new = 0
        names = names_for.get((term.lower(), location.lower()), [])
        for record in records:
            key = record.get("job_url") or f"{record.get('site')}|{record.get('title')}|{record.get('company')}"
            if key not in by_url:
                by_url[key] = record
                new += 1
            kept = by_url[key]
            for name in names:
                if name not in kept.setdefault("lists", []):
                    kept["lists"].append(name)
        log(f"    {len(records)} found, {new} new")
        if on_found:
            on_found(results_file(terms, locations, list(by_url.values()), lists))
        if slow and blocks_in_a_row >= LINKEDIN_MAX_BLOCKS:
            log("LinkedIn keeps turning searches away, so the rest of the LinkedIn searches are skipped.")

    if on_progress:
        on_progress(len(steps), len(steps), None, len(by_url))
    status(waitingUntil=None, waitingFor=None, endsAround=None)
    return results_file(terms, locations, list(by_url.values()), lists), failed


def main():
    args = parse_args()
    try:
        from jobspy import scrape_jobs
    except ImportError:
        sys.exit("JobSpy isn't installed. Run: pip install -r scripts/jobspy/requirements.txt")

    terms, locations, searches = plan(args.search, args.location)
    if not terms:
        sys.exit("Give at least one job title or keyword to search for.")
    if len(searches) > MANY_SEARCHES:
        log(
            f"{len(searches)} searches ({len(terms)} keywords × {len(locations)} locations) on "
            f"{len(args.sites)} sites. This may take a while, and sites are more likely to block it."
        )

    document, failed = run_searches(scrape_jobs, args)
    records = document["jobs"]
    with open(args.out, "w", encoding="utf-8") as file:
        json.dump(document, file, ensure_ascii=False)

    counts = Counter(record["site"] for record in records)
    summary = ", ".join(f"{site} {count}" for site, count in counts.most_common()) or "none"
    print(f"Saved {len(records)} jobs ({summary}) to {args.out}", file=sys.stderr)
    if failed:
        print(f"These searches failed and were skipped: {'; '.join(failed)}", file=sys.stderr)
    print("Load it in JobScratch: Find jobs > Add a job > From JobSpy.", file=sys.stderr)


if __name__ == "__main__":
    main()
