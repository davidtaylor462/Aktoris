from __future__ import annotations

import json
from typing import Any, Callable

import httpx
import pytest

from aktoris import Aktoris, AktorisError, AgentSpec, ModelConfig

RUN: dict[str, Any] = {
    "id": "r1", "agentId": "a1", "parentRunId": None, "parentStepKey": None, "threadId": None,
    "status": "completed", "input": "hi", "output": {"text": "hello"}, "error": None,
    "costUsd": 0.5, "tokensIn": 3, "tokensOut": 4, "startedAt": "t0", "endedAt": "t1",
}
STEP = {
    "id": "s1", "runId": "r1", "seq": 0, "type": "llm_call", "idempotencyKey": "r1:0:llm_call",
    "input": {}, "output": {"text": "hello"}, "status": "completed", "latencyMs": 5, "costUsd": 0.5,
    "createdAt": "t0",
}
APPROVAL = {
    "id": "ap1", "runId": "r1", "stepId": "s1", "toolName": "fs.write", "args": {"p": "/x"}, "reason": "hold",
    "status": "approved", "decidedBy": "alice", "decidedAt": "t", "createdAt": "t0",
}


def make(handler: Callable[[httpx.Request], httpx.Response]) -> tuple[Aktoris, list[httpx.Request]]:
    seen: list[httpx.Request] = []

    def record(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return handler(request)

    return Aktoris("http://srv/", client=httpx.Client(transport=httpx.MockTransport(record))), seen


def body(request: httpx.Request) -> Any:
    return json.loads(request.content)


def test_register_sends_camel_case_wire_format_and_defaults():
    client, seen = make(lambda r: httpx.Response(201, json={"id": "a1", "slug": "helper", "version": 1}))
    spec = AgentSpec(slug="helper", version=1, model=ModelConfig(provider="mock", model="m"), system_prompt="be nice")
    reg = client.agents.register(spec)
    assert (reg.slug, reg.version) == ("helper", 1)
    assert seen[0].url == "http://srv/v1/agents"  # trailing slash in base_url is tolerated
    assert body(seen[0]) == {
        "slug": "helper", "version": 1, "model": {"provider": "mock", "model": "m"},
        "systemPrompt": "be nice", "allowedTools": [],
    }


def test_register_accepts_a_plain_dict_with_either_naming():
    client, seen = make(lambda r: httpx.Response(201, json={"id": "a", "slug": "x", "version": 1}))
    client.agents.register({"slug": "x", "version": 1, "model": {"provider": "p", "model": "m"}, "system_prompt": "s", "allowed_tools": ["fs.*"]})
    assert body(seen[0])["allowedTools"] == ["fs.*"]
    assert body(seen[0])["systemPrompt"] == "s"


def test_create_by_slug_and_thread_then_get_parses_run_and_steps():
    def handler(r: httpx.Request) -> httpx.Response:
        if r.method == "POST":
            return httpx.Response(202, json={"id": "r1"})
        return httpx.Response(200, json={**RUN, "steps": [STEP]})

    client, seen = make(handler)
    run_id = client.runs.create(agent="helper", input="hi", thread_id="T")
    assert run_id == "r1"
    assert body(seen[0]) == {"agent": "helper", "input": "hi", "threadId": "T"}
    run = client.runs.get(run_id)
    assert run.status == "completed"
    assert run.output_text == "hello"
    assert run.cost_usd == 0.5 and run.tokens_in == 3
    assert run.steps[0].idempotency_key == "r1:0:llm_call"


def test_create_inline_spec_is_serialised():
    client, seen = make(lambda r: httpx.Response(202, json={"id": "r1"}))
    client.runs.create(agent={"slug": "x", "version": 1, "model": {"provider": "p", "model": "m"}, "system_prompt": "s"}, input="go")
    assert body(seen[0])["agent"]["systemPrompt"] == "s"


def test_wait_polls_until_terminal():
    states = iter(["queued", "running", "completed"])
    client, seen = make(lambda r: httpx.Response(200, json={**RUN, "status": next(states), "steps": []}))
    run = client.runs.wait("r1", poll_interval=0.001)
    assert run.status == "completed"
    assert len(seen) == 3


def test_wait_times_out_while_waiting_for_approval():
    client, _ = make(lambda r: httpx.Response(200, json={**RUN, "status": "waiting_approval", "steps": []}))
    with pytest.raises(AktorisError, match="timed out"):
        client.runs.wait("r1", timeout=0.05, poll_interval=0.01)


def test_run_shortcut_creates_then_waits():
    def handler(r: httpx.Request) -> httpx.Response:
        return httpx.Response(202, json={"id": "r1"}) if r.method == "POST" else httpx.Response(200, json={**RUN, "steps": []})

    client, _ = make(handler)
    assert client.runs.run(agent="helper", input="x").output_text == "hello"


def test_stream_yields_typed_events_in_order():
    sse = (
        f"event: step_completed\ndata: {json.dumps({'type': 'step_completed', 'runId': 'r1', 'step': STEP})}\n\n"
        f"event: approval_requested\ndata: {json.dumps({'type': 'approval_requested', 'runId': 'r1', 'approval': {**APPROVAL, 'status': 'pending'}})}\n\n"
        f"event: run_completed\ndata: {json.dumps({'type': 'run_completed', 'runId': 'r1', 'run': RUN})}\n\n"
    )
    client, _ = make(lambda r: httpx.Response(200, headers={"content-type": "text/event-stream"}, text=sse))
    events = list(client.runs.stream("r1"))
    assert [e.type for e in events] == ["step_completed", "approval_requested", "run_completed"]
    assert events[0].step.output == {"text": "hello"}
    assert events[1].approval.tool_name == "fs.write"
    assert events[2].run.status == "completed"


def test_stream_rejects_malformed_events():
    client, _ = make(lambda r: httpx.Response(200, text='data: {"type": "nope"}\n\n'))
    with pytest.raises(AktorisError, match="malformed event"):
        list(client.runs.stream("r1"))


def test_approvals_list_approve_reject():
    def handler(r: httpx.Request) -> httpx.Response:
        if r.method == "GET":
            return httpx.Response(200, json=[{**APPROVAL, "status": "pending"}])
        return httpx.Response(200, json=APPROVAL)

    client, seen = make(handler)
    pending = client.approvals.list("pending")
    assert pending[0].status == "pending" and str(seen[0].url).endswith("/v1/approvals?status=pending")
    approved = client.approvals.approve("ap1", "alice")
    assert approved.decided_by == "alice"
    assert str(seen[1].url).endswith("/v1/approvals/ap1/approve") and body(seen[1]) == {"decidedBy": "alice"}
    client.approvals.reject("ap1")
    assert body(seen[2]) == {"decidedBy": "sdk"}


def test_policies_put_serialises_rules():
    client, seen = make(lambda r: httpx.Response(204))
    client.policies.put("p", [{"id": "h", "name": "h", "match": {"tool": "fs.write", "risk_tier": "high"}, "action": "hold"}])
    assert seen[0].method == "PUT"
    assert body(seen[0]) == {"rules": [{"id": "h", "name": "h", "match": {"tool": "fs.write", "riskTier": "high"}, "action": "hold"}]}


def test_schedules_crud():
    sched = {"id": "s", "agent": "a", "input": "x", "cron": "0 2 * * *", "enabled": True, "nextRunAt": "n", "lastRunAt": None, "lastRunId": None}

    def handler(r: httpx.Request) -> httpx.Response:
        if r.method == "DELETE":
            return httpx.Response(204)
        return httpx.Response(200, json=[sched] if r.method == "GET" else sched)

    client, seen = make(handler)
    s = client.schedules.put("s", {"agent": "a", "input": "x", "cron": "0 2 * * *"})
    assert s.next_run_at == "n"
    assert body(seen[0]) == {"agent": "a", "input": "x", "cron": "0 2 * * *", "enabled": True}
    assert client.schedules.list()[0].id == "s"
    client.schedules.delete("s")
    assert seen[-1].method == "DELETE"


def test_thread_get():
    client, _ = make(lambda r: httpx.Response(200, json={"id": "T", "runs": [RUN]}))
    assert client.threads.get("T").runs[0].id == "r1"


def test_http_errors_carry_status_and_body():
    client, _ = make(lambda r: httpx.Response(404, json={"error": "unknown_agent", "agent": "ghost"}))
    with pytest.raises(AktorisError) as info:
        client.runs.create(agent="ghost", input="x")
    assert info.value.status == 404
    assert info.value.body == {"error": "unknown_agent", "agent": "ghost"}
    assert "unknown_agent" in str(info.value)


def test_errors_on_a_streaming_request_are_raised_not_iterated():
    client, _ = make(lambda r: httpx.Response(404, json={"error": "not_found"}))
    with pytest.raises(AktorisError) as info:
        list(client.runs.stream("nope"))
    assert info.value.status == 404


def test_connection_failures_are_wrapped():
    def boom(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused")

    client = Aktoris("http://srv", client=httpx.Client(transport=httpx.MockTransport(boom)))
    with pytest.raises(AktorisError, match="cannot connect to server at http://srv"):
        client.agents.list()


def test_unexpected_response_shape_is_an_sdk_error_not_a_pydantic_error():
    client, _ = make(lambda r: httpx.Response(200, json={"id": "r1"}))
    with pytest.raises(AktorisError, match="unexpected run response"):
        client.runs.get("r1")


def test_ids_are_url_encoded():
    client, seen = make(lambda r: httpx.Response(200, json={**RUN, "steps": []}))
    client.runs.get("a/b c")
    assert seen[0].url.raw_path == b"/v1/runs/a%2Fb%20c"
