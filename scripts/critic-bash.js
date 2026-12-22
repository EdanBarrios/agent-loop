#!/usr/bin/env node
// Usage: node scripts/critic-bash.js < <PreToolUse hook input as JSON>
// The PreToolUse hook of claude/agents/loop-critic.md: blocks the critic's Bash commands that change the repository,
// GitHub or the project's packages. The rules are in claude/lib/criticbash.js. A guard against mistakes, not a sandbox.
// Exit codes: 0 the command may run, 2 it is blocked (one line on stderr says why; Claude Code hands it to the agent).
// Input that is not JSON is blocked too, and so is a command the parser fails on; input without a Bash command is not this
// hook's business and passes.
// Reads or writes: reads stdin only.
import { readFileSync } from 'node:fs';
import { criticBashProblem } from '../claude/lib/criticbash.js';

function block(reason) {
  console.error(reason);
  process.exit(2);
}

let input = null;
try {
  input = JSON.parse(readFileSync(0, 'utf8'));
} catch {
  block('critic-bash: blocked: the hook input is not JSON');
}
const command = input?.tool_input?.command;
if (typeof command === 'string' && (input.tool_name ?? 'Bash') === 'Bash') {
  let problem = null;
  try {
    problem = criticBashProblem(command);
  } catch (e) {
    // Claude Code runs the command on any exit code but 2, so an error here must not end the script with 1.
    problem = `critic-bash: blocked: the command could not be read (${e instanceof Error ? e.name : 'error'}); run it in simpler parts`;
  }
  if (problem) block(problem);
}
