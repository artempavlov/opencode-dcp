import assert from "node:assert/strict";
import { test } from "node:test";
import type { Plugin } from "@opencode/plugin";
import type { SessionHooks } from "@opencode/plugin/promise/session";
import { registerHardPrune } from "../lib/hard-prune";
import { resolveHardPruneTarget, resolveOptions } from "../lib/config";

test("the separate hard-prune target is opt-in and requires a hard limit", () => {
  const warnings: string[] = [];
  const options = (input: Parameters<typeof resolveOptions>[0]) => resolveOptions(input, (text) => warnings.push(text));
  assert.equal(resolveHardPruneTarget(options({ maxContextLimit: "75%", hardContextLimit: "85%" }), 100_000), 75_000);
  assert.equal(resolveHardPruneTarget(options({ maxContextLimit: "75%", hardContextLimit: "85%", hardPruneTarget: 60_000 }), 100_000), 60_000);
  assert.equal(options({ hardPruneTarget: "65%" }).hardPruneTarget, undefined);
  assert.equal(options({ hardContextLimit: "85%", hardPruneTarget: "0%" }).hardPruneTarget, undefined);
  assert.deepEqual(warnings.map((text) => text.match(/requires|positive/)?.[0]), ["requires", "positive"]);
});

async function fixture() {
  const hooks = new Map<keyof SessionHooks, (event: never) => void | Promise<void>>();
  const session = { hook<Name extends keyof SessionHooks>(name: Name, callback: (event: SessionHooks[Name]) => void | Promise<void>) {
    hooks.set(name, callback);
  } };
  await registerHardPrune({ session, tool: { hook() {} } } as unknown as Plugin.Context,
    (id) => id === "locked", 3);
  const run = async <Name extends keyof SessionHooks>(name: Name, event: Partial<SessionHooks[Name]>) => {
    const draft = { sessionID: "locked", kind: "primary", ...event } as SessionHooks[Name];
    await hooks.get(name)!(draft as never);
    return draft;
  };
  return run;
}

test("hard pruning HTTP guard passes real calls and provider failures, not prose or auxiliary responses", async () => {
  const run = await fixture();
  const cases = [
    { item: { type: "function_call", name: "prune" } },
    { content_block: { type: "tool_use", name: "prune" } },
    { candidates: [{ content: { parts: [{ functionCall: { name: "prune" } }] } }] },
    { type: "error", error: { message: "Provider failed" } },
  ];
  for (const payload of cases) {
    const body = `data: ${JSON.stringify(payload)}\r\n\r\ndata: [DONE]\r\n\r\n`;
    const event = await run("http.response", { response: new Response(body, { headers: { "content-type": "text/event-stream" } }) });
    assert.equal(event.response.status, 200);
    assert.equal(await event.response.text(), body);
  }
  const body = { choices: [{ delta: { content: "I will call prune" } }] };
  assert.equal((await run("http.response", { response: Response.json(body) })).response.status, 400);
  assert.equal((await run("http.response", { kind: "title", response: Response.json(body) })).response.status, 200);
});

test("hard pruning WebSocket guard suppresses text and marks an unfulfilled request for bounded retry", async () => {
  const run = await fixture();
  const frame = async (body: object) => JSON.parse((await run("experimental.ws.receive", { frame: JSON.stringify(body) })).frame);
  assert.deepEqual(await frame({ type: "response.output_text.delta", delta: "not a call" }), { type: "response.in_progress" });
  const error = await frame({ type: "response.completed", response: { output: [] } });
  assert.equal(error.type, "error");
  for (const attempt of [2, 3, 4]) {
    const result = await run("retry", { attempt, decision: { retry: false }, error: { type: "unknown", message: error.message } });
    assert.equal(result.decision.retry, attempt <= 3);
  }
  const tool = { type: "response.output_item.added", item: { type: "function_call", name: "prune" } };
  assert.deepEqual(await frame(tool), tool);
  const end = { type: "response.completed", response: { output: [] } };
  assert.deepEqual(await frame(end), end);
});
