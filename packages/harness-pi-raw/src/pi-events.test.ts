/*!
 * Derived from @ai-sdk/harness-pi 1.0.0-beta.17, Copyright 2023 Vercel, Inc.
 * Licensed under the Apache License, Version 2.0. Modified by the Runcell
 * authors. See THIRD_PARTY_NOTICES.md in the runcell package.
 */
import { describe, expect, it } from 'vitest';
import {
  extractAssistantText,
  getPiTerminalError,
  parseNativeEvent,
  streamedToolCall,
} from './pi-events';

describe('parseNativeEvent', () => {
  it('parses a well-formed event', () => {
    const event = parseNativeEvent({ type: 'turn_start' });
    expect(event?.type).toBe('turn_start');
  });

  it('passes unknown fields through', () => {
    const event = parseNativeEvent({ type: 'custom', extra: { nested: true } });
    expect(event).toMatchObject({ type: 'custom', extra: { nested: true } });
  });

  it('returns undefined for malformed input', () => {
    expect(parseNativeEvent(null)).toBeUndefined();
    expect(parseNativeEvent({})).toBeUndefined();
    expect(parseNativeEvent({ type: 42 })).toBeUndefined();
  });
});

describe('streamedToolCall', () => {
  const update = (type: string, contentIndex: number) => ({
    type: 'message_update',
    assistantMessageEvent: { type, contentIndex },
    message: {
      role: 'assistant',
      content: [
        { type: 'text', text: 'x' },
        { type: 'toolCall', name: 'read', arguments: { file_path: 'a' } },
      ],
    },
  });

  it('returns the call that is being written', () => {
    const call = { name: 'read', arguments: { file_path: 'a' } };
    for (const type of ['toolcall_start', 'toolcall_delta']) {
      expect(streamedToolCall(update(type, 1))).toEqual({
        ...call,
        isComplete: false,
      });
    }
    expect(streamedToolCall(update('toolcall_end', 1))).toEqual({
      ...call,
      isComplete: true,
    });
  });

  it('ignores text, unknown parts and other events', () => {
    expect(streamedToolCall(update('text_delta', 1))).toBeUndefined();
    expect(streamedToolCall(update('toolcall_start', 0))).toBeUndefined();
    expect(streamedToolCall(update('toolcall_start', 7))).toBeUndefined();
    expect(streamedToolCall({ type: 'tool_execution_start' })).toBeUndefined();
  });
});

describe('getPiTerminalError', () => {
  it('returns stopReason when it is error/aborted', () => {
    expect(
      getPiTerminalError({
        type: 'message_end',
        message: { stopReason: 'error' },
      } as never),
    ).toBe('error');
    expect(
      getPiTerminalError({
        type: 'message_end',
        message: { stopReason: 'aborted' },
      } as never),
    ).toBe('aborted');
  });

  it('ignores non-terminal stopReasons', () => {
    expect(
      getPiTerminalError({
        type: 'message_end',
        message: { stopReason: 'tool_use' },
      } as never),
    ).toBeUndefined();
  });

  it('extracts message.errorMessage', () => {
    expect(
      getPiTerminalError({
        type: 'x',
        message: { errorMessage: 'msg' },
      } as never),
    ).toBe('msg');
  });

  it('returns undefined for normal events', () => {
    expect(getPiTerminalError({ type: 'text_delta' } as never)).toBeUndefined();
  });
});

describe('extractAssistantText', () => {
  it('returns "" when no message', () => {
    expect(extractAssistantText(undefined)).toBe('');
  });

  it('returns "" for non-assistant messages', () => {
    expect(extractAssistantText({ role: 'user', content: 'hi' } as never)).toBe(
      '',
    );
  });

  it('returns string content directly', () => {
    expect(
      extractAssistantText({ role: 'assistant', content: 'hello' } as never),
    ).toBe('hello');
  });

  it('concatenates text parts from array content', () => {
    expect(
      extractAssistantText({
        role: 'assistant',
        content: [
          { type: 'text', text: 'one' },
          { type: 'tool_use', name: 'bash' },
          { type: 'text', text: 'two' },
        ],
      } as never),
    ).toBe('onetwo');
  });
});
