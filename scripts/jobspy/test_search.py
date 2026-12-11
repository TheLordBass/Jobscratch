"""
Checks the search loop in search.py with a stand-in for JobSpy, so no site is contacted.

    cd scripts/jobspy
    .venv/Scripts/python -m unittest test_search      (on a Mac or Linux: .venv/bin/python)
"""

import json
import logging
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import search


class FakeFrame:
    """Just enough of a pandas DataFrame for search_once."""

    def __init__(self, rows):
        self.rows = rows

    def __len__(self):
        return len(self.rows)

    def to_json(self, **_):
        return json.dumps(self.rows)


class FakeJobSpy:
    """Records each search, and has LinkedIn turn away the first `linkedin_blocks` of its searches."""

    def __init__(self, linkedin_blocks=0):
        self.calls = []
        self.linkedin_blocks = linkedin_blocks

    def __call__(self, site_name, search_term, **_):
        self.calls.append((tuple(site_name), search_term))
        rows = []
        for site in site_name:
            if site == "linkedin" and self.linkedin_blocks > 0:
                self.linkedin_blocks -= 1
                logging.getLogger("JobSpy:LinkedIn").error("LinkedIn response status code 429")
                continue
            rows.append({"site": site, "job_url": f"https://{site}.example/{search_term}", "title": search_term})
        return FakeFrame(rows)


def options(**overrides):
    base = dict(
        search=["data analyst", "bi analyst"],
        location=["Manchester"],
        sites=["indeed", "linkedin"],
        distance=50,
        results=5,
        hours=None,
        remote=False,
        linkedin_descriptions=False,
        country="uk",
        pause=0,
        linkedin_pace=0,
        # Seconds rather than minutes, so the test is quick.
        linkedin_cooldowns=[0.001],
    )
    base.update(overrides)
    return SimpleNamespace(**base)


class RunSearches(unittest.TestCase):
    def setUp(self):
        search.log = lambda message: None  # Keep the test output quiet.

    def test_unpaced_searches_every_site_together(self):
        jobspy = FakeJobSpy()
        document, failed = search.run_searches(jobspy, options())
        self.assertEqual(
            jobspy.calls,
            [(("indeed", "linkedin"), "data analyst"), (("indeed", "linkedin"), "bi analyst")],
        )
        self.assertEqual(len(document["jobs"]), 4)
        self.assertEqual(failed, [])

    def test_paced_linkedin_runs_alone_after_the_other_sites(self):
        jobspy = FakeJobSpy()
        waits = []
        document, failed = search.run_searches(
            jobspy,
            options(linkedin_pace=0.001),
            on_status=lambda **fields: waits.append(fields),
        )
        self.assertEqual(
            jobspy.calls,
            [
                (("indeed",), "data analyst"),
                (("indeed",), "bi analyst"),
                (("linkedin",), "data analyst"),
                (("linkedin",), "bi analyst"),
            ],
        )
        self.assertEqual(len(document["jobs"]), 4)
        self.assertEqual(failed, [])
        self.assertTrue(any(fields.get("endsAround") for fields in waits))

    def test_a_blocked_linkedin_search_is_tried_again_after_a_rest(self):
        jobspy = FakeJobSpy(linkedin_blocks=1)
        document, failed = search.run_searches(jobspy, options(linkedin_pace=0.001))
        linkedin_calls = [call for call in jobspy.calls if call[0] == ("linkedin",)]
        self.assertEqual(linkedin_calls, [(("linkedin",), "data analyst")] * 2 + [(("linkedin",), "bi analyst")])
        self.assertEqual(len(document["jobs"]), 4)
        self.assertEqual(failed, [])

    def test_linkedin_is_given_up_on_after_blocking_again_and_again(self):
        jobspy = FakeJobSpy(linkedin_blocks=99)
        terms = [f"title {n}" for n in range(6)]
        document, failed = search.run_searches(jobspy, options(search=terms, linkedin_pace=0.001))
        linkedin_calls = [call for call in jobspy.calls if call[0] == ("linkedin",)]
        # Tried twice, then twice more for the next search, then the rest are skipped.
        self.assertEqual(len(linkedin_calls), search.LINKEDIN_MAX_BLOCKS)
        self.assertEqual(len([label for label in failed if label.startswith("LinkedIn")]), 6)
        # The other site's jobs are all kept.
        self.assertEqual(len(document["jobs"]), 6)

    def test_stopping_during_the_linkedin_wait(self):
        jobspy = FakeJobSpy()
        calls = {"n": 0}

        def should_stop():
            calls["n"] += 1
            return len(jobspy.calls) >= 3

        search.run_searches(jobspy, options(linkedin_pace=1), should_stop=should_stop)
        # Stopped while waiting a minute for the second LinkedIn search.
        self.assertEqual(len(jobspy.calls), 3)



