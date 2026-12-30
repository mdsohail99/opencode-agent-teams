<div align="center">
  <h1>⚡ OpenCode Agent-Teams v2</h1>
  <p><strong>Native Hierarchical Multi-Agent Swarms & Automated Git Worktree Sandboxing for OpenCode v2</strong></p>

  <p>
    <a href="https://www.npmjs.com/package/@mdsohail99/opencode-agent-teams"><img src="https://img.shields.io/npm/v/@mdsohail99/opencode-agent-teams?style=flat-square&color=blue" alt="NPM Version"/></a>
    <img src="https://img.shields.io/badge/License-MIT-yellow.svg?style=flat-square" alt="License"/>
    <img src="https://img.shields.io/badge/OpenCode-v2.6.7%2B-FF6B6B?style=flat-square&logo=opencode&logoColor=white" alt="OpenCode v2"/>
    <img src="https://img.shields.io/badge/Node.js-%3E%3D20.19-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js"/>
    <img src="https://img.shields.io/badge/TypeScript-7.1-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript"/>
  </p>
</div>

---

## 📖 Overview

**`@mdsohail99/opencode-agent-teams`** is the official **native multi-agent orchestration plugin** for [OpenCode v2](https://github.com/sst/opencode). Supported OpenCode versions: **2.6.7 and newer 2.x** (`>=2.6.7 <3`), live-tested on 2.6.7 and 2.7.0. Older OpenCode versions are not supported.

In v1, running multi-agent swarms required external Node.js relay daemons, port tokens, and background socket connections. 
**In v2, the relay is completely eliminated.** 

Agent-Teams v2 runs **100% in-process** using OpenCode's native `@opencode/plugin` and `@opencode/client` architecture. It enables high-performance **2-level hierarchical swarms** (`experimental.subagent_depth = 2`), **isolated Git worktree sandboxing**, and real-time swarm steering with **zero background processes, zero localhost ports, and zero configuration bloat**.

---

## 🏗️ v2 Swarm Architecture

<p align="center">
  <img src="https://raw.githubusercontent.com/mdsohail99/opencode-agent-teams/main/assets/agent_teams_v2_architecture.gif" alt="OpenCode Agent-Teams v2 Architecture" width="720"/>
</p>

<details>
<summary><b>View Raw Mermaid Architecture Flow</b></summary>

```mermaid
flowchart TD
    User(["🧑‍💻 Developer"]) -->|opencode| OC["OpenCode v2 Engine"]
    
    subgraph Plugin["Agent-Teams v2 Plugin (In-Process)"]
        OC --> Root["Depth 0: agent-teams (Root Orchestrator)"]
        
        Root -->|Fan-Out / Escalate| Dept1["Depth 1: Backend Lead"]
        Root -->|Fan-Out / Escalate| Dept2["Depth 1: Frontend Lead"]
        Root -->|Fan-Out / Escalate| Dept3["Depth 1: Security Lead"]
        Root -->|Fan-Out / Escalate| Dept4["Depth 1: QA Lead"]
        
        Dept1 -->|team_delegate\nworktree: true| Spec1["Depth 2: Backend Architect\n(Git Worktree: agent/backend-...)"]
        Dept2 -->|team_delegate\nworktree: true| Spec2["Depth 2: Frontend Developer\n(Git Worktree: agent/frontend-...)"]
        Dept3 -->|team_delegate\nworktree: false| Spec3["Depth 2: AppSec Engineer\n(In-Place Read-Only Audit)"]
    end

    Spec1 -->|Verified & Tested| Merge1["Auto-Commit & Auto-Merge\ninto Active Branch"]
    Spec2 -->|Verified & Tested| Merge2["Auto-Commit & Auto-Merge\ninto Active Branch"]
    
    Merge1 --> Summary["Consolidated Executive Report\nto User"]
    Merge2 --> Summary
    Spec3 --> Summary
```

</details>

---

### 🔄 Hub-and-Spoke: The Delegating Agent as Escalation Resolver

In multi-agent swarms, letting specialists or leads call arbitrary peer agents causes unbounded circular recursion and write collisions. Agent-Teams enforces a strict **Hub-and-Spoke Management by Exception** protocol:

1. **Strict Department Scoping:** Department Leads (`Backend`, `Frontend`, `QA`, etc.) can only dispatch their own subagent specialists. A lead *never* launches a peer department lead directly.
2. **Management by Exception (`ESCALATE`):** If a lead encounters a cross-cutting blocker (e.g., `QA` detects an unhandled backend endpoint, or `Frontend` requires a new authentication schema), the lead immediately returns:
   ```text
   ESCALATE: <dept> | WHAT: <need> | WHERE: <file/module> | CONTEXT: <work done + blocker details>
   ```
3. **The Delegating Agent Resolves:** The root orchestrator (`Agent-Teams`) acts as the central **Escalation Resolver**:
   - It intercepts the escalation without terminating the caller.
   - It checks whether the target department lead is already running (to reuse active session memory) or spawns it inside an isolated Git worktree (`agent/...`).
   - Once the fix is verified and merged, `Agent-Teams` hands the context back to the originating lead, allowing it to complete its remaining work seamlessly.

---

## ✨ Key Features in v2

* **🚀 100% In-Process Native Plugin**: Built directly on `@opencode/plugin@2.6.7` and `@opencode/client@2.6.7`. No external relay daemons, no background servers, no socket tokens, and zero orphaned processes.
* **🌳 2-Level Hierarchical Swarms (`experimental.subagent_depth = 2`)**: Out-of-the-box support for nested multi-agent trees:
  * **Depth 0**: Root Orchestrator (`Agent-Teams`)
  * **Depth 1**: Department Leads (`Backend`, `Frontend`, `Security`, `QA`, `DevOps`, `AI & Data`)
  * **Depth 2**: 67 Curated Domain Specialists (`Backend Architect`, `API Tester`, `Accessibility Auditor`, `Threat Detection Engineer`, etc.)
* **🛡️ Automated Git Worktree Sandboxing**: Never suffer from file collisions when parallel agents write code. `team_delegate(worktree: true)` creates dedicated branches (`agent/...`), allows the agent to build and test in isolation, auto-commits verified changes, and merges back to your working branch cleanly.
* **🛠️ Swarm Control Tooling**:
  * `team_delegate`: Dispatch tasks with optional Git worktree sandboxing.
  * `team_status`: Inspect live progress, deliverables, and active Git worktrees.
  * `team_broadcast`: Steer running teammates with instructions simultaneously.
  * `team_terminate`: Gracefully halt workers and discard unneeded worktrees.
* **⌨️ Dynamic In-Memory Slash Commands**: `/team`, `/team-status`, and `/team-stop` are injected dynamically at runtime via `ctx.command.transform()`. Zero hardcoded bloat in your `opencode.json`.
* **🎨 Clean Interactive TUI Installer**: Running the CLI with no arguments launches a full-featured terminal menu to inspect status, install globally, or cleanly uninstall.
* **🧹 Manifest-Tracked Clean Uninstall**: Installs a `.agent-teams-manifest.json` tracking all 74 curated agents. Running `uninstall` deletes strictly the plugin-owned files, preserving any custom agents you added.

### When to use a separate work folder (git worktree)

Teammates do not always need their own separate folder (git worktree). Use `worktree: true` only when several teammates change files at the same time, so their changes stay apart until each piece is brought back. For reading, reviewing, running tests, or a single teammate changing files, work in the main project folder (`worktree: false`, the default).

A fresh separate folder (git worktree) only contains work saved in git (committed). It does not contain your unsaved changes, your secret settings file (`.env`), or installed packages (`node_modules`), so a teammate there may not be able to run the project until those are set up.

Team status history is kept in memory only. It is lost when OpenCode restarts.

---

## ⚡ Quickstart & Installation

### Option 1: Automatic Installer (Global - Recommended)

Run the interactive setup tool:

```bash
npx @mdsohail99/opencode-agent-teams
```

This automatically:
1. Configures your global `~/.config/opencode/opencode.json`, setting `"experimental": { "subagent_depth": 2 }` when it is missing or lower than 2 (an existing value of 2 or higher is left unchanged), and registers the plugin.
2. Copies the 74 curated agents (7 Department Leads including the root orchestrator, and 67 Specialists) into `~/.config/opencode/agents/`.

---

### Option 2: Declarative Config

Add the plugin to your global `~/.config/opencode/opencode.json` (or your project's `./opencode.json`):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "experimental": {
    "subagent_depth": 2
  },
  "plugins": [
    "@mdsohail99/opencode-agent-teams"
  ]
}
```

---

## 🎮 How to Use in OpenCode

1. **Launch OpenCode**:
   ```bash
   opencode
   ```
2. **Select Agent-Teams**:
   * Press **`Ctrl + x`** followed by **`a`**, then select `Agent-Teams`.
   * *Or* press **`Shift + Tab`** to cycle agents.
   * *Or* mention `@Agent-Teams` directly in your prompt.

### Example Prompts:

#### 1. Full-Stack Parallel Feature Build (Isolated Worktrees)
> *"Build user authentication: have Backend implement the JWT endpoints in `src/routes/auth.js` while Frontend creates the login dialog in `src/components/LoginModal.tsx`."*
- **What happens:** Backend and Frontend each receive dedicated Git worktrees. Both code simultaneously. Changes are auto-tested and merged back into your active branch.

#### 2. Comprehensive Read-Only Architectural Audit
> *"Run an architectural audit across this repository. Strict read-only mode: inspect API routes, state management, and edge cases in parallel without creating files."*
- **What happens:** The Orchestrator dispatches `Backend`, `Frontend`, and `Security` in-place, returning an integrated Executive Findings Report.

---

## 🕹️ Swarm Slash Commands

| Command | Action |
| :--- | :--- |
| **`/team`** | Displays a live ASCII hierarchy tree showing which agents are running, active worktrees, and elapsed times. |
| **`/team-status`** | Synthesizes current progress and deliverables across all active departments. |
| **`/team-stop`** | Gracefully terminates active background workers and cleans up their worktrees. |

---

## 🗑️ Clean Uninstallation

To remove Agent-Teams globally without touching any custom user agents or personal config:

```bash
npx @mdsohail99/opencode-agent-teams uninstall
```

---

## 📄 License

MIT © [Sohail Mohammed](https://github.com/mdsohail99)
