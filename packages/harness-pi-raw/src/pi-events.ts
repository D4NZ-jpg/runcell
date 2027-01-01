/*!
 * Derived from @ai-sdk/harness-pi 1.0.0-beta.17, Copyright 2023 Vercel, Inc.
 * Licensed under the Apache License, Version 2.0. Modified by the Runcell
 * authors. See THIRD_PARTY_NOTICES.md in the runcell package.
 */
import { z } from 'zod';

/**
 * Pi `session.subscribe` emits a discriminated union of events. The exact
 * shape evolves with Pi versions; we accept the events with `passthrough()`
 * and extract only the fields we recognise. The `type` field is required
 * and stringly-typed because Pi may add new types we want to ignore.
 */
export const piSessionEventSchema = z
  .object({
    type: z.string(),
    assistantMessageEvent: z
      .object({
        type: z.string().optional(),
        delta: z.string().optional(),
      })
      .passthrough()
      .optional(),
    toolCallId: z.string().optional(),
    toolName: z.string().optional(),
    args: z.unknown().optional(),
    result: z.unknown().optional(),
    isError: z.boolean().optional(),
    // Compaction events (`compaction_start` / `compaction_end`). `result` (a
    // `CompactionResult`) rides the shared `result` field above; `reason`
    // distinguishes manual vs automatic (threshold/overflow) compaction.
    reason: z.string().optional(),
    aborted: z.boolean().optional(),
    // Auto-retry events (`auto_retry_start` / `auto_retry_end`). `success`
    // says whether the retried attempt recovered; `finalError` carries the
    // last attempt's error when it did not.
    success: z.boolean().optional(),
    finalError: z.string().optional(),
    message: z
      .object({
        role: z.string().optional(),
        content: z.unknown().optional(),
        stopReason: z.string().optional(),
        errorMessage: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export type PiSessionEvent = z.infer<typeof piSessionEventSchema>;

/**
 * Decode an unknown raw event into a `PiSessionEvent` if it looks like one.
 * Returns `undefined` if it doesn't parse so the caller can skip it.
 */
export function parseNativeEvent(raw: unknown): PiSessionEvent | undefined {
  const parsed = piSessionEventSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/** The tool call that the model is writing in this event. */
export function streamedToolCall(event: PiSessionEvent):
  | {
      name: string;
      /** Partial until `isComplete`. */
      arguments: unknown;
      isComplete: boolean;
    }
  | undefined {
  const update = event.assistantMessageEvent;
  if (
    event.type !== 'message_update' ||
    !update?.type?.startsWith('toolcall_') ||
    typeof update.contentIndex !== 'number' ||
    !Array.isArray(event.message?.content)
  ) {
    return undefined;
  }
  const call = event.message.content[update.contentIndex] as
    { name?: unknown; arguments?: unknown } | undefined;
  if (typeof call?.name !== 'string') return undefined;
  return {
    name: call.name,
    arguments: call.arguments,
    isComplete: update.type === 'toolcall_end',
  };
}

/**
 * Detect whether a Pi event signals a terminal error for the current turn.
 * Returns the error message if so. Mirrors the original adapter's
 * `getPiTerminalError`.
 */
export function getPiTerminalError(event: PiSessionEvent): string | undefined {
  const messageError = event.message?.errorMessage?.trim();
  if (messageError) {
    return messageError;
  }

  const stopReason = event.message?.stopReason?.trim();
  return stopReason === 'error' || stopReason === 'aborted'
    ? stopReason
    : undefined;
}

/** Pull the assistant text from a `turn_end` / `message_end` event payload. */
export function extractAssistantText(
  message: PiSessionEvent['message'],
): string {
  if (!message || message.role !== 'assistant') {
    return '';
  }

  if (typeof message.content === 'string') {
    return message.content;
  }

  if (!Array.isArray(message.content)) {
    return '';
  }

  return message.content
    .flatMap(part => {
      if (!part || typeof part !== 'object') {
        return [];
      }
      const contentPart = part as Record<string, unknown>;
      return contentPart.type === 'text' && typeof contentPart.text === 'string'
        ? [contentPart.text]
        : [];
    })
    .join('');
}
