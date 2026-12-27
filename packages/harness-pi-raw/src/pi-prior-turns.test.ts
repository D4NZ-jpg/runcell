import { describe, expect, it } from 'vitest';
import { priorTurnsFit } from './pi-prior-turns';

describe('priorTurnsFit', () => {
  const conversation = (bytes: number) => ({
    turns: [
      { role: 'user' as const, text: 'a'.repeat(bytes / 2) },
      { role: 'assistant' as const, text: 'b'.repeat(bytes / 2 - 4) },
    ],
    prompt: 'last',
  });

  it('accepts a conversation of up to half the context window', () => {
    expect(priorTurnsFit(conversation(2_000), 1_000)).toBe(true);
    expect(priorTurnsFit(conversation(2_004), 1_000)).toBe(false);
  });

  it('counts UTF-8 bytes, not characters', () => {
    const turns = [{ role: 'user' as const, text: '語'.repeat(1_000) }];
    expect(priorTurnsFit({ turns, prompt: '' }, 1_000)).toBe(false);
  });

  it('rejects a model with an unknown context window', () => {
    expect(priorTurnsFit(conversation(8), undefined)).toBe(false);
    expect(priorTurnsFit(conversation(8), 0)).toBe(false);
  });
});
