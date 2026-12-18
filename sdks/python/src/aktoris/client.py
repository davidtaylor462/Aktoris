from __future__ import annotations

import json
import time
from typing import Any, Iterator, Mapping, Sequence, TypeVar
from urllib.parse import quote

import httpx
from pydantic import TypeAdapter, ValidationError

from .errors import AktorisError
from .models import (
    TERMINAL_STATUSES,
    AgentRegistration,
    AgentSpec,
    Approval,
    PolicyRule,
    Run,
    RunEvent,
    RunWithSteps,
    Schedule,
    ScheduleSpec,
    Thread,
)

T = TypeVar("T")
_event_adapter: TypeAdapter[Any] = TypeAdapter(RunEvent)


def _enc(value: str) -> str:
    return quote(value, safe="")


def _as_model(model_cls: type[Any], value: Any) -> Any:
    return value if isinstance(value, model_cls) else model_cls.model_validate(value)


class Aktoris:
    """Synchronous client for the Aktoris HTTP API."""

    def __init__(
        self,
        base_url: str,
        *,
        headers: Mapping[str, str] | None = None,
        timeout: float = 30.0,
        client: httpx.Client | None = None,
    ) -> None:
        self._base = base_url.rstrip("/")
        self._http = client or httpx.Client(timeout=timeout)
        self._owns_client = client is None
        self._headers = dict(headers or {})
        self.agents = _Agents(self)
        self.runs = _Runs(self)
        self.threads = _Threads(self)
        self.approvals = _Approvals(self)
        self.policies = _Policies(self)
        self.schedules = _Schedules(self)

    def close(self) -> None:
        if self._owns_client:
            self._http.close()

    def __enter__(self) -> "Aktoris":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    # ------------------------------------------------------------------ transport

    def _request(self, method: str, path: str, body: Any = None, *, stream: bool = False) -> httpx.Response:
        url = f"{self._base}{path}"
        kwargs: dict[str, Any] = {"headers": self._headers}
        if body is not None:
            kwargs["json"] = body
        try:
            if stream:
                request = self._http.build_request(method, url, **kwargs)
                response = self._http.send(request, stream=True)
            else:
                response = self._http.request(method, url, **kwargs)
        except httpx.HTTPError as exc:
            raise AktorisError(f"cannot connect to server at {self._base}: {exc}") from exc
        if response.status_code >= 400:
            response.read()
            text = response.text
            try:
                parsed: Any = response.json()
            except ValueError:
                parsed = text
            detail = parsed.get("error") if isinstance(parsed, dict) and "error" in parsed else text
            response.close()
            raise AktorisError(
                f"{method} {path} failed (HTTP {response.status_code}): {detail}",
                status=response.status_code,
                body=parsed,
            )
        return response

    def _json(self, method: str, path: str, body: Any = None) -> Any:
        response = self._request(method, path, body)
        try:
            return response.json()
        except ValueError as exc:
            raise AktorisError(f"{method} {path}: response was not JSON", status=response.status_code) from exc

    def _parse(self, model_cls: type[Any], data: Any, what: str) -> Any:
        try:
            return model_cls.model_validate(data)
        except ValidationError as exc:
            raise AktorisError(f"unexpected {what} response from server: {exc}") from exc


class _Agents:
    def __init__(self, c: Aktoris) -> None:
        self._c = c

    def register(self, spec: AgentSpec | Mapping[str, Any]) -> AgentRegistration:
        body = _as_model(AgentSpec, spec).to_wire()
        return self._c._parse(AgentRegistration, self._c._json("POST", "/v1/agents", body), "agent")

    def list(self) -> list[AgentSpec]:
        return [self._c._parse(AgentSpec, a, "agent") for a in self._c._json("GET", "/v1/agents")]


