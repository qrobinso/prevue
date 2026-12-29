import { execFile } from 'child_process';
import { tmpdir } from 'os';

/**
 * Runs AI prompts through the Claude Code CLI that the server's owner installed and signed in to,
 * so usage counts against their own Claude plan. Prevue never offers a Claude login and never
 * reads or stores the credentials: sign-in only happens in Claude Code itself.
 */

export const DEFAULT_CLAUDE_MODEL = 'opus';

/** Claude Code is missing, signed out, out of plan usage, or was refused: retrying later can work. */
export class ClaudeUnavailableError extends Error {}

const TIMEOUT_MS = 5 * 60 * 1000;

function run(args: string[], input = ''): Promise<{ stdout: string; error: Error | null }> {
  // An API key or cloud-provider variable would silently take over from the plan and bill elsewhere.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(ANTHROPIC_|CLAUDE_CODE_USE_)/.test(name)),
  );
  return new Promise(resolve => {
    const child = execFile(
      'claude', args,
      { env, cwd: tmpdir(), timeout: TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout) => resolve({ stdout, error }),
    );
    child.stdin?.on('error', () => { /* exited before reading stdin; reported by the callback */ });
    child.stdin?.end(input);
  });
}

function parseJson(text: string): Record<string, any> | null {
  try { return JSON.parse(text); } catch { return null; }
}

/** True when Claude Code is installed and signed in with a Claude plan (not an API key). */
export async function isClaudeSignedIn(): Promise<boolean> {
  const status = parseJson((await run(['auth', 'status'])).stdout);
  return status?.loggedIn === true && ['claude.ai', 'oauth_token'].includes(status.authMethod);
}

export async function askClaude(prompt: string, model: string): Promise<string> {
  const { stdout, error } = await run([
    '-p',
    '--output-format', 'json',
    '--system-prompt', 'Follow the instructions you are given. Reply with raw JSON only: no prose, no code fences.',
    `--model=${model}`,
    '--effort', 'low',
    // Text in, text out: no tools, and none of the owner's own settings, hooks, plugins or MCP servers.
    '--tools', '',
    '--safe-mode',
    '--setting-sources', '',
    '--strict-mcp-config',
    '--no-session-persistence',
  ], prompt); // the prompt goes through stdin: a whole library is too long for an argument

  const reply = parseJson(stdout);
  if (error || !reply || reply.is_error) {
    const reason = (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
      ? 'Claude Code is not installed on the Prevue server'
      : reply?.result || (error as { killed?: boolean } | null)?.killed && 'timed out' || 'no usable reply';
    throw new ClaudeUnavailableError(`Claude error: ${reason}`);
  }
  return reply.result;
}
