import { useCallback, useEffect, useRef, useState } from "react";

export interface Polled<T> {
  data: T | undefined;
  error: Error | undefined;
  /** True until the first response (or error) arrives. */
  loading: boolean;
  reload: () => void;
}

/**
 * Loads on mount and whenever `deps` change, then every `intervalMs` (null = once). Keeps showing the last good
 * data when a refresh fails, and drops responses that arrive after a newer request started.
 */
export function usePoll<T>(load: () => Promise<T>, intervalMs: number | null, deps: readonly unknown[] = []): Polled<T> {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<Error>();
  const [loading, setLoading] = useState(true);
  const loadRef = useRef(load);
  loadRef.current = load;
  const latest = useRef(0);
  const alive = useRef(true);

  const run = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const value = await loadRef.current();
      if (!alive.current || mine !== latest.current) return;
      setData(value);
      setError(undefined);
    } catch (e) {
      if (!alive.current || mine !== latest.current) return;
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      if (alive.current && mine === latest.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    setLoading(true);
    void run();
    const timer = intervalMs === null ? undefined : setInterval(() => void run(), intervalMs);
    return () => {
      alive.current = false;
      if (timer) clearInterval(timer);
    };
  }, [intervalMs, run, ...deps]);

  return { data, error, loading, reload: () => void run() };
}