class DroppedConnection(unittest.TestCase):
    def setUp(self):
        self.logged = []
        search.log = self.logged.append
        self.check = search.OFFLINE_CHECK_SECONDS
        search.OFFLINE_CHECK_SECONDS = 0.001

    def tearDown(self):
        search.OFFLINE_CHECK_SECONDS = self.check

    def test_searching_pauses_until_the_connection_is_back(self):
        jobspy = FakeJobSpy()
        # Online for the first search, then down for a few checks before the second.
        checks = iter([True, False, False, False, True] + [True] * 20)
        document, failed = search.run_searches(jobspy, options(search=["Analyst", "Engineer"]), online=lambda: next(checks))
        self.assertEqual([term for _, term in jobspy.calls], ["Analyst", "Engineer"])
        self.assertEqual(failed, [])
        self.assertTrue(any("paused" in line for line in self.logged))
        self.assertTrue(any("Back online" in line for line in self.logged))

    def test_a_search_that_lost_the_connection_is_done_again(self):
        calls = []

        def jobspy(site_name, search_term, **_):
            calls.append(search_term)
            # The first try finds nothing: the connection dropped during it.
            return FakeFrame([] if len(calls) == 1 else [{"site": "indeed", "job_url": "https://x.example/1", "title": "Analyst"}])

        checks = iter([True, False, True] + [True] * 20)
        document, failed = search.run_searches(jobspy, options(search=["Analyst"]), online=lambda: next(checks))
        self.assertEqual(calls, ["Analyst", "Analyst"])
        self.assertEqual(len(document["jobs"]), 1)

    def test_nothing_found_while_online_isnt_done_again(self):
        jobspy = FakeJobSpy()
        calls = []

        def empty(site_name, search_term, **_):
            calls.append(search_term)
            return FakeFrame([])

        search.run_searches(empty, options(search=["Analyst"]), online=lambda: True)
        self.assertEqual(calls, ["Analyst"])


class LinkedInDescriptions(unittest.TestCase):
    """Full LinkedIn descriptions: only new jobs' pages are read, and what they said is remembered."""

    def setUp(self):
        search.log = lambda message: None
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.file = os.path.join(self.folder.name, "pages.json.gz")
        self.reads = []
        self.blocked = set()

    def jobspy(self, ids):
        """Finds LinkedIn jobs with these ids for every search, and records what it was asked."""
        asked = []

        def scrape(site_name, search_term, **options):
            asked.append(options)
            return FakeFrame(
                [{"site": "linkedin", "job_url": f"https://www.linkedin.com/jobs/view/{i}", "title": f"Job {i}"} for i in ids]
            )

        scrape.asked = asked
        return scrape

    def read(self, job_id):
        self.reads.append(job_id)
        if job_id in self.blocked:
            return None
        return {"description": f"<p>All about job {job_id}</p>" + "x" * 600, "job_type": "fulltime"}

    def run_with(self, ids, now=None, **overrides):
        scrape = self.jobspy(ids)
        settings = dict(
            search=["Analyst"],
            sites=["linkedin"],
            linkedin_descriptions=True,
            linkedin_pages_file=self.file,
            linkedin_page_reader=self.read,
        )
        args = options(**{**settings, **overrides})
        original = search.PAGE_GAP
        search.PAGE_GAP = (0, 0)
        try:
            document, _ = search.run_searches(scrape, args)
        finally:
            search.PAGE_GAP = original
        return document["jobs"], scrape.asked

    def test_searches_dont_open_every_page_and_new_pages_are_read_one_by_one(self):
        jobs, asked = self.run_with(["1", "2"])
        self.assertTrue(all(options["linkedin_fetch_description"] is False for options in asked))
        self.assertEqual(self.reads, ["1", "2"])
        self.assertTrue(jobs[0]["description"].startswith("<p>All about job 1"))
        self.assertEqual(jobs[0]["job_type"], "fulltime")

    def test_pages_read_by_an_earlier_run_arent_read_again(self):
        self.run_with(["1", "2"])
        self.reads.clear()
        jobs, _ = self.run_with(["2", "3"])
        self.assertEqual(self.reads, ["3"])
        self.assertTrue(all(job.get("description") for job in jobs))

    def test_pages_are_forgotten_after_two_weeks(self):
        self.run_with(["1"])
        self.reads.clear()
        later = datetime.now(timezone.utc) + timedelta(days=search.PAGES_KEEP_DAYS + 1)
        pages = search.JobPages(self.file, self.read, gap=(0, 0), now=lambda: later)
        self.assertEqual(pages.known, {})

    def test_after_linkedin_turns_pages_away_the_rest_go_without_and_are_read_next_time(self):
        self.blocked = {"1", "2"}
        jobs, _ = self.run_with(["1", "2", "3"])
        self.assertEqual(self.reads, ["1", "2"])
        self.assertFalse(any(job.get("description") for job in jobs))
        self.blocked = set()
        self.reads.clear()
        jobs, _ = self.run_with(["1", "2", "3"])
        self.assertEqual(self.reads, ["1", "2", "3"])

    def test_without_the_option_no_pages_are_read(self):
        jobs, _ = self.run_with(["1"], linkedin_descriptions=False)
        self.assertEqual(self.reads, [])
        self.assertIsNone(jobs[0].get("description"))


