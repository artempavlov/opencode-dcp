# opencode-dcp

Dynamic Context Pruning (DCP) for **OpenCode V2** — the official OpenCode release.

Keeps the model's context window high-signal by letting the model compress closed
sections of the conversation into dense technical summaries, pruning superseded
tool outputs, and nudging when context pressure crosses a budget.

Requires [OpenCode V2](https://opencode.ai/v2/docs).

## Fork fixes (2.0.5-fork.5)

- Committed reverts keep compression blocks for the surviving history instead
  of deleting all persisted summaries. A block that crosses the cutoff is
  excluded in full; surviving older blocks consumed by it are restored.
- The context hook also checks coverage after a restart or missed event.
  This prevents a summary from exposing text removed by a revert.
- Legacy `tail` anchors stay at their original compression boundary, preserving
  chronological order and the prompt-cache prefix when new turns are appended.
- The pruning budget defaults to 60% of the smaller positive finite
  `limit.context` / `limit.input` ceiling (200,000 tokens when neither is known).
- Prune reminders list active compressed blocks in transcript order. Errors
  show valid boundaries and covering parents without substituting a range.
- Transient `session.generate` requests, including `/goal` reviews, reuse
  saved summaries and tool-output removals without changing session state.
  Partial summaries are excluded and native overflow handling still works.
- Session forks inherit whole saved summaries and tool-output removals, with
  message keys remapped only after verifying the copied stored payloads.
  Partial blocks restore surviving children; parent state is unchanged.
  Recovery runs before the first context dispatch, including for existing empty
  forks, missed events, nested forks and restarts. Child-owned pruning is never
  replaced. Summaries already deleted from the parent cannot be recovered.
- Legacy positional `system#N` coverage is remapped through verified copied
  system records. The address-only layout handles both interrupted-reasoning
  behaviors used by V2; unknown history shapes disable positional inheritance.
  Partial imports from fork.4 can be upgraded only while their edits still
  exactly match the original import.

Build and verify with `npm run typecheck`, `npm test`, `npm run build`, and
`npm run test:runtime`. The runtime test starts an isolated V2 server and a local
fake provider; it does not use real provider credentials or existing sessions.
Set `OPENCODE_V2_BINARY` to test another installed V2 executable, or
`DCP_PLUGIN_SOURCE` to test an installed plugin directory.

To upgrade the existing `opencode-dcp-local` vendored installation after building:

```sh
node scripts/install-local.mjs /absolute/path/to/local-plugins/dcp
```

The installer leaves plugin configuration, options, identity, and session KV
storage unchanged. It does not restore summaries already deleted by an older
version. No npm release is required to use this local fork.

## Install

```sh
opencode plugin add opencode-dcp
```

This installs the package into OpenCode's plugin cache and registers its server
entrypoint in your global config. The TUI companion loads automatically; no
extra step is needed.

To configure it in a project, add it to `opencode.jsonc` (or
`.opencode/opencode.json`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-dcp",
      "options": {
        "maxContextLimit": "60%"
      }
    }
  ]
}
```

## What it does

DCP transforms only the outbound transcript sent to the model; stored session
history is never modified.

- **Compression** — the model calls `prune` to replace closed conversation
  sections with dense summaries. Ranges are addressed by boundary IDs (`m0001…`
  for messages, `b1…` for compressed blocks).
- **Tool-output pruning** — superseded and errored tool outputs are replaced
  with short placeholders. Protected tools are never touched.
- **Context nudges** — when usage crosses `maxContextLimit`, the model is
  reminded to prune. Reminders quote both the pruning budget and the model
  window, and a completed prune is acknowledged on the next dispatch.
- **TUI panel** — a companion panel shows live savings, a prune summary card,
  and a per-session compression report.

The model drives pruning itself with the `prune` tool. It selects non-overlapping
ranges and writes one dense summary per range. A range may cover previously
pruned blocks: including `(bN)` carries that block's content forward; omitting it
drops the block from context. Deduplication and error-purge strategies run at
compression time so idle sessions keep a stable prompt-cache prefix. State is
scoped per session and survives restarts.

## TUI panel

The companion TUI module is enabled by default and shows:

- **Prompt footer status** — live outbound-token savings from the last dispatch
  (`DCP −38% · 8.1k pruned`), or the measured window pressure while no blocks
  are active (`DCP idle · 62% of window`).
- **Prune summary card** — appears when a compression lands and auto-hides after
  30 seconds. Shows cumulative savings, context usage, and the pruned section's
  before/after sizes.
- **Compression report** — per-session totals, last-dispatch delta, cumulative
  savings, and recent compression events. Open it from the command palette
  (`DCP: compression report`) or pin the summary card with
  `DCP: toggle prune summary card`.

Disable the panel with:

```jsonc
{
  "plugins": [
    {
      "package": "opencode-dcp",
      "options": { "tui": { "enabled": false } }
    }
  ]
}
```

## Commands

| Command | Effect |
| ------- | ------ |
| `/dcp-prune [focus]` | Instructs the model to run a pruning pass now |

## Options

All optional (defaults shown):

```jsonc
{
  "enabled": true,
  "debug": false,
  "allowSubAgents": false,          // run inside sub-agent sessions
  "maxContextLimit": "60%",         // absolute tokens, or "NN%" of the model window
  "hardContextLimit": false,        // optional higher limit, e.g. "80%"
  // "hardPruneTarget": "60%",      // optional: enable hard-only mode with a separate unlock target
  "hardPruneAttempts": 3,           // total attempts per required prune, including the first
  "nudgeFrequency": 5,              // min messages between nudges
  "iterationNudgeThreshold": 0,     // messages since last user turn before an iteration nudge (0 = off)
  "protectedTools": [],             // globs never auto-pruned ("mcp*")
  "protectedFilePatterns": [],      // path globs never auto-pruned ("secrets/**")
  "tui": { "enabled": true },       // companion TUI panel (stats + report)
  "strategies": {
    "deduplication": { "enabled": true, "protectedTools": [] },
    "purgeErrors":   { "enabled": true, "turns": 4, "protectedTools": [] }
  }
}
```

Permissions: the tool's permission action is `prune`; gate it with normal V2
permission rules (`{ "action": "prune", "effect": "allow" }`).

### Hard pruning

To keep the soft reminder and add a hard threshold, set `hardContextLimit`
(e.g. `"80%"`) in the plugin options. It must be higher than `maxContextLimit`
and lower than the model's input window. At the hard threshold, only `prune`
is available. Normal tools return when DCP estimates that the context is at
or below `maxContextLimit`, even if that takes several prunes.

For **hard-only mode**, set `hardPruneTarget` alongside `hardContextLimit`:

```json
{
  "hardContextLimit": "85%",
  "hardPruneTarget": "70%"
}
```

In this mode there is no soft context reminder, and `maxContextLimit` is not
used. Locking starts at 85%; normal tools return at 70% or below. Both options
accept token counts or percentages of the model's input window. The target
must be positive and strictly lower than the hard threshold. Omit
`hardPruneTarget` to keep the soft-reminder mode.

A response without a `prune` call is discarded and retried without adding a
user turn. `hardPruneAttempts` is 1–11 and defaults to 3, including the first
request. If attempts run out, or `prune` fails, the turn stops without unlocking.
You can try another turn or use OpenCode's built-in compaction to recover.
The response guard recognizes OpenAI Chat Completions/Responses, Anthropic
Messages and Gemini tool calls over native HTTP, and OpenAI Responses over
WebSocket. Other response formats may not be recognized in hard mode.

## License

MIT. See [LICENSE](./LICENSE).