class _Runs:
    def __init__(self, c: Aktoris) -> None:
        self._c = c

    def create(self, *, agent: str | AgentSpec | Mapping[str, Any], input: str, thread_id: str | None = None) -> str:
        """Enqueues a run and returns its id. `agent` is a registered slug or an inline spec."""
        body: dict[str, Any] = {
            "agent": agent if isinstance(agent, str) else _as_model(AgentSpec, agent).to_wire(),
            "input": input,
        }
        if thread_id is not None:
            body["threadId"] = thread_id
        return str(self._c._json("POST", "/v1/runs", body)["id"])

    def get(self, run_id: str) -> RunWithSteps:
        return self._c._parse(RunWithSteps, self._c._json("GET", f"/v1/runs/{_enc(run_id)}"), "run")

    def wait(self, run_id: str, *, timeout: float = 60.0, poll_interval: float = 0.25) -> RunWithSteps:
        """Polls until the run is terminal. A run waiting for approval keeps waiting until `timeout`."""
        deadline = time.monotonic() + timeout
        while True:
            run = self.get(run_id)
            if run.status in TERMINAL_STATUSES:
                return run
            if time.monotonic() >= deadline:
                raise AktorisError(f"timed out waiting for run {run_id} (status: {run.status})")
            time.sleep(poll_interval)

    def run(
        self,
        *,
        agent: str | AgentSpec | Mapping[str, Any],
        input: str,
        thread_id: str | None = None,
        timeout: float = 60.0,
    ) -> RunWithSteps:
        """create() + wait()."""
        return self.wait(self.create(agent=agent, input=input, thread_id=thread_id), timeout=timeout)

    def stream(self, run_id: str) -> Iterator[Any]:
        """Yields typed events (replayed steps, then live) until the run finishes."""
        response = self._c._request("GET", f"/v1/runs/{_enc(run_id)}/stream", stream=True)
        try:
            data_lines: list[str] = []
            for line in response.iter_lines():
                if line.startswith("data: "):
                    data_lines.append(line[6:])
                elif line == "" and data_lines:
                    payload = "\n".join(data_lines)
                    data_lines = []
                    try:
                        yield _event_adapter.validate_python(json.loads(payload))
                    except (ValueError, ValidationError) as exc:
                        raise AktorisError(f"malformed event from server: {exc}") from exc
        finally:
            response.close()


class _Threads:
    def __init__(self, c: Aktoris) -> None:
        self._c = c

    def get(self, thread_id: str) -> Thread:
        return self._c._parse(Thread, self._c._json("GET", f"/v1/threads/{_enc(thread_id)}"), "thread")


class _Approvals:
    def __init__(self, c: Aktoris) -> None:
        self._c = c

    def list(self, status: str | None = None) -> list[Approval]:
        path = "/v1/approvals" + (f"?status={_enc(status)}" if status else "")
        return [self._c._parse(Approval, a, "approval") for a in self._c._json("GET", path)]

    def approve(self, approval_id: str, decided_by: str = "sdk") -> Approval:
        data = self._c._json("POST", f"/v1/approvals/{_enc(approval_id)}/approve", {"decidedBy": decided_by})
        return self._c._parse(Approval, data, "approval")

    def reject(self, approval_id: str, decided_by: str = "sdk") -> Approval:
        data = self._c._json("POST", f"/v1/approvals/{_enc(approval_id)}/reject", {"decidedBy": decided_by})
        return self._c._parse(Approval, data, "approval")


class _Policies:
    def __init__(self, c: Aktoris) -> None:
        self._c = c

    def put(self, policy_id: str, rules: Sequence[PolicyRule | Mapping[str, Any]]) -> None:
        body = {"rules": [_as_model(PolicyRule, r).to_wire() for r in rules]}
        self._c._request("PUT", f"/v1/policies/{_enc(policy_id)}", body)


class _Schedules:
    def __init__(self, c: Aktoris) -> None:
        self._c = c

    def put(self, schedule_id: str, spec: ScheduleSpec | Mapping[str, Any]) -> Schedule:
        body = _as_model(ScheduleSpec, spec).to_wire()
        return self._c._parse(Schedule, self._c._json("PUT", f"/v1/schedules/{_enc(schedule_id)}", body), "schedule")

    def list(self) -> list[Schedule]:
        return [self._c._parse(Schedule, s, "schedule") for s in self._c._json("GET", "/v1/schedules")]

    def delete(self, schedule_id: str) -> None:
        self._c._request("DELETE", f"/v1/schedules/{_enc(schedule_id)}")
