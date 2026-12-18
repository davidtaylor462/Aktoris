# aktoris (Python SDK)

```python
from aktoris import Aktoris

client = Aktoris("http://127.0.0.1:4317")
client.agents.register({
    "slug": "helper", "version": 1,
    "model": {"provider": "anthropic", "model": "claude-sonnet-5-5"},
    "system_prompt": "You are helpful.",
})
run = client.runs.run(agent="helper", input="Hello!")
print(run.status, run.output)

for event in client.runs.stream(run.id):
    print(event.type)
```

Approvals: `client.approvals.list("pending")`, `client.approvals.approve(id, "alice")`.
Schedules: `client.schedules.put("nightly", {"agent": "helper", "input": "report", "cron": "0 2 * * *"})`.
