/**
 * openclaw-threads
 *
 * Registers `spawn_thread`: create a Discord thread, seed routing/session state,
 * post a formatted kickoff prompt, and trigger an immediate main-agent turn.
 */

const DISCORD_API = "https://discord.com/api/v10";
const DISCORD_MESSAGE_LIMIT = 2000;
const TYPING_VISIBLE_DELAY_MS = 1200;

type SpawnThreadParams = {
  title: string;
  task: string;
  model?: string;
};

function err(message: string) {
  return { content: [{ type: "text", text: `spawn_thread error: ${message}` }] };
}

function extractChannelIdFromSessionKey(sessionKey: string): string | null {
  const m = sessionKey.match(/:channel:(\d{15,20})(?::|$)/i);
  return m ? m[1] : null;
}

function normalizeDisplayTitle(input: string): string {
  const cleaned = (input || "").replace(/\s+/g, " ").trim();
  return (cleaned || "New Thread").slice(0, 100);
}

function formatKickoffPrompt(task: string): string {
  const safeTask = (task || "").replace(/```/g, "`\\`\\`");
  const prefix = "## Prompt\n```text\n";
  const suffix = "\n```";
  const maxTaskLen = Math.max(0, DISCORD_MESSAGE_LIMIT - prefix.length - suffix.length);
  const trimmed =
    safeTask.length > maxTaskLen
      ? `${safeTask.slice(0, Math.max(0, maxTaskLen - 1))}…`
      : safeTask;
  return `${prefix}${trimmed}${suffix}`;
}

async function discordFetchJson(url: string, token: string, init: RequestInit = {}) {
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bot ${token}`,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });

  let body: any = null;
  const text = await res.text().catch(() => "");
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }

  return { res, body };
}

export default function register(api: any) {
  api.registerTool((ctx: any) => ({
    name: "spawn_thread",
    description:
      "Create a Discord thread and start working on a task in it as its own session. " +
      "Use when a task diverges from the main conversation or needs its own isolated context. " +
      "The thread is fully bidirectional — you can be asked questions there and continue working. " +
      "Only works in Discord channel contexts (not DMs).",
    parameters: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description:
            "Human display title (max 100 chars). Use natural spaces/case, not slugs. Example: 'Fix Stripe Webhook Retry Bug' (not 'fix-stripe-webhook-retry-bug').",
        },
        task: {
          type: "string",
          description: "The task or question to work on in the thread",
        },
        model: {
          type: "string",
          description:
            "Optional model alias/ref for this thread (e.g. sonnet, opus, gpt-5.3-codex). Defaults to current channel session model.",
        },
      },
      required: ["title", "task"],
    },

    async execute(_id: string, params: SpawnThreadParams) {
      const { sessionKey, agentAccountId, config } = ctx;
      const discordCfg = config?.channels?.discord;
      const token = discordCfg?.token;
      if (!token) return err("Discord token not configured");

      const parentChannelId = extractChannelIdFromSessionKey(sessionKey ?? "");
      if (!parentChannelId) {
        return err(
          `spawn_thread only works in a Discord channel. Could not extract channel ID from session key: ${sessionKey}`
        );
      }

      // 1) Create thread
      const title = normalizeDisplayTitle(params.title);
      const create = await discordFetchJson(`${DISCORD_API}/channels/${parentChannelId}/threads`, token, {
        method: "POST",
        body: JSON.stringify({
          name: title,
          type: 11, // GUILD_PUBLIC_THREAD
          auto_archive_duration: 1440,
        }),
      });
      if (!create.res.ok) {
        return err(`Discord API error ${create.res.status}: ${JSON.stringify(create.body)}`);
      }
      const thread = create.body as { id: string; name: string };

      // Force display-style title if Discord kept a slug-like name.
      if (thread?.id && thread?.name && title && thread.name !== title) {
        const rename = await discordFetchJson(`${DISCORD_API}/channels/${thread.id}`, token, {
          method: "PATCH",
          body: JSON.stringify({ name: title }),
        }).catch(() => null);
        if (rename?.res?.ok && rename.body?.name) {
          thread.name = rename.body.name;
        } else {
          // Even if rename fails, keep going — thread is already created.
          thread.name = title;
        }
      }

      // 2) Derive session key + load current session settings
      const threadSessionKey = (sessionKey ?? "").replace(
        `:channel:${parentChannelId}`,
        `:channel:${thread.id}`
      );
      if (!threadSessionKey || threadSessionKey === sessionKey) {
        return err(
          `Failed to derive thread session key. parentKey=${sessionKey}, parentChannelId=${parentChannelId}, threadId=${thread.id}`
        );
      }

      const storePath = api.runtime.channel.session.resolveStorePath();
      let allSessions: Record<string, any> = {};
      let parentEntry: any = null;
      try {
        const fs = await import("node:fs/promises");
        const raw = await fs.readFile(storePath, "utf8");
        allSessions = JSON.parse(raw || "{}");
        parentEntry = allSessions?.[sessionKey] ?? null;
      } catch {}

      const inheritedModel = (params.model?.trim() || parentEntry?.model || "").trim();
      const inheritedVerbose = (parentEntry?.verboseLevel || "").trim();

      const target = `channel:${thread.id}`;

      // 3) Seed inbound session/routing metadata for thread
      await api.runtime.channel.session.recordInboundSession({
        storePath,
        sessionKey: threadSessionKey,
        createIfMissing: true,
        updateLastRoute: {
          sessionKey: threadSessionKey,
          channel: "discord",
          to: target,
          accountId: agentAccountId ?? "default",
          threadId: thread.id,
        },
        ctx: {
          Body: params.task,
          BodyForAgent: params.task,
          RawBody: params.task,
          CommandBody: params.task,
          BodyForCommands: params.task,
          SessionKey: threadSessionKey,
          OriginatingChannel: "discord",
          OriginatingTo: target,
          ExplicitDeliverRoute: true,
          Provider: "discord",
          Surface: "discord",
          To: target,
          From: `user:${ctx.requesterSenderId ?? "unknown"}`,
          SenderId: ctx.requesterSenderId,
          AccountId: agentAccountId ?? "default",
          ChatType: "group",
          Timestamp: Date.now(),
        },
        onRecordError: (e: unknown) => {
          api.logger.warn(`spawn_thread recordInboundSession failed: ${String(e)}`);
        },
      });

      // 4) Typing + kickoff prompt message
      await fetch(`${DISCORD_API}/channels/${thread.id}/typing`, {
        method: "POST",
        headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json" },
      }).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, TYPING_VISIBLE_DELAY_MS));

      await fetch(`${DISCORD_API}/channels/${thread.id}/thread-members/@me`, {
        method: "PUT",
        headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json" },
      }).catch(() => {});

      const kickoffText = formatKickoffPrompt(params.task);
      await fetch(`${DISCORD_API}/channels/${thread.id}/messages`, {
        method: "POST",
        headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ content: kickoffText }),
      }).catch(() => {});

      // 5) Persist inherited model/verbosity onto new thread session
      try {
        const fs = await import("node:fs/promises");
        const threadEntry = allSessions?.[threadSessionKey] ?? {};
        if (inheritedModel) {
          threadEntry.model = inheritedModel;
          threadEntry.modelOverride = inheritedModel;
        }
        if (parentEntry?.modelProvider) threadEntry.modelProvider = parentEntry.modelProvider;
        if (parentEntry?.providerOverride) threadEntry.providerOverride = parentEntry.providerOverride;
        if (inheritedVerbose) threadEntry.verboseLevel = inheritedVerbose;
        allSessions[threadSessionKey] = threadEntry;
        await fs.writeFile(storePath, JSON.stringify(allSessions, null, 2));
      } catch (e) {
        api.logger.warn(`spawn_thread inheritance write failed: ${String(e)}`);
      }

      // 6) Trigger main-agent turn (fire-and-forget, subagent-like UX)
      try {
        const cp = await import("node:child_process");
        const child = cp.spawn(
          "openclaw",
          [
            "agent",
            "--to",
            target,
            "--message",
            params.task,
            "--deliver",
            "--reply-channel",
            "discord",
            "--reply-to",
            target,
            "--reply-account",
            agentAccountId ?? "default",
          ],
          {
            detached: true,
            stdio: "ignore",
          }
        );
        child.unref();
      } catch (e) {
        return err(`failed to launch main-agent turn: ${String(e)}`);
      }

      return {
        content: [
          {
            type: "text",
            text: `🧵 Thread **${thread.name}** created (<#${thread.id}>). Prompt dispatched to main agent (fire-and-forget).${inheritedModel ? ` model=${inheritedModel}.` : ""}${inheritedVerbose ? ` verbose=${inheritedVerbose}.` : ""}`,
          },
        ],
      };
    },
  }));
}
