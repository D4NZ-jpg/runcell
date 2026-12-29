import { describe, expect, it } from 'vitest';
import { moveCwdToUserMessages } from './pi-cwd-prompt';

type Messages = Parameters<typeof moveCwdToUserMessages>[0];
type Message = Messages[number];

const DIR_1 = '/workspace/pi-1';
const DIR_2 = '/workspace/pi-2';

const cwdSection = (dir: string) => `<cwd>\n${dir}\n</cwd>`;
const system = (sections: Record<string, string | null>): Message => ({
  role: 'system',
  content: '',
  sections,
  timestamp: 0,
});
const user = (content: string): Message => ({
  role: 'user',
  content: [{ type: 'text', text: content }],
  timestamp: 0,
});

const firstTurn: Messages = [
  system({
    preamble: 'You are a coding assistant.',
    project_context: `<project_instructions path="${DIR_1}/AGENTS.md">`,
    cwd: cwdSection(DIR_1),
  }),
  user('one'),
];
/** What Pi adds when the thread continues in another directory. */
const secondTurn: Messages = [
  ...firstTurn,
  system({
    project_context: `<project_instructions path="${DIR_2}/AGENTS.md">`,
    cwd: cwdSection(DIR_2),
  }),
  user('two'),
];

describe('moveCwdToUserMessages', () => {
  it('states the directory at the end of the next user message', () => {
    const [prompt, message] = moveCwdToUserMessages(firstTurn);
    expect(JSON.stringify(prompt)).not.toContain(DIR_1);
    expect(prompt).toMatchObject({
      sections: { project_context: '<project_instructions path="AGENTS.md">' },
    });
    expect(message).toEqual(user(`one\n\n${cwdSection(DIR_1)}`));
  });

  it('sends a later turn as an extension without repeated sections', () => {
    const first = moveCwdToUserMessages(firstTurn);
    expect(moveCwdToUserMessages(secondTurn)).toEqual([
      ...first,
      user(`two\n\n${cwdSection(DIR_2)}`),
    ]);
  });

  it('keeps sections that changed and removals', () => {
    const [, , update] = moveCwdToUserMessages([
      ...firstTurn,
      system({
        rules: '<rules>\nNew.\n</rules>',
        project_context: null,
        cwd: cwdSection(DIR_2),
      }),
      user('two'),
    ]);
    expect(update).toEqual(
      system({ rules: '<rules>\nNew.\n</rules>', project_context: null }),
    );
  });

  it('keeps a tool change whose sections did not change', () => {
    const change = {
      ...system({ cwd: cwdSection(DIR_2) }),
      toolsRemoved: [{ name: 'read' }],
    } as Message;
    const [, , update] = moveCwdToUserMessages([
      ...firstTurn,
      change,
      user('two'),
    ]);
    expect(update).toEqual({
      role: 'system',
      content: '',
      toolsRemoved: [{ name: 'read' }],
      timestamp: 0,
    });
  });

  it('keeps string content, images, and the number of blocks', () => {
    const image = { type: 'image' as const, data: 'aa', mimeType: 'image/png' };
    const stated = (content: unknown) =>
      moveCwdToUserMessages([
        system({ cwd: cwdSection(DIR_1) }),
        { role: 'user', content, timestamp: 0 } as Message,
      ])[1]?.content;
    const statement = cwdSection(DIR_1);
    expect(stated('one')).toBe(`one\n\n${statement}`);
    expect(stated([{ type: 'text', text: 'look' }, image])).toEqual([
      { type: 'text', text: `look\n\n${statement}` },
      image,
    ]);
    expect(stated([image])).toEqual([image, { type: 'text', text: statement }]);
  });

  it('leaves a prompt without sections, and its own result, as they are', () => {
    const forced: Messages = [
      { role: 'system', content: `Work in ${DIR_1}.`, timestamp: 0 },
      user('one'),
    ];
    expect(moveCwdToUserMessages(forced)).toEqual(forced);
    const moved = moveCwdToUserMessages(secondTurn);
    expect(moveCwdToUserMessages(moved)).toEqual(moved);
  });

  it('sends the prompt as it is when no user message can state the path', () => {
    // For example after an extension removed the prompt from the context.
    const pruned: Messages = [...secondTurn.slice(0, -1)];
    expect(moveCwdToUserMessages(pruned)).toEqual(pruned);
  });

  it('does not change the messages it is given', () => {
    const before = structuredClone(secondTurn);
    moveCwdToUserMessages(secondTurn);
    expect(secondTurn).toEqual(before);
  });
});
