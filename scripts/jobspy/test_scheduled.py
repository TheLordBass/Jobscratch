"""
Checks the morning run in scheduled.py with stand-ins for JobSpy and JobScratch, so nothing is contacted.

    cd scripts/jobspy
    .venv/Scripts/python -m unittest test_scheduled      (on a Mac or Linux: .venv/bin/python)
"""

import io
import json
import tempfile
import unittest
import urllib.error
from pathlib import Path

import helper
import scheduled
import search
from test_search import FakeJobSpy

CONFIG = {"url": "https://jobscratch.example", "token": "t" * 32}
# The test address can't be looked up, so a run would think the computer is offline: every test is online.
scheduled.is_online = lambda url, resolve=None: True

SAVED_SEARCH = {
    "search": ["data analyst"],
    "location": ["Manchester"],
    "sites": ["indeed", "linkedin"],
    "results": 5,
    "hours": 48,
    "remote": False,
    "linkedinDescriptions": False,
    "linkedinPace": 0,
    "distance": 25,
    "country": "united kingdom",
}


class FakeJobScratch:
    """Answers the helper routes and records what was sent. Preparing is off unless `prepare` says otherwise."""

    def __init__(self, saved=SAVED_SEARCH, prepare=None):
        self.saved = saved
        self.parts = []
        self.prepare = list(prepare or [{"state": "off"}])
        self.prepared = []

    def __call__(self, config, path, body=None, **options):
        if path == "/api/helper/searches":
            return self.saved
        if path == "/api/helper/prepare":
            self.prepared.append(body)
            answer = self.prepare.pop(0) if len(self.prepare) > 1 else self.prepare[0]
            if isinstance(answer, Exception):
                raise answer
            return answer
        self.parts.append(body)
        return {"count": sum(len(part["jobs"]) for part in self.parts)}


