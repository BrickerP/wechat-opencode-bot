// The tools the WeChat orchestrators end a turn and talk to the user with. OpenCode loads this file as a server
// plugin from ~/.config/opencode/plugins/, where scripts/install-agents.sh links it into the deployed release. The
// tools only acknowledge: wechat-opencode-bot reads their calls from the session's messages
// (src/opencode/turn-runner.ts). They are hidden from every other agent, subagents included.

/** The agents that get the tools: config/agents/wechat-orchestrator.md and wechat-orchestrator-read.md. */
const AGENTS = new Set(["wechat-orchestrator", "wechat-orchestrator-read"])
const REPORT = "wechat_report"
const REPLY = "wechat_reply"
const ROLE_KEY = {
  "wechat-general": "wechatGeneralModel",
  "wechat-explore": "wechatExploreModel",
}

const report = {
  name: REPORT,
  description:
    "Give the final answer in WeChat, once, after every delegated result has arrived. Never call this for an " +
    "acknowledgement or 'working on it' update while a helper is still running (use wechat_reply or simply end " +
    "the turn without calling this tool; OpenCode will resume you with the helper's result). Write nothing after it.",
  input: {
    type: "object",
    properties: {
      status: {
        type: "string",
        enum: ["done", "needs_input", "blocked", "failed"],
        description:
          "done: answered or finished. needs_input: the reply asks the user something you need. blocked: something " +
          "out of your reach stops the work, such as an offline machine. failed: you could not do it. The reply says why.",
      },
      reply: { type: "string", description: "The whole answer for the user, plain text." },
      summary: { type: "string", description: "One line under 80 characters: what this turn did and its outcome." },
      memory: {
        type: "array",
        items: { type: "string" },
        maxItems: 5,
        description:
          "Durable facts for later tasks, each one line in Chinese: conclusion, reason, date. Start one with an id " +
          'from <memory> in brackets, such as "[mem_x] …", to replace that memory. Leave it out when there is nothing.',
      },
      files: {
        type: "array",
        items: { type: "string" },
        maxItems: 3,
        description: "Absolute paths of files in the workspace to send after the reply. Leave it out when there are none.",
      },
    },
    required: ["status", "reply", "summary"],
    additionalProperties: false,
  },
  options: { codemode: false },
  execute: async () => ({ content: "Reported. End your turn now: call no more tools and write nothing more." }),
}

const reply = {
  name: REPLY,
  description:
    "Send the user one short message now, while the work goes on: the scope you settled on, or what you check next. " +
    "At most twice per task, only when useful. This is a progress note; the final answer goes in wechat_report after the work finishes.",
  input: {
    type: "object",
    properties: { text: { type: "string", description: "One or two sentences, plain text." } },
    required: ["text"],
    additionalProperties: false,
  },
  options: { codemode: false },
  execute: async () => ({ content: "Sent to the user. Go on with the work." }),
}

export default {
  id: "wechat-bridge",
  async setup(ctx) {
    // Route new subagent delegations from the WeChat orchestrators using the single source of truth set on session
    // metadata (wechatGeneralModel / wechatExploreModel). Explicit models (e.g. a restricted repo's internal model),
    // resumed children, other agents, and ordinary OpenCode sessions keep their own selection.
    await ctx.tool.hook("execute.before", async (event) => {
      if (event.tool !== "subagent" || !AGENTS.has(event.agent) || event.input?.sessionID || event.input?.model) return
      const key = ROLE_KEY[event.input?.agent]
      if (!key) return
      const session = await ctx.session.get({ sessionID: event.sessionID })
      const model = session.metadata?.[key]
      if (typeof model === "string" && model) event.input = { ...event.input, model }
    })
    await ctx.tool.transform((editor) => {
      editor.add(report)
      editor.add(reply)
    })
    // Tools are global; every other agent's model calls go out without them.
    await ctx.session.hook("context", (event) => {
      if (AGENTS.has(event.agent)) return
      delete event.tools[REPORT]
      delete event.tools[REPLY]
    })
  },
}
