import type { ReactNode } from "react";
import { useApi } from "./lib/api";
import { hrefFor, useRoute, type Route } from "./lib/router";
import { usePoll } from "./lib/usePoll";
import { cn } from "./components/ui";
import { ApprovalsPage } from "./pages/ApprovalsPage";
import { AuditPage } from "./pages/AuditPage";
import { PolicyPage } from "./pages/PolicyPage";
import { RunPage } from "./pages/RunPage";
import { RunsPage } from "./pages/RunsPage";
import { UsagePage } from "./pages/UsagePage";

const NAV: Array<{ route: Route; label: string; icon: string }> = [
  { route: { name: "runs" }, label: "Runs", icon: "M4 6h16M4 12h16M4 18h10" },
  { route: { name: "approvals" }, label: "Approvals", icon: "M5 13l4 4L19 7" },
  { route: { name: "usage" }, label: "Usage", icon: "M5 20V10M12 20V4M19 20v-7" },
  { route: { name: "policy" }, label: "Policy tester", icon: "M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z" },
  { route: { name: "audit" }, label: "Audit log", icon: "M7 4h10v16H7zM10 8h4M10 12h4M10 16h2" },
];

function PendingCount() {
  const api = useApi();
  const { data } = usePoll(() => api.approvals.list("pending"), 3000);
  const n = data?.length ?? 0;
  if (n === 0) return null;
  return (
    <span aria-label={`${n} pending`} className="ml-auto rounded-full bg-warn px-1.5 text-xs font-semibold text-black tabular-nums">
      {n}
    </span>
  );
}

function page(route: Route): ReactNode {
  switch (route.name) {
    case "runs":
      return <RunsPage />;
    case "run":
      return <RunPage key={route.id} id={route.id} />;
    case "approvals":
      return <ApprovalsPage />;
    case "usage":
      return <UsagePage />;
    case "policy":
      return <PolicyPage />;
    case "audit":
      return <AuditPage />;
  }
}

export function App() {
  const route = useRoute();
  const active = route.name === "run" ? "runs" : route.name;
  return (
    <div className="flex h-full">
      <nav aria-label="Main" className="flex w-56 shrink-0 flex-col border-r border-line bg-panel px-3 py-5">
        <a href="#/runs" className="mb-6 flex items-center gap-2.5 px-2">
          <svg viewBox="0 0 32 32" className="size-7" aria-hidden>
            <rect width="32" height="32" rx="7" fill="var(--color-accent)" />
            <path d="M9 23 16 8l7 15M12 18h8" stroke="#0b0d10" strokeWidth="2.6" fill="none" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span className="text-lg font-semibold tracking-tight">Aktoris</span>
        </a>
        <ul className="space-y-0.5">
          {NAV.map((item) => (
            <li key={item.route.name}>
              <a
                href={hrefFor(item.route)}
                aria-current={active === item.route.name ? "page" : undefined}
                className={cn(
                  "flex items-center gap-3 rounded-md px-2.5 py-2 text-sm transition",
                  active === item.route.name ? "bg-raised text-fg" : "text-mute hover:bg-white/5 hover:text-fg",
                )}
              >
                <svg viewBox="0 0 24 24" className="size-4 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d={item.icon} />
                </svg>
                {item.label}
                {item.route.name === "approvals" && <PendingCount />}
              </a>
            </li>
          ))}
        </ul>
        <p className="mt-auto px-2 text-xs text-faint">Runtime for governed AI agents</p>
      </nav>
      <main className="min-w-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-6xl px-8 py-8">{page(route)}</div>
      </main>
    </div>
  );
}
