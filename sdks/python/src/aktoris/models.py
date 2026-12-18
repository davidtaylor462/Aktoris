from __future__ import annotations

from typing import Annotated, Any, Literal, Union

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel


class _Model(BaseModel):
    """Wire format is camelCase JSON; Python attributes are snake_case."""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="ignore")

    def to_wire(self) -> dict[str, Any]:
        return self.model_dump(by_alias=True, exclude_none=True, mode="json")


class ModelConfig(_Model):
    provider: str
    model: str
    max_tokens: int | None = None


class Budget(_Model):
    max_usd: float | None = None
    max_tokens: int | None = None
    max_turns: int | None = None


class AgentSpec(_Model):
    slug: str
    version: int
    model: ModelConfig
    system_prompt: str
    allowed_tools: list[str] = Field(default_factory=list)
    budget: Budget | None = None
    policy_id: str | None = None
    handoffs: list[str] | None = None


class PolicyMatch(_Model):
    tool: str | None = None
    args_pattern: str | None = None
    egress_domain: str | None = None
    max_cumulative_usd: float | None = None
    risk_tier: Literal["low", "medium", "high"] | None = None


class PolicyRule(_Model):
    id: str
    name: str
    match: PolicyMatch = Field(default_factory=PolicyMatch)
    action: Literal["allow", "deny", "hold", "redact"]


RunStatus = Literal[
    "queued", "running", "waiting_approval", "completed", "failed", "cancelled", "budget_exceeded"
]
TERMINAL_STATUSES = frozenset({"completed", "failed", "cancelled", "budget_exceeded"})


class RunStep(_Model):
    id: str
    run_id: str
    seq: int
    type: Literal["llm_call", "tool_call", "policy_check", "approval_gate", "handoff", "memory_op"]
    idempotency_key: str
    input: Any = None
    output: Any = None
    status: Literal["pending", "running", "completed", "failed"]
    latency_ms: int | None = None
    cost_usd: float = 0
    created_at: str


class Run(_Model):
    id: str
    agent_id: str
    parent_run_id: str | None = None
    parent_step_key: str | None = None
    thread_id: str | None = None
    status: RunStatus
    input: Any = None
    output: Any = None
    error: str | None = None
    cost_usd: float = 0
    tokens_in: int = 0
    tokens_out: int = 0
    started_at: str | None = None
    ended_at: str | None = None

    @property
    def output_text(self) -> str | None:
        """The final answer text of a completed run, if any."""
        if isinstance(self.output, dict):
            text = self.output.get("text")
            return text if isinstance(text, str) else None
        return None


class RunWithSteps(Run):
    steps: list[RunStep] = Field(default_factory=list)


class Thread(_Model):
    id: str
    runs: list[Run]


class Approval(_Model):
    id: str
    run_id: str
    step_id: str
    tool_name: str
    args: Any = None
    reason: str | None = None
    status: Literal["pending", "approved", "rejected", "expired"]
    decided_by: str | None = None
    decided_at: str | None = None
    created_at: str


class ScheduleSpec(_Model):
    agent: str
    input: str
    cron: str
    enabled: bool = True
    thread_id: str | None = None


class Schedule(ScheduleSpec):
    id: str
    next_run_at: str | None = None
    last_run_at: str | None = None
    last_run_id: str | None = None


class AgentRegistration(_Model):
    id: str
    slug: str
    version: int


class StepStarted(_Model):
    type: Literal["step_started"]
    run_id: str
    step: RunStep


class StepCompleted(_Model):
    type: Literal["step_completed"]
    run_id: str
    step: RunStep


class ApprovalRequested(_Model):
    type: Literal["approval_requested"]
    run_id: str
    approval: Approval


class ApprovalDecided(_Model):
    type: Literal["approval_decided"]
    run_id: str
    approval: Approval


class RunCompleted(_Model):
    type: Literal["run_completed"]
    run_id: str
    run: Run


class RunFailed(_Model):
    type: Literal["run_failed"]
    run_id: str
    run: Run


RunEvent = Annotated[
    Union[StepStarted, StepCompleted, ApprovalRequested, ApprovalDecided, RunCompleted, RunFailed],
    Field(discriminator="type"),
]
