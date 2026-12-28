import { describe, expect, it } from 'vitest';
import { cachesWholeBlocks, priorTurnsFit } from './pi-prior-turns';

describe('priorTurnsFit', () => {
  const conversation = (bytes: number) => ({
    turns: [
      { role: 'user' as const, text: 'a'.repeat(bytes / 2) },
      { role: 'assistant' as const, text: 'b'.repeat(bytes / 2 - 4) },
    ],
    prompt: 'last',
  });

  it('accepts up to half of the window that is left after the reserve', () => {
    expect(priorTurnsFit(conversation(2_000), 1_200, 200)).toBe(true);
    expect(priorTurnsFit(conversation(2_004), 1_200, 200)).toBe(false);
  });

  it('counts UTF-8 bytes, not characters', () => {
    const turns = [{ role: 'user' as const, text: '語'.repeat(1_000) }];
    expect(priorTurnsFit({ turns, prompt: '' }, 1_200, 200)).toBe(false);
  });

  it('rejects a window that is unknown or smaller than the reserve', () => {
    expect(priorTurnsFit(conversation(8), 0, 200)).toBe(false);
    expect(priorTurnsFit(conversation(8), 100, 200)).toBe(false);
  });
});

describe('cachesWholeBlocks', () => {
  const markers = { cacheControlFormat: 'anthropic' } as const;

  it.each([
    { api: 'anthropic-messages', id: 'claude-sonnet-5-5' },
    { api: 'anthropic-messages', id: 'anthropic/claude-sonnet-4.6' },
    { api: 'anthropic-messages', id: '~anthropic/claude-sonnet-latest' },
    {
      api: 'bedrock-converse-stream',
      id: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
    },
    {
      api: 'openai-completions',
      id: 'anthropic/claude-haiku-4.5',
      compat: markers,
    },
  ])('is true for $id through $api', model => {
    expect(cachesWholeBlocks(model)).toBe(true);
  });

  it.each([
    { api: 'openai-responses', id: 'gpt-5.1' },
    { api: 'google-generative-ai', id: 'gemini-3-pro' },
    // Other vendors behind the APIs that also serve Claude.
    { api: 'anthropic-messages', id: 'openai/gpt-5.1' },
    { api: 'anthropic-messages', id: 'MiniMax-M3' },
    { api: 'bedrock-converse-stream', id: 'amazon.nova-pro-v1:0' },
    { api: 'openai-completions', id: 'qwen/qwen3.6-flash', compat: markers },
    // Claude behind an API without known cache markers.
    { api: 'openai-completions', id: 'anthropic/claude-haiku-4.5' },
    { api: 'pi-messages', id: 'claude-sonnet-5-5' },
    // A name that only mentions Claude.
    { api: 'anthropic-messages', id: 'not-claude-model' },
  ])('is false for $id through $api', model => {
    expect(cachesWholeBlocks(model)).toBe(false);
  });
});
