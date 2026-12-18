# Aktoris

An open-source runtime to build, orchestrate, govern and observe AI agents.

- **Durable** — every LLM call, tool call and hand-off is journaled with an idempotency key; a crashed run resumes from its last completed step without repeating side effects.
- **Governed out of band** — policy rules (allow / redact / hold-for-approval / deny), budgets and PII/secret redaction run in the runtime, never inside the model loop. Failures deny.
- **Observable** — a live dashboard, OpenTelemetry traces with `gen_ai.*` attributes, and a hash-chained, tamper-evident audit log.

## Quick start

```bash
pnpm install
ANTHROPIC_API_KEY=... pnpm dev            # API + worker on http://localhost:4317
pnpm --filter @aktoris/web build          # once: the server then serves the dashboard at /
```

Define an agent (`agent.yaml`) and run it:

```bash
pnpm --filter @aktoris/cli exec aktoris run agent.yaml --input "Summarise the open incidents"
```

Or from code (`@aktoris/sdk`, and the `aktoris` Python package in `sdks/python`):

```ts
const client = new AktorisClient({ baseUrl: "http://localhost:4317" });
const run = await client.runs.run({ agent: "analyst", input: "…" });
```

## Dashboard

Open `http://localhost:4317` (or `pnpm --filter @aktoris/web dev` for hot reload, proxying to a running server).

| Page | What it does |
| --- | --- |
| Runs | Live list with status filters. |
| Run inspector | Step waterfall (model calls, tool calls, hand-offs, with policy decisions), sub-agent runs, live updates, inline approvals. **Fork & replay** starts a new run that replays the journal up to a step you pick, then runs live — optionally with a different input, system prompt or model. |
| Approvals | Inbox of tool calls held by policy. Approving resumes the run. |
| Usage | Cost and tokens per day, cost by agent, runs by status. |
| Policy tester | Dry-run a hypothetical tool call against inline or stored rules. Nothing executes. |
| Audit log | Verify the hash chain; browse recent events. |

## Production: Docker Compose

```bash
ANTHROPIC_API_KEY=... docker compose up --build
```

Starts Aktoris, PostgreSQL 16 and an OpenTelemetry collector (traces are printed; edit `deploy/otel-collector.yaml` to forward them to your backend). Set `POSTGRES_PASSWORD` for anything beyond a local trial.

### Configuration

| Variable | Meaning |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string. Unset = SQLite file at `AKTORIS_DB` (default `./aktoris.db`). |
| `PORT` | Listen port (default 4317). |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENAI_BASE_URL` | Model providers. |
| `AKTORIS_MCP_CONFIG` | MCP server list (JSON/YAML). Credentials use `${secret:NAME}` and are injected only at the proxy boundary. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Export traces over OTLP/HTTP. Spans: `invoke_agent`, `chat`, `execute_tool` — metadata only, never prompts or tool arguments. |
| `AKTORIS_SANDBOX` | `docker` enables the `aktoris.exec` tool in throwaway containers. `local` is **development only** (no isolation). Unset = tool does not exist. |
| `AKTORIS_WEB_ROOT` | Directory of the built dashboard (default: `apps/web/dist` when present). |

### Code execution

`aktoris.exec` runs model-written code. With `AKTORIS_SANDBOX=docker` each snippet runs in a fresh container with no network, no host mounts, no inherited environment, a read-only root filesystem, all capabilities dropped, a non-root user and CPU/memory/PID limits. The server needs access to a Docker daemon (e.g. mount the socket, which is itself a privileged operation — prefer a dedicated rootless daemon). The tool is `high` risk: grant it per agent in `allowedTools` and put a `hold` rule on it.

### Audit chain

Every decision is appended to one SHA-256 hash chain. `aktoris audit verify` (or the dashboard) walks it and reports the first altered, reordered or deleted event. Deleting the *tail* is only detectable against a head you recorded earlier: store `GET /v1/audit/head` somewhere you trust and pass it back with `--expect-head`.

## Development

```bash
pnpm test        # all unit + integration tests (deterministic mock LLM)
pnpm typecheck
pnpm lint
```

See `CLAUDE.md` for the architecture invariants.
