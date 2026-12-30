import { describe, expect, it } from 'vitest';
import {
  extractAssistantText,
  getPiTerminalError,
  parseNativeEvent,
  streamedToolName,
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

describe('streamedToolName', () => {
  const update = (type: string, contentIndex: number) => ({
    type: 'message_update',
    assistantMessageEvent: { type, contentIndex },
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'x' }, { type: 'toolCall', name: 'bash' }],
    },
  });

  it('names the tool of a call that is being written', () => {
    expect(streamedToolName(update('toolcall_start', 1))).toBe('bash');
    expect(streamedToolName(update('toolcall_delta', 1))).toBe('bash');
  });

  it('ignores text, unknown parts and other events', () => {
    expect(streamedToolName(update('text_delta', 1))).toBeUndefined();
    expect(streamedToolName(update('toolcall_start', 0))).toBeUndefined();
    expect(streamedToolName(update('toolcall_start', 7))).toBeUndefined();
    expect(streamedToolName({ type: 'tool_execution_start' })).toBeUndefined();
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
