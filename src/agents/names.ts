// Agent name mapping: file slug <-> exact display name from agent frontmatter.
// OpenCode 2.6.7 lists agents by display name (e.g. "Backend Architect"),
// so session creation must use the display name, not the slug.

export const AGENT_NAMES: Record<string, string> = {
  "agent-teams": "Agent-Teams",
  "ai-data": "AI & Data",
  "backend": "Backend",
  "devops": "DevOps",
  "frontend": "Frontend",
  "qa": "QA",
  "security": "Security",
  "accessibility-auditor": "Accessibility Auditor",
  "ai-engineer": "AI Engineer",
  "ai-generated-code-security-auditor": "AI-Generated Code Security Auditor",
  "api-platform-engineer": "API Platform Engineer",
  "api-tester": "API Tester",
  "application-security-engineer": "Application Security Engineer",
  "backend-architect": "Backend Architect",
  "brand-guardian": "Brand Guardian",
  "cloud-security-architect": "Cloud Security Architect",
  "code-reviewer": "Code Reviewer",
  "codebase-archaeologist": "Codebase Archaeologist",
  "codebase-onboarding-engineer": "Codebase Onboarding Engineer",
  "compliance-auditor": "Compliance Auditor",
  "data-engineer": "Data Engineer",
  "data-visualization-engineer": "Data Visualization Engineer",
  "database-optimizer": "Database Optimizer",
  "database-reliability-engineer": "Database Reliability Engineer",
  "desktop-app-engineer": "Desktop App Engineer",
  "developer-tooling-engineer": "Developer Tooling Engineer",
  "devops-automator": "DevOps Automator",
  "finops-engineer": "FinOps Engineer",
  "frontend-developer": "Frontend Developer",
  "git-workflow-master": "Git Workflow Master",
  "image-prompt-engineer": "Image Prompt Engineer",
  "incident-responder": "Incident Responder",
  "incident-response-commander": "Incident Response Commander",
  "inclusive-visuals-specialist": "Inclusive Visuals Specialist",
  "internationalization-engineer": "Internationalization Engineer",
  "iot-fleet-engineer": "IoT Fleet Engineer",
  "llm-post-training-engineer": "LLM Post-Training Engineer",
  "mcp-builder": "MCP Builder",
  "minimal-change-engineer": "Minimal Change Engineer",
  "mobile-app-builder": "Mobile App Builder",
  "multi-agent-systems-architect": "Multi-Agent Systems Architect",
  "payments-billing-engineer": "Payments & Billing Engineer",
  "penetration-tester": "Penetration Tester",
  "performance-benchmarker": "Performance Benchmarker",
  "persona-walkthrough-specialist": "Persona Walkthrough Specialist",
  "privacy-engineer": "Privacy Engineer",
  "prompt-engineer": "Prompt Engineer",
  "rag-pipeline-engineer": "RAG Pipeline Engineer",
  "rapid-prototyper": "Rapid Prototyper",
  "reality-checker": "Reality Checker",
  "realtime-collaboration-engineer": "Realtime Collaboration Engineer",
  "rust-refactoring-specialist": "Rust Refactoring Specialist",
  "search-relevance-engineer": "Search Relevance Engineer",
  "secrets-credential-hygiene-engineer": "Secrets & Credential Hygiene Engineer",
  "section-508-accessibility-specialist": "Section 508 Accessibility Specialist",
  "security-architect": "Security Architect",
  "software-architect": "Software Architect",
  "sre-site-reliability-engineer": "SRE (Site Reliability Engineer)",
  "technical-writer": "Technical Writer",
  "test-automation-engineer": "Test Automation Engineer",
  "test-results-analyzer": "Test Results Analyzer",
  "threat-detection-engineer": "Threat Detection Engineer",
  "ui-designer": "UI Designer",
  "ui-finish-gate-reviewer": "UI Finish-Gate Reviewer",
  "uswds-developer": "USWDS Developer",
  "ux-architect": "UX Architect",
  "ux-researcher": "UX Researcher",
  "video-streaming-engineer": "Video Streaming Engineer",
  "visual-storyteller": "Visual Storyteller",
  "web-gis-developer": "Web GIS Developer",
  "webassembly-engineer": "WebAssembly Engineer",
  "wechat-mini-program-developer": "WeChat Mini Program Developer",
  "whimsy-injector": "Whimsy Injector",
  "workflow-architect": "Workflow Architect",
}

export interface ResolvedAgent {
  slug: string
  displayName: string
}

function normalizeKey(raw: string): string {
  return raw
    .toLowerCase()
    .trim()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

const LOOKUP = new Map<string, ResolvedAgent>()
for (const [slug, displayName] of Object.entries(AGENT_NAMES)) {
  const resolved = { slug, displayName }
  LOOKUP.set(normalizeKey(slug), resolved)
  LOOKUP.set(normalizeKey(displayName), resolved)
}
// Known shorthand used in project docs.
const a11y = LOOKUP.get("accessibility-auditor")
if (a11y) LOOKUP.set("a11y-auditor", a11y)

/**
 * Resolve a slug ("backend-architect"), display name ("Backend Architect"),
 * or loose casing/spacing/hyphen variant to the exact curated agent.
 * Returns undefined on a map miss; callers pass the raw trimmed input
 * through to OpenCode unchanged so custom agents keep working.
 */
export function resolveAgentName(raw: string): ResolvedAgent | undefined {
  if (!raw || !raw.trim()) return undefined
  return LOOKUP.get(normalizeKey(raw))
}
