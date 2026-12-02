#!/usr/bin/env node
/** Minimal print-mode host: it executes project hooks and emits controlled stream frames. */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const option = name => args[args.indexOf(name) + 1];
const id = option('--session-id');
const tools = option('--tools') ? option('--tools').split(',') : [];
if (process.env.FAKE_EXTRA) tools.push('UnexpectedTool');
const settings = JSON.parse(readFileSync('.claude/settings.json', 'utf8'));
const guard = JSON.parse(readFileSync('.inbox-probe-guard.json', 'utf8'));
const emit = value => process.stdout.write(`${JSON.stringify(value)}\n`);
const invoke = (event, payload, env = process.env) => spawnSync(settings.hooks[event][0].hooks[0].command, { shell: true, input: JSON.stringify(payload), encoding: 'utf8', env });
let initialized = false;
createInterface({ input: process.stdin }).on('line', line => {
  // Print-mode initialization begins only when the first input message arrives.
  if (!initialized) {
    initialized = true;
    if (settings.hooks.SessionStart) {
      const result = invoke('SessionStart', { session_id: id }, { ...process.env, CLAUDE_CODE_MESSAGING_SOCKET: process.env.FAKE_SOCKET ?? join(process.cwd(), 'socket'), CLAUDE_CODE_MESSAGING_TOKEN: 'token' });
      if (result.status !== 0) process.exit(2);
    }
    emit({ type: 'system', subtype: 'init', session_id: process.env.FAKE_FOREIGN && settings.hooks.SessionStart ? 'foreign' : id, claude_code_version: '2.1.333', tools });
    if (process.env.FAKE_READY) writeFileSync(process.env.FAKE_READY, 'ready');
  }
  if (process.env.FAKE_WAIT) return;
  const prompt = JSON.parse(line).message.content;
  if (process.env.FAKE_ALIAS && guard.role === 'subagent-target' && prompt.includes('Task tool')) {
    const result = invoke('PreToolUse', { session_id: id, tool_name: 'Agent', tool_input: { subagent_type: 'inbox-sleeper' } });
    if (JSON.parse(result.stdout).hookSpecificOutput.permissionDecision !== 'allow') process.exit(4);
    emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task', name: 'Agent' }] } });
    emit({ type: 'assistant', parent_tool_use_id: 'task', message: { content: [{ type: 'tool_use', id: 'bash', name: 'Bash', input: { command: 'sleep 20' } }] } });
    setTimeout(() => {
      emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'task', content: 'complete' }] } });
      emit({ type: 'result', subtype: 'success', is_error: false });
      process.exit(0);
    }, 1600);
    return;
  }
  if (process.env.FAKE_BARRIER && guard.role === 'subagent-target' && prompt.includes('Task tool')) {
    invoke('PreToolUse', { session_id: id, tool_name: 'Task', tool_input: { subagent_type: 'inbox-sleeper' } });
    emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task', name: 'Task', input: { prompt: 'private-marker' } }] } });
    process.exit(0);
  }
  if (['sender', 'sender-deny'].includes(guard.role) && prompt.includes('Call SendMessage')) {
    if (!prompt.includes(guard.target) || !prompt.includes(guard.message)) process.exit(3);
    const payload = { session_id: id, tool_use_id: process.env.FAKE_GUARD_ID ? 'different' : 'send', tool_name: 'SendMessage', tool_input: { to: process.env.FAKE_WRONG ? 'uds:/foreign' : guard.target, message: guard.message } };
    const skipped = process.env.FAKE_NO_GUARD || process.env.FAKE_SKIP_HOOK;
    let result = skipped ? null : invoke('PreToolUse', payload);
    const decision = result ? JSON.parse(result.stdout).hookSpecificOutput.permissionDecision : null;
    const preapproved = args.includes('--allowedTools') && option('--allowedTools').split(',').includes('SendMessage');
    const authorized = decision === 'allow' || (decision === null && preapproved) || Boolean(process.env.FAKE_BYPASS);
    if (!authorized) {
      emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'send', name: 'SendMessage', input: { to: guard.target } }] } });
      if (!process.env.FAKE_DENIAL_ONLY) emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'send', is_error: !process.env.FAKE_CONFLICT, content: process.env.FAKE_STRUCTURED_DENIAL ? '{"success":false}' : process.env.FAKE_CONFLICT ? '{"success":true}' : '' }] } });
      emit({ type: 'result', subtype: 'success', is_error: false, permission_denials: [{ tool_name: 'SendMessage', tool_use_id: 'send' }] });
      return;
    }
    if (process.env.FAKE_REPEAT) {
      result = invoke('PreToolUse', { ...payload, tool_use_id: 'second' });
      if (JSON.parse(result.stdout).hookSpecificOutput.permissionDecision !== 'allow') process.exit(4);
    }
    if (process.env.FAKE_MISMATCH) {
      emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'send', name: 'SendMessage', input: { to: guard.target } }] } });
      emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'other', content: '{}' }] } });
      emit({ type: 'result', subtype: 'success', is_error: false });
      return;
    }
    writeFileSync(process.env.FAKE_SENT, 'sent');
    const call = { type: 'tool_use', id: 'send', name: 'SendMessage', input: { to: process.env.FAKE_WRONG ? 'uds:/foreign' : guard.target, message: guard.message } };
    emit({ type: 'assistant', message: { content: process.env.FAKE_REPEAT ? [call, { ...call, id: 'second' }] : [call] } });
    emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'send', content: JSON.stringify({ success: Boolean(process.env.FAKE_SUCCESS || process.env.FAKE_BYPASS), message: 'ENOENT' }) }] } });
  }
  emit({ type: 'result', subtype: 'success', is_error: false });
  if (process.env.FAKE_SELF_CHECK && guard.role === 'target') setTimeout(() => process.exit(0), 2000);
});
