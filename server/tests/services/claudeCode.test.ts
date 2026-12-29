import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { AIService } from '../../src/services/AIService.js';
import { IconicSceneService } from '../../src/services/IconicSceneService.js';
import { channelRoutes } from '../../src/routes/channels.js';
import { getIconicScenes } from '../../src/db/queries.js';
import { createTestDb } from '../helpers/setup.js';

// Runs a stand-in `claude` found on PATH, so the real spawn, stdin and environment are exercised.
let dir: string;
const claude = { provider: 'claude' as const };

function fakeClaude(reply: object, status: object = { loggedIn: true, authMethod: 'claude.ai' }, exitCode = 0) {
  writeFileSync(path.join(dir, 'claude'), `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === 'auth') { console.log(${JSON.stringify(JSON.stringify(status))}); process.exit(0); }
const stdin = fs.readFileSync(0, 'utf8');
fs.writeFileSync(${JSON.stringify(path.join(dir, 'call.json'))}, JSON.stringify({ args, stdin, env: process.env }));
console.log(${JSON.stringify(JSON.stringify(reply))});
process.exitCode = ${exitCode};
`, { mode: 0o755 });
}
const lastCall = () => JSON.parse(readFileSync(path.join(dir, 'call.json'), 'utf8'));

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'prevue-claude-'));
  vi.stubEnv('PATH', dir);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('Claude Code provider', () => {
  it('sends the prompt on stdin with tools off, and never passes an API key', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-should-not-be-used');
    vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '1');
    fakeClaude({ is_error: false, result: '```json\n{"summary":"Sharks."}\n```' });

    const summary = await new AIService().generateCatchUpSummary('Jaws', 1975, 30, 124, claude);

    expect(summary).toBe('Sharks.');
    const { args, stdin, env } = lastCall();
    expect(stdin).toContain('Movie: "Jaws" (1975)');
    expect(args).toContain('--model=opus');
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
  });

  it('does not save blank results when the plan limit is reached', async () => {
    fakeClaude({ is_error: true, result: 'limit reached' }, undefined, 1);
    const db = createTestDb();
    const ai = new AIService();

    await expect(ai.getBatchProgramFacts([{ key: 'm', label: 'Jaws' }], claude)).rejects.toThrow('limit reached');
    await new IconicSceneService(db, ai).generateForMovies(
      [{ mediaItemId: 'm', title: 'Jaws', year: 1975, durationMinutes: 124 }], claude,
    );
    expect(getIconicScenes(db, 'm')).toBeNull();
  });

  it('is available only when signed in with a plan', async () => {
    const ai = new AIService();
    expect(await ai.isAvailableWith(claude)).toBe(false); // not installed
    fakeClaude({}, { loggedIn: false, authMethod: 'none' });
    expect(await ai.isAvailableWith(claude)).toBe(false);
    fakeClaude({}, { loggedIn: true, authMethod: 'api_key' });
    expect(await ai.isAvailableWith(claude)).toBe(false);
    fakeClaude({});
    expect(await ai.isAvailableWith(claude)).toBe(true);
  });

  it('switches provider and keeps a separate model for each', async () => {
    fakeClaude({});
    const app = express().use(express.json()).use('/api/channels', channelRoutes);
    app.locals.db = createTestDb();
    const put = (body: object) => request(app).put('/api/channels/ai/config').send(body);

    await put({ model: 'some/openrouter-model' });
    expect((await put({ provider: 'claude' })).body).toMatchObject({ provider: 'claude', model: 'opus', available: true });
    await put({ model: 'sonnet' });
    expect((await put({ provider: 'openrouter' })).body).toMatchObject({ provider: 'openrouter', model: 'some/openrouter-model' });
    expect((await put({ provider: 'claude' })).body.model).toBe('sonnet');
    expect((await put({ provider: 'other' })).status).toBe(400);
  });
});
