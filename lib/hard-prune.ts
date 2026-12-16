import type { Plugin } from "@opencode/plugin";
import { PRUNE_TOOL_NAME } from "./prune-tool";

const MISSED_PRUNE = "DCP hard pruning: the model did not call prune";
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

type Payload = Record<string, unknown>;
const record = (value: unknown): Payload => value !== null && typeof value === "object" ? value as Payload : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
function decode(value: string): Payload {
  try { return record(JSON.parse(value)); } catch { return {}; }
}

function isPrune(value: unknown): boolean {
  const item = record(value);
  return (item.type === "function_call" || item.type === "tool_use") && item.name === PRUNE_TOOL_NAME;
}

/** Inspect tool-call fields, never prose mentioning the tool. */
function hasPrune(payload: Payload): boolean {
  return isPrune(payload.item) || isPrune(payload.content_block) ||
    list(payload.output ?? record(payload.response).output).some(isPrune) || list(payload.content).some(isPrune) ||
    list(payload.choices).some((choice) => {
      const entry = record(choice);
      return list(record(entry.delta ?? entry.message).tool_calls).some((call) =>
        record(record(call).function).name === PRUNE_TOOL_NAME);
    }) || list(payload.candidates).some((candidate) =>
      list(record(record(candidate).content).parts).some((part) =>
        record(record(part).functionCall).name === PRUNE_TOOL_NAME));
}

/** No rejected attempt may publish assistant output before Core decides to retry. */
async function inspect(response: Response): Promise<{ body: Uint8Array<ArrayBuffer>; usable: boolean }> {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (reader) while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error("DCP hard pruning response exceeded the inspection limit");
      chunks.push(value);
    }
  } catch (error) {
    void reader?.cancel().catch(() => {});
    throw error;
  } finally {
    reader?.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder().decode(body);
  const payloads = response.headers.get("content-type")?.includes("text/event-stream")
    ? text.split(/\r?\n\r?\n/).map((event) => decode(event.split(/\r?\n/)
      .filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n")))
    : [decode(text)];
  return { body, usable: payloads.some((payload) => hasPrune(payload) || payload.error != null ||
    payload.type === "error" || payload.type === "response.failed") };
}

export async function registerHardPrune(
  ctx: Plugin.Context,
  isLocked: (sessionId: string) => boolean,
  attempts: number,
): Promise<void> {
  const active = (event: { kind: string; sessionID: string }) => event.kind === "primary" && isLocked(event.sessionID);
  const message = `${MISSED_PRUNE}. Required to continue; maximum ${attempts} attempts per prune.`;

  await ctx.session.hook("http.response", async (event) => {
    if (!active(event) || !event.response.ok) return;
    const { body, usable } = await inspect(event.response);
    if (!usable) {
      // A successful text-only response does not normally enter Core's retry
      // policy. Return a recognizable failure before it observes any output.
      event.response = Response.json({ error: { message, type: "invalid_request_error" } }, { status: 400 });
      return;
    }
    const headers = new Headers(event.response.headers);
    headers.delete("content-length");
    event.response = new Response(body, { status: event.response.status, headers });
  });

  // Responses WebSocket hooks don't let us replace the entire stream. Hide
  // non-tool output and turn a terminal frame with no prune into a retryable
  // logical error, without closing the socket or changing the stored transcript.
  const seenPrune = new Set<string>();
  await ctx.session.hook("experimental.ws.send", (event) => {
    if (active(event)) seenPrune.delete(event.sessionID);
  });
  await ctx.session.hook("experimental.ws.receive", (event) => {
    if (!active(event)) return;
    const payload = decode(event.frame);
    const type = payload.type;
    if (hasPrune(payload)) seenPrune.add(event.sessionID);
    if (type === "response.completed" || type === "response.incomplete") {
      if (!seenPrune.delete(event.sessionID)) {
        event.frame = JSON.stringify({ type: "error", status: 400, message });
      }
      return;
    }
    if (type === "error" || type === "response.failed") {
      seenPrune.delete(event.sessionID);
      return;
    }
    const itemType = record(payload.item).type;
    if (typeof type === "string" && (/^response\.(output_text|refusal|reasoning[^.]*|content_part)\./.test(type) ||
      (type.startsWith("response.output_item.") && (itemType === "message" || itemType === "reasoning")))) {
      event.frame = JSON.stringify({ type: "response.in_progress" });
    }
  });

  await ctx.session.hook("retry", (event) => {
    if (!isLocked(event.sessionID)) return;
    if (event.error.message.includes(MISSED_PRUNE)) {
      event.decision = event.attempt <= attempts ? { retry: true, delay: 0 } : { retry: false };
    }
  });

  // Core already rejects tools missing from the dispatch snapshot. Also guard
  // the execution boundary against later plugins changing that snapshot.
  await ctx.tool.hook("execute.before", (event) => {
    if (isLocked(event.sessionID) && event.tool !== PRUNE_TOOL_NAME) {
      throw new Error("DCP hard pruning is active: only prune may run.");
    }
  });
}
