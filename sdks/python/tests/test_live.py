"""Runs against a real Aktoris server. Skipped unless AKTORIS_URL is set (see the repo README / smoke script)."""
from __future__ import annotations

import os

import pytest

from aktoris import Aktoris

URL = os.environ.get("AKTORIS_URL")
pytestmark = pytest.mark.skipif(not URL, reason="AKTORIS_URL not set")


def test_register_run_stream_and_schedule_against_a_live_server():
    assert URL
    with Aktoris(URL) as client:
        client.agents.register({
            "slug": "py-live", "version": 1,
            "model": {"provider": "openai", "model": "x"}, "system_prompt": "be brief",
        })
        run = client.runs.run(agent="py-live", input="hello", thread_id="py-thread", timeout=15)
        assert run.status == "completed"
        assert run.output_text
        events = [e.type for e in client.runs.stream(run.id)]
        assert events[-1] == "run_completed"
        assert client.threads.get("py-thread").runs[0].id == run.id
        sched = client.schedules.put("py-sched", {"agent": "py-live", "input": "tick", "cron": "*/5 * * * *"})
        assert sched.next_run_at
        client.schedules.delete("py-sched")