class OfficialApis(unittest.TestCase):
    """Reed and Google Jobs, searched through JobScratch alongside JobSpy's sites."""

    def setUp(self):
        search.log = lambda message: None
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.searched = []
        self.described = []

    def api_search(self, site, term, location):
        self.searched.append((site, term))
        if site == "google_jobs":
            raise RuntimeError("Google Jobs didn't answer")
        return [
            {"site": "reed", "job_url": f"https://www.reed.co.uk/jobs/{term.lower()}/{n}", "title": term, "description": "The start…"}
            for n in (101, 102)
        ]

    def api_describe(self, site, job_id):
        self.described.append(job_id)
        return f"Everything about job {job_id}. " + "x" * 700

    def run_with(self, **overrides):
        jobspy = FakeJobSpy()
        settings = dict(
            search=["Analyst"],
            sites=["indeed", "linkedin"],
            linkedin_pace=0.0001,
            api_sites=["reed", "google_jobs"],
            api_search=self.api_search,
            api_describe=self.api_describe,
            reed_pages_file=os.path.join(self.folder.name, "reed.json.gz"),
        )
        original = search.REED_GAP
        search.REED_GAP = (0, 0)
        try:
            document, failed = search.run_searches(jobspy, options(**{**settings, **overrides}))
        finally:
            search.REED_GAP = original
        return document["jobs"], failed, jobspy.calls

    def test_apis_are_searched_after_the_other_sites_and_before_linkedin(self):
        jobs, failed, calls = self.run_with()
        self.assertEqual(calls, [(("indeed",), "Analyst"), (("linkedin",), "Analyst")])
        self.assertEqual(self.searched, [("reed", "Analyst"), ("google_jobs", "Analyst")])
        self.assertEqual(failed, ["Google Jobs: “Analyst” in Manchester"])
        reed = [job for job in jobs if job["site"] == "reed"]
        self.assertEqual(len(reed), 2)
        self.assertTrue(all(job["description"].startswith("Everything about job") for job in reed))

    def test_reed_descriptions_are_fetched_once_and_remembered(self):
        self.run_with()
        self.assertEqual(self.described, ["101", "102"])
        self.described.clear()
        jobs, _, _ = self.run_with()
        self.assertEqual(self.described, [])
        self.assertTrue(all(job["description"].startswith("Everything") for job in jobs if job["site"] == "reed"))

    def test_only_the_apis_when_every_jobspy_site_is_left_out(self):
        jobs, _, calls = self.run_with(sites=[], api_sites=["reed"])
        self.assertEqual(calls, [])
        self.assertEqual(len(jobs), 2)

    def test_the_log_says_how_many_each_api_found(self):
        logged = []
        original = search.log
        search.log = logged.append
        try:
            self.run_with(api_search=lambda site, term, place: [{"site": "reed", "job_url": f"https://www.reed.co.uk/jobs/{site}/1"}])
        finally:
            search.log = original
        self.assertIn("    Reed 1, Google Jobs 1", logged)

    def test_a_site_with_a_plan_runs_only_todays_searches(self):
        # Google Jobs has a plan without "data analyst" (today's SerpApi share is used up); Reed has none.
        self.run_with(
            search=["Data Analyst", "BI Analyst"],
            api_plan={"google_jobs": {("bi analyst", "manchester")}},
        )
        self.assertEqual(
            self.searched, [("reed", "Data Analyst"), ("reed", "BI Analyst"), ("google_jobs", "BI Analyst")]
        )
        self.searched.clear()
        # Nothing at all for the APIs today: no API steps.
        self.run_with(api_sites=["google_jobs"], api_plan={"google_jobs": set()})
        self.assertEqual(self.searched, [])

    def test_without_the_app_to_ask_the_apis_are_left_out(self):
        _, _, _ = self.run_with(api_search=None)
        self.assertEqual(self.searched, [])


if __name__ == "__main__":
    unittest.main()
