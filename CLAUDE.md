# CLAUDE.md — Aktoris Engineering Rules

## Project Overview
Aktoris is an open-source, production-grade runtime for building, orchestrating, governing, and observing AI agents.

## Architecture Invariants (DO NOT VIOLATE)
1. **Out-of-Band Governance:** Policy checks, PII/secret redaction, and budget limits MUST execute in `@aktoris/policy` outside the LLM loop. The model can never bypass, modify, or self-approve a policy gate.
2. **Fail-Closed Execution:** If policy evaluation fails, an audit write fails, or an approval times out, the action MUST be denied (`DENY`), never silently allowed.
3. **Step-Level Durability:** Every side effect (LLM call, tool execution, sub-agent handoff) MUST be recorded in `run_steps` with an `idempotency_key`. Replaying/resuming a run MUST return cached results for completed steps instead of re-executing them.
4. **No Raw Secrets in Prompts:** Credentials for tools/MCP servers are stored in the runtime vault/env and injected at the `@aktoris/mcp-proxy` boundary right before execution.
5. **Single Source of Truth:** All wire contracts, agent manifests, and policy schemas live in `packages/core` as Zod schemas. Never duplicate types across packages.

## Tech Stack & Conventions
- **Package Manager:** `pnpm` (workspaces + Turborepo).
- **Language:** TypeScript (strict mode, ESM, no `any`).
- **Backend:** Fastify + Drizzle ORM (SQLite via `better-sqlite3` for local dev, PostgreSQL for production).
- **Frontend:** React + Vite + Tailwind CSS.
- **Testing:** `vitest` for unit and integration tests. Every policy rule, durable resume path, and budget cutoff MUST have automated tests using a deterministic mock LLM provider.

## Commands
- `pnpm dev` — Start local runtime server + UI
- `pnpm test` — Run all unit & integration tests
- `pnpm typecheck` — Run `tsc --noEmit` across all workspaces
- `pnpm lint` — Run linter

## Git
- Work on the current branch; do not create branches, commit, or push. Propose commit messages instead.
