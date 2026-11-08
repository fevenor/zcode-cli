import path from "node:path";

/** Prompt commands intentionally run a model turn. Semantics follow official bootstrap
 * builtin-prompt-command.ts and builtin-workflow-command.ts (a9fe401e). */
export function initPrompt(cwd: string, instructions: string): string {
  return [
    "The user invoked /init to create or update repository instructions.",
    `Workspace: ${cwd}\nTarget: ${path.join(cwd, "AGENTS.md")}`,
    "First check .zcode/AGENTS.md and .agents/AGENTS.md. If either exists, report its path and stop without creating another instructions file.",
    "Inspect the repository with read-only tools before writing. Discover its real build, test, lint, architecture and contribution requirements. Do not invent commands.",
    "If AGENTS.md exists, read and edit it carefully, preserving existing requirements. Otherwise create AGENTS.md at the workspace root. Never write a user-wide instructions file.",
    "Keep the file concise and specific to this project. Include useful commands, architecture boundaries, conventions, gotchas and documentation pointers. Summarize what you changed after the file operation succeeds.",
    ...(instructions ? [`Additional user instructions:\n${instructions}`] : []),
  ].join("\n\n");
}
export function workflowPrompt(task: string): string {
  return [
    "The user invoked /workflow to design and launch a dynamic workflow.",
    "Load the dynamic-workflows skill first. Decide the subagent topology, shared context and expected results before writing code. Write the workflow script and call CreateWorkflow. This command uses the dynamic workflow service; do not substitute the legacy Workflow or Agent tool.",
    `User request:\n${task}`,
    "Report the actual run identity and progress. If the skill or tool is unavailable, explain the concrete missing capability without claiming a workflow was launched.",
  ].join("\n\n");
}
