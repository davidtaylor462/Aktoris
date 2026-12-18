import { useEffect, useState } from "react";

export type Route =
  | { name: "runs" }
  | { name: "run"; id: string }
  | { name: "approvals" }
  | { name: "usage" }
  | { name: "policy" }
  | { name: "audit" };

export function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
  switch (parts[0]) {
    case "runs":
      return parts[1] ? { name: "run", id: parts[1] } : { name: "runs" };
    case "approvals":
      return { name: "approvals" };
    case "usage":
      return { name: "usage" };
    case "policy":
      return { name: "policy" };
    case "audit":
      return { name: "audit" };
    default:
      return { name: "runs" };
  }
}

export const hrefFor = (r: Route): string => ("id" in r ? `#/runs/${encodeURIComponent(r.id)}` : r.name === "runs" ? "#/runs" : `#/${r.name}`);
export const navigate = (r: Route): void => {
  window.location.hash = hrefFor(r);
};

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  useEffect(() => {
    const on = () => setRoute(parseRoute(window.location.hash));
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return route;
}
