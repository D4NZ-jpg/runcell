/*!
 * Derived from @ai-sdk/harness-pi 1.0.0-beta.17, Copyright 2023 Vercel, Inc.
 * Licensed under the Apache License, Version 2.0. Modified by the Runcell
 * authors. See THIRD_PARTY_NOTICES.md in the runcell package.
 */
import { describe, expect, it } from 'vitest';
import { HarnessCapabilityUnsupportedError } from '@ai-sdk/harness';
import {
  extractUserText,
  frameInstructions,
  serializeToolOutput,
  shellQuote,
} from './pi-utils';

describe('frameInstructions', () => {
  it('wraps instructions as system guidance and fences the user text', () => {
    const framed = frameInstructions('Use turbo build.', 'do the thing');
    expect(framed).toContain('<session-instructions>');
    expect(framed).toContain('Use turbo build.');
    expect(framed).toContain('</session-instructions>');
    expect(framed).toContain('<user-message>\ndo the thing\n</user-message>');
    expect(framed).toMatch(/not a message from the user/i);
    // Instructions must come before the user message.
    expect(framed.indexOf('<session-instructions>')).toBeLessThan(
      framed.indexOf('<user-message>'),
    );
  });
});

describe('extractUserText', () => {
  it('returns the string prompt verbatim', () => {
    expect(extractUserText('hello there')).toBe('hello there');
  });

  it('joins multiple text parts with double newlines', () => {
    const text = extractUserText({
      role: 'user',
      content: [
        { type: 'text', text: 'first' },
        { type: 'text', text: 'second' },
      ],
    });
    expect(text).toBe('first\n\nsecond');
  });

  it('handles a single string content', () => {
    expect(extractUserText({ role: 'user', content: 'just text' })).toBe(
      'just text',
    );
  });

  it('throws HarnessCapabilityUnsupportedError on non-text parts', () => {
    expect(() =>
      extractUserText({
        role: 'user',
        content: [
          { type: 'text', text: 'before' },
          {
            type: 'image',
            image: new Uint8Array([1, 2]),
            mediaType: 'image/png',
          },
        ],
      }),
    ).toThrowError(HarnessCapabilityUnsupportedError);
  });
});

describe('shellQuote', () => {
  it('wraps simple values in single quotes', () => {
    expect(shellQuote('hello')).toBe(`'hello'`);
  });

  it('escapes embedded single quotes', () => {
    expect(shellQuote(`it's`)).toBe(`'it'\\''s'`);
  });

  it('handles empty strings', () => {
    expect(shellQuote('')).toBe(`''`);
  });
});

describe('serializeToolOutput', () => {
  it('returns strings unchanged', () => {
    expect(serializeToolOutput('hello')).toBe('hello');
  });

  it('JSON-stringifies objects', () => {
    expect(serializeToolOutput({ a: 1 })).toBe('{"a":1}');
  });

  it('returns "null" for undefined', () => {
    expect(serializeToolOutput(undefined)).toBe('null');
  });
});
