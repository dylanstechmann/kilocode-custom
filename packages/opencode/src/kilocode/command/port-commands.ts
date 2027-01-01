import DEEP_PLAN from "./templates/deep-plan.txt"
import PLAN from "./templates/plan.txt"
import REVIEW_TEAM from "./templates/review-team.txt"
import BOOST from "./templates/boost.txt"
import SWARM from "./templates/swarm.txt"
import TEAMWORK from "./templates/teamwork.txt"
import LEARN from "./templates/learn.txt"
import BTW from "./templates/btw.txt"
import GOAL from "./templates/goal.txt"
import EXA_SEARCH from "./templates/exa-search.txt"
import WEB_RESEARCH from "./templates/web-research.txt"

export type PortedCommand = {
  name: string
  description: string
  agent: string
  subtask: boolean
  template: string
}

const CORE_AGENT = "code"
const NO_SUBTASK = false

export function portCommands(): PortedCommand[] {
  const deep = (name: string, description: string): PortedCommand => ({
    name,
    description,
    agent: CORE_AGENT,
    subtask: NO_SUBTASK,
    template: DEEP_PLAN,
  })
  return [
    {
      name: "plan",
      description: "Plan carefully before executing a task.",
      agent: "plan",
      subtask: NO_SUBTASK,
      template: PLAN,
    },
    deep("deep-plan", "Create a comprehensive implementation plan before coding"),
    deep("deep-planning", "Alias of /deep-plan: create a comprehensive implementation plan before coding"),
    deep("deepplan", "Alias of /deep-plan: create a comprehensive implementation plan before coding"),
    {
      name: "review-team",
      description:
        "Use when the user asks for a code review by a fleet of specialized reviewer agents, wants multiple independent reviewer perspectives, or asks to run reviewers in single-pass or iterative fix-until-clean mode.",
      agent: CORE_AGENT,
      subtask: NO_SUBTASK,
      template: REVIEW_TEAM,
    },
    {
      name: "boost",
      description: "Invoke the Boost multi-agent orchestrator for complex tasks.",
      agent: CORE_AGENT,
      subtask: NO_SUBTASK,
      template: BOOST,
    },
    {
      name: "swarm",
      description:
        "(Preview & Quota Heavy) Run a swarm: several agents working in parallel on one task, each in its own conversation, collaborating through a shared message board. Use when the work splits into pieces that can be done at the same time, or when a second pair of eyes should check the first pair's work.",
      agent: CORE_AGENT,
      subtask: NO_SUBTASK,
      template: SWARM,
    },
    {
      name: "teamwork",
      description: "Invoke a team of agents to autonomously tackle large projects.",
      agent: CORE_AGENT,
      subtask: NO_SUBTASK,
      template: TEAMWORK,
    },
    {
      name: "learn",
      description: "Reflect on recent successes or corrections to capture reusable skills or rules.",
      agent: CORE_AGENT,
      subtask: NO_SUBTASK,
      template: LEARN,
    },
    {
      name: "btw",
      description: "Ask a side question without interrupting the current task",
      agent: "ask",
      subtask: NO_SUBTASK,
      // Template is a fallback/display only: SessionPrompt.command intercepts /btw server-side (owner-required fallback, do not delete).
      template: BTW,
    },
    {
      name: "goal:command",
      description: "Run until the specified goal is completely finished.",
      agent: CORE_AGENT,
      subtask: NO_SUBTASK,
      template: GOAL,
    },
    {
      name: "exa-search",
      description:
        "Deep research powered by Exa. Use for lead generation, literature reviews, deep dives, competitive analysis, or any query where one search falls short, including phrases like 'research this', 'find everything about', 'find me all', or 'deep dive on'.",
      agent: CORE_AGENT,
      subtask: NO_SUBTASK,
      template: EXA_SEARCH,
    },
    {
      name: "web-research",
      description:
        "Search and read the live web with Exa, Brave, Jina, or Firecrawl before stating current facts. Use for docs, vendor pages, news, protocols, or any URL the user pasted. Record the URLs you actually opened.",
      agent: CORE_AGENT,
      subtask: NO_SUBTASK,
      template: WEB_RESEARCH,
    },
  ]
}
