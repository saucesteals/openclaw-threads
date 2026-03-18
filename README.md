# openclaw-threads

Discord thread spawn tool for OpenClaw.

This plugin registers a `spawn_thread` tool that:

- creates a Discord thread from the current channel context
- seeds routing/session metadata for that thread
- posts a formatted kickoff prompt in the new thread
- triggers an immediate **main-agent** turn in-thread (non-subagent)
- inherits the parent chain's model + verboseness by default
- optionally accepts a `model` override in the tool call

## Files

- `index.ts` — plugin implementation
- `openclaw.plugin.json` — plugin manifest

## Tool parameters

- `title` (required): human display thread title (not slug)
- `task` (required): first task/prompt for the thread
- `model` (optional): model alias/ref override for the spawned thread

## Notes

- Built for Discord channel contexts (not DMs).
- Thread kickoff prompt is truncated safely for Discord message length limits.
- Uses `openclaw agent` to run the first turn in the thread.

## License

MIT
