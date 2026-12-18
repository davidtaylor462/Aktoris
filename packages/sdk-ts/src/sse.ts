import { RunEvent } from "@aktoris/core";

/** Parses a server-sent-events byte stream into validated RunEvents. */
export async function* parseRunEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<RunEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n\n")) !== -1) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const data = chunk.split("\n").find((l) => l.startsWith("data: "));
        if (data) yield RunEvent.parse(JSON.parse(data.slice(6)));
      }
    }
  } finally {
    reader.releaseLock();
  }
}
