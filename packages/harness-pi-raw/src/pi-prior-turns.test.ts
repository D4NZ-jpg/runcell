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
