import unittest
from datetime import date, datetime
from unittest.mock import patch

from scripts.watchdog import (
    TZ, build_monitor_alert, choose_action, created_window, validated_run_list,
    watchdog_window_open,
)


TODAY = date(2026, 11, 17)


def run(run_id, *, status="completed", conclusion="success", name="Daily signals",
        created="2026-11-17T13:15:00Z", attempt=1):
    return {
        "id": run_id,
        "status": status,
        "conclusion": conclusion,
        "name": name,
        "created_at": created,
        "run_attempt": attempt,
        "html_url": f"https://github.com/example/runs/{run_id}",
    }


class WatchdogDecisionTests(unittest.TestCase):
    def test_build_queued_monitor_alert_without_run_link(self):
        message = build_monitor_alert(
            "queued_timeout", "closing-signals", "queued",
            alert_key="closing-signals:2026-11-17:queued_timeout",
        )
        self.assertIn("قائمة الانتظار", message)
        self.assertIn("لا يتضمن توصيات أو أوامر تداول", message)

    def test_build_completed_failure_monitor_alert_with_valid_run_link(self):
        message = build_monitor_alert(
            "completed_failure", "morning-review", "completed", "failure", "12345",
            "https://github.com/alameerpost-bit/saudiagent/actions/runs/12345",
        )
        self.assertIn("اكتمل التشغيل دون نجاح", message)
        self.assertIn("https://github.com/alameerpost-bit/saudiagent/actions/runs/12345", message)

    def test_reject_untrusted_monitor_run_url(self):
        with self.assertRaises(RuntimeError):
            build_monitor_alert(
                "completed_failure", "morning-review", "completed", "failure", "12345",
                "https://example.invalid/alameerpost-bit/saudiagent/actions/runs/12345",
            )

    def test_reject_success_conclusion_for_failure_alert(self):
        with self.assertRaises(RuntimeError):
            build_monitor_alert("completed_failure", "closing-signals", "completed", "success")

    def test_watchdog_waits_until_same_day_recovery_time(self):
        early = datetime(2026, 11, 17, 16, 29, tzinfo=TZ)
        due = datetime(2026, 11, 17, 16, 30, tzinfo=TZ)
        self.assertFalse(watchdog_window_open(early))
        self.assertTrue(watchdog_window_open(due))

    def test_morning_watchdog_opens_at_1045(self):
        early = datetime(2026, 11, 17, 10, 44, tzinfo=TZ)
        due = datetime(2026, 11, 17, 10, 45, tzinfo=TZ)
        with patch("scripts.watchdog.WORKFLOW", "morning-review.yml"):
            self.assertFalse(watchdog_window_open(early))
            self.assertTrue(watchdog_window_open(due))

    def test_watchdog_refuses_delayed_invocation_after_midnight(self):
        after_midnight = datetime(2026, 11, 18, 0, 5, tzinfo=TZ)
        self.assertFalse(watchdog_window_open(after_midnight))

    def test_api_created_filter_is_scoped_to_riyadh_calendar_day(self):
        self.assertEqual(
            created_window(TODAY),
            "2026-11-17T00:00:00+03:00..2026-11-18T00:00:00+03:00",
        )

    def test_accept_complete_run_list(self):
        runs = [run(1)]
        self.assertEqual(validated_run_list({"total_count": 1, "workflow_runs": runs}), runs)

    def test_refuse_incomplete_run_list_before_recovery(self):
        with self.assertRaises(RuntimeError):
            validated_run_list({"total_count": 101, "workflow_runs": [run(1)]})

    def test_refuse_full_page_when_completeness_cannot_be_established(self):
        with self.assertRaises(RuntimeError):
            validated_run_list({"total_count": 100, "workflow_runs": [run(i) for i in range(100)]})

    def test_dispatch_when_no_run_exists(self):
        self.assertEqual(choose_action([], TODAY)[0], "dispatch_fallback")

    def test_wait_while_scheduled_run_is_active(self):
        self.assertEqual(
            choose_action([run(1, status="in_progress", conclusion=None)], TODAY)[0],
            "wait",
        )

    def test_do_not_dispatch_after_success(self):
        self.assertEqual(choose_action([run(1)], TODAY)[0], "done")

    def test_retry_failed_jobs_once(self):
        self.assertEqual(
            choose_action([run(1, conclusion="failure", attempt=1)], TODAY)[0],
            "retry_failed_jobs",
        )

    def test_alert_after_retry_was_already_used(self):
        self.assertEqual(
            choose_action([run(1, conclusion="failure", attempt=2)], TODAY)[0],
            "alert_failed",
        )

    def test_fallback_is_not_dispatched_twice(self):
        fallback = run(2, status="in_progress", conclusion=None,
                       name="Daily signals watchdog-fallback")
        self.assertEqual(choose_action([fallback], TODAY)[0], "wait_fallback")

    def test_old_run_does_not_suppress_today_fallback(self):
        yesterday = run(1, created="2026-11-16T13:15:00Z")
        self.assertEqual(choose_action([yesterday], TODAY)[0], "dispatch_fallback")


if __name__ == "__main__":
    unittest.main()