class ReadConfig(unittest.TestCase):
    def test_reads_the_env_file(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / ".env"
            path.write_text("# comment\nJOBSCRATCH_URL=https://jobscratch.example/\nJOBSCRATCH_HELPER_TOKEN=\"" + "a" * 32 + '"\n')
            self.assertEqual(scheduled.read_config(path, environ={}), {"url": "https://jobscratch.example", "token": "a" * 32})

    def test_explains_whats_missing(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / ".env"
            path.write_text("JOBSCRATCH_URL=https://jobscratch.example\nJOBSCRATCH_HELPER_TOKEN=short\n")
            with self.assertRaisesRegex(scheduled.RunError, "JOBSCRATCH_HELPER_TOKEN"):
                scheduled.read_config(path, environ={})
            # A plain-http address other than this computer would send the token unencrypted.
            path.write_text("JOBSCRATCH_URL=http://jobscratch.example\nJOBSCRATCH_HELPER_TOKEN=" + "a" * 32)
            with self.assertRaisesRegex(scheduled.RunError, "JOBSCRATCH_URL"):
                scheduled.read_config(path, environ={})


class Parts(unittest.TestCase):
    def test_splits_by_count_and_size(self):
        jobs = [{"description": "x" * 100} for _ in range(1200)]
        groups = list(scheduled.parts(jobs))
        self.assertEqual([len(group) for group in groups], [500, 500, 200])
        big = [{"description": "x" * 900_000} for _ in range(5)]
        self.assertEqual([len(group) for group in scheduled.parts(big)], [2, 2, 1])

    def test_nothing_found_is_still_one_part(self):
        self.assertEqual(list(scheduled.parts([])), [[]])


class Run(unittest.TestCase):
    def setUp(self):
        search.log = lambda message: None
        # The real 10 minutes between LinkedIn searches would hold the tests up.
        self.min_pace = helper.MIN_LINKEDIN_PACE
        helper.MIN_LINKEDIN_PACE = 0
        # The test address can't be looked up, so the run would think it's offline.
        self.is_online = scheduled.is_online
        scheduled.is_online = lambda url: True

    def tearDown(self):
        helper.MIN_LINKEDIN_PACE = self.min_pace
        scheduled.is_online = self.is_online

    def test_runs_the_saved_search_and_uploads_it(self):
        app = FakeJobScratch()
        awake = []
        total = scheduled.run(CONFIG, FakeJobSpy(), keep_awake=awake.append, upload_call=app)
        self.assertEqual(total, 2)
        self.assertEqual(awake, [True, False])
        # The first part, before anything's found, shows the run has started.
        begin, part = app.parts
        self.assertEqual((begin["jobs"], begin["done"], begin["id"]), ([], False, part["id"]))
        self.assertEqual(begin["query"], part["query"])
        self.assertTrue(part["done"])
        self.assertEqual(part["query"], {"search": ["data analyst"], "location": ["Manchester"]})
        self.assertEqual({job["site"] for job in part["jobs"]}, {"indeed", "linkedin"})
        self.assertRegex(part["id"], r"^[0-9a-f]{32}$")

    def test_runs_title_lists_each_in_its_own_places_and_labels_the_jobs(self):
        lists_search = {
            **{key: value for key, value in SAVED_SEARCH.items() if key not in ("search", "location")},
            "searches": [
                {"term": "data analyst", "location": "Manchester", "list": "Data roles"},
                {"term": "BI analyst", "location": "Manchester", "list": "Data roles"},
                {"term": "operations analyst", "location": "Leeds", "list": "Operations"},
                # The same search in two lists runs once, and its jobs carry both names.
                {"term": "Data Analyst", "location": "manchester", "list": "Operations"},
            ],
            "batch": {"index": 1, "count": 3},
        }
        app = FakeJobScratch(lists_search)
        jobspy = FakeJobSpy()
        scheduled.run(CONFIG, jobspy, upload_call=app)
        self.assertEqual([term for _, term in jobspy.calls], ["data analyst", "BI analyst", "operations analyst"])
        begin, part = app.parts
        self.assertEqual(begin["query"]["lists"], ["Data roles", "Operations"])
        self.assertEqual(part["batch"], {"index": 1, "count": 3})
        self.assertEqual(part["query"]["lists"], ["Data roles", "Operations"])
        lists = {job["title"]: job["lists"] for job in part["jobs"]}
        self.assertEqual(lists["data analyst"], ["Data roles", "Operations"])
        self.assertEqual(lists["operations analyst"], ["Operations"])

    def test_a_bad_saved_search_stops_with_a_reason(self):
        app = FakeJobScratch({**SAVED_SEARCH, "sites": ["myspace"]})
        with self.assertRaisesRegex(scheduled.RunError, "can't run"):
            scheduled.run(CONFIG, FakeJobSpy(), upload_call=app)
        self.assertEqual(app.parts, [])

    def test_many_jobs_go_up_in_parts_with_one_run_id(self):
        app = FakeJobScratch()
        document = {"query": {"search": ["a"], "location": []}, "jobs": [{"title": str(i)} for i in range(1100)]}
        uploader = scheduled.Uploader(CONFIG, "2026-10-27T07:00:00+00:00", None, app)
        self.assertEqual(uploader.finish(document, []), 1100)
        self.assertEqual([part["done"] for part in app.parts], [False, False, True])
        self.assertEqual(len({part["id"] for part in app.parts}), 1)

    def test_jobs_are_sent_during_the_run_once_each(self):
        app = FakeJobScratch()
        now = [0.0]
        uploader = scheduled.Uploader(CONFIG, "2026-10-27T07:00:00+00:00", None, app, clock=lambda: now[0])
        query = {"search": ["a"], "location": []}
        rows = [{"job_url": f"https://x.example/{i}", "title": str(i)} for i in range(10)]
        # Too soon, and too few to send early.
        uploader.maybe_send({"query": query, "jobs": rows[:3]})
        self.assertEqual(app.parts, [])
        now[0] = 200
        uploader.maybe_send({"query": query, "jobs": rows[:3]})
        self.assertEqual([len(part["jobs"]) for part in app.parts], [3])
        self.assertFalse(app.parts[0]["done"])
        # A job found again by another title list goes up again, with both lists.
        rows[0] = {**rows[0], "lists": ["Data roles", "Operations"]}
        now[0] = 400
        uploader.maybe_send({"query": query, "jobs": rows[:6]})
        self.assertEqual([row["title"] for row in app.parts[1]["jobs"]], ["0", "3", "4", "5"])
        uploader.finish({"query": query, "jobs": rows}, ["LinkedIn: x"])
        last = app.parts[-1]
        self.assertTrue(last["done"])
        self.assertEqual([row["title"] for row in last["jobs"]], ["6", "7", "8", "9"])
        self.assertEqual(last["failed"], ["LinkedIn: x"])

    def test_a_failed_send_during_the_run_doesnt_stop_it(self):
        def flaky(config, path, body=None):
            raise scheduled.RunError("offline")

        uploader = scheduled.Uploader(CONFIG, "2026-10-27T07:00:00+00:00", None, flaky, clock=lambda: 1000)
        rows = [{"job_url": "https://x.example/1"}]
        uploader.maybe_send({"query": {}, "jobs": rows})  # Logged, not raised.
        self.assertEqual(uploader.unsent({"jobs": rows}), rows)


class Call(unittest.TestCase):
    def test_retries_server_errors_but_not_a_wrong_token(self):
        attempts = []

        def opener(status):
            def open_(request, timeout):
                attempts.append(request.get_header("Authorization"))
                raise urllib.error.HTTPError(request.full_url, status, "", {}, io.BytesIO(json.dumps({"error": f"no ({status})"}).encode()))

            return open_

        with self.assertRaisesRegex(scheduled.RunError, r"no \(502\)"):
            scheduled.call(CONFIG, "/api/helper/searches", opener=opener(502), sleep=lambda s: None)
        self.assertEqual(len(attempts), 3)
        self.assertEqual(attempts[0], "Bearer " + "t" * 32)
        attempts.clear()
        with self.assertRaisesRegex(scheduled.RunError, r"no \(401\)"):
            scheduled.call(CONFIG, "/api/helper/searches", opener=opener(401), sleep=lambda s: None)
        self.assertEqual(len(attempts), 1)


if __name__ == "__main__":
    unittest.main()


class LinkedInPace(unittest.TestCase):
    def test_linkedin_searches_are_never_closer_than_ten_minutes(self):
        for asked, used in [(0, 10), (2, 10), (5, 10), (10, 10), (15, 15), (None, 10)]:
            options = helper.search_options({**SAVED_SEARCH, "linkedinPace": asked})
            self.assertEqual(options.linkedin_pace, used, f"asked for {asked}")


class SerpApiPlan(unittest.TestCase):
    def test_the_apps_plan_is_read_case_blind_and_unknown_sites_left_out(self):
        options = helper.search_options(
            {**SAVED_SEARCH, "apiSites": ["google_jobs"], "apiPlan": {"google_jobs": [["Data Analyst", "Manchester"]], "new_site": []}}
        )
        self.assertEqual(options.api_plan, {"google_jobs": {("data analyst", "manchester")}})
        self.assertEqual(helper.search_options(SAVED_SEARCH).api_plan, {})
        with self.assertRaises(helper.BadRequest):
            helper.search_options({**SAVED_SEARCH, "apiPlan": {"google_jobs": ["Data Analyst"]}})


class Preparing(unittest.TestCase):
    def preparer(self, answers):
        app = FakeJobScratch(prepare=answers)
        logged = []
        preparer = scheduled.Preparer(CONFIG, "run-1234567890", app, log=logged.append, sleep=lambda seconds: None)
        return preparer, app, logged

    def test_keeps_asking_until_its_done_and_logs_the_summary(self):
        preparer, app, logged = self.preparer(
            [{"state": "working"}, {"state": "working"}, {"state": "done", "message": "214 jobs found, 48 matched"}]
        )
        preparer.searching_done.set()
        preparer.loop()
        self.assertEqual(len(app.prepared), 3)
        self.assertEqual(app.prepared[0], {"id": "run-1234567890"})
        self.assertEqual(preparer.result["state"], "done")
        self.assertIn("Prepared: 214 jobs found, 48 matched", logged)

    def test_waits_while_the_run_is_still_searching(self):
        preparer, app, _ = self.preparer([{"state": "idle"}, {"state": "done"}])
        waits = []
        preparer.searching_done.wait = lambda seconds: waits.append(seconds)
        preparer.loop()
        self.assertEqual(waits, [scheduled.Preparer.IDLE_SECONDS])
        self.assertEqual(len(app.prepared), 2)

    def test_waits_as_long_as_its_told_while_a_batch_of_matches_is_out(self):
        preparer, app, _ = self.preparer([{"state": "waiting", "wait": 60}] * 50 + [{"state": "done"}])
        slept = []
        preparer.sleep = slept.append
        preparer.searching_done.set()
        preparer.loop()
        # Past the waits it allows otherwise: a batch can take a while.
        self.assertEqual(len(app.prepared), 51)
        self.assertEqual(slept, [60] * 50)

    def test_an_older_jobscratch_without_it_is_skipped(self):
        preparer, app, logged = self.preparer([scheduled.RunError("Not found", 404)])
        preparer.loop()
        self.assertEqual(len(app.prepared), 1)
        self.assertIn("update it", logged[0])

    def test_errors_while_the_internet_is_down_dont_count(self):
        app = FakeJobScratch(prepare=[scheduled.RunError("Couldn't reach JobScratch")] * 8 + [{"state": "done", "message": "ok"}])
        checks = iter([False, True] * 8)
        preparer = scheduled.Preparer(
            CONFIG, "run-1234567890", app, log=lambda message: None, sleep=lambda seconds: None, online=lambda: next(checks)
        )
        preparer.loop()
        self.assertEqual(preparer.result, {"state": "done", "message": "ok"})

    def test_gives_up_after_errors_in_a_row(self):
        preparer, app, logged = self.preparer([scheduled.RunError("JobScratch answered 502", 502)])
        preparer.searching_done.set()
        preparer.loop()
        self.assertEqual(len(app.prepared), scheduled.Preparer.MAX_ERRORS)
        self.assertIn("Stopped matching", logged[-1])

    def test_stops_waiting_once_the_run_is_over_if_nothing_comes(self):
        preparer, app, logged = self.preparer([{"state": "idle", "message": "Waiting for the run's jobs."}])
        preparer.searching_done.set()
        preparer.loop()
        self.assertEqual(len(app.prepared), scheduled.Preparer.MAX_WAITS_AFTER + 1)
        self.assertIn("Stopped waiting", logged[-1])

    def test_the_run_asks_for_its_own_jobs_to_be_prepared(self):
        app = FakeJobScratch(prepare=[{"state": "done", "message": "ok"}])
        scheduled.run(CONFIG, FakeJobSpy(), upload_call=app)
        self.assertTrue(app.prepared)
        self.assertEqual({body["id"] for body in app.prepared}, {app.parts[0]["id"]})


class DroppedConnection(unittest.TestCase):
    def test_the_last_jobs_wait_for_the_connection_to_come_back(self):
        sent = []
        checks = iter([False, False, True])

        def upload(config, path, body):
            if not sent:
                sent.append("offline")
                raise scheduled.RunError("Couldn't reach JobScratch")
            sent.append(body["done"])
            return {"count": 1}

        uploader = scheduled.Uploader(CONFIG, "now", None, upload, online=lambda: next(checks), sleep=lambda seconds: None)
        scheduled.print = lambda *args, **kwargs: None
        try:
            total = uploader.finish({"query": {}, "jobs": [{"job_url": "https://x.example/1"}]}, [])
        finally:
            del scheduled.print
        self.assertEqual(total, 1)
        self.assertEqual(sent, ["offline", True])

    def test_a_refused_upload_isnt_retried(self):
        def upload(config, path, body):
            raise scheduled.RunError("Wrong token", 401)

        uploader = scheduled.Uploader(CONFIG, "now", None, upload, online=lambda: False)
        with self.assertRaises(scheduled.RunError):
            uploader.finish({"query": {}, "jobs": []}, [])


class WaitForNetworkTest(unittest.TestCase):
    def setUp(self):
        self.now = 0.0
        self.logged = []

    def clock(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds

    def test_starts_straight_away_when_online(self):
        scheduled.wait_for_network("https://jobscratch.vercel.app", resolve=lambda host, port: [], sleep=self.sleep, clock=self.clock, log=self.logged.append)
        self.assertEqual(self.now, 0)
        self.assertEqual(self.logged, [])

    def test_waits_for_the_connection_after_waking(self):
        tries = []

        def resolve(host, port):
            tries.append(host)
            if len(tries) < 4:
                raise OSError(11001, "getaddrinfo failed")
            return []

        scheduled.wait_for_network("https://jobscratch.vercel.app", resolve=resolve, sleep=self.sleep, clock=self.clock, log=self.logged.append)
        self.assertEqual(tries[0], "jobscratch.vercel.app")
        self.assertEqual(len(tries), 4)
        self.assertEqual(self.now, 3 * scheduled.NETWORK_CHECK_SECONDS)
        self.assertIn("waiting for the connection", self.logged[0])
        self.assertIn("Online after 60 seconds", self.logged[-1])

    def test_gives_up_after_ten_minutes_offline(self):
        def offline(host, port):
            raise OSError(11001, "getaddrinfo failed")

        with self.assertRaises(scheduled.RunError) as raised:
            scheduled.wait_for_network("https://jobscratch.vercel.app", resolve=offline, sleep=self.sleep, clock=self.clock, log=self.logged.append)
        self.assertIn("Still offline after 10 minutes", str(raised.exception))
        self.assertGreaterEqual(self.now, scheduled.NETWORK_WAIT_SECONDS)
