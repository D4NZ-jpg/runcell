import type { ModelRuntime } from '@earendil-works/pi-coding-agent';

type PiContext = Parameters<ModelRuntime['streamSimple']>[1];
type PiMessage = PiContext['messages'][number];
type PiSystemMessage = Extract<PiMessage, { role: 'system' }>;
type PiUserMessage = Extract<PiMessage, { role: 'user' }>;

/** Replaces the path in Pi's `cwd` section. It must be the same for every run. */
const CWD_SECTION = `<cwd>
The last <cwd> block in the user messages states the absolute path of the current working directory. Relative paths resolve against it, also the paths of project files and skills in this prompt.
</cwd>`;

/** Pi's `cwd` section, as `buildSystemPromptSections` renders it. */
const PI_CWD_SECTION = /^<cwd>\n(\/[^\n]*)\n<\/cwd>$/;

/**
 * Move the working directory from the system prompt to the user messages.
 *
 * A directory that is new on every run changes the system prompt, and with it
 * everything a provider could have read from its prompt cache. Pi records the
 * `cwd` section in the journal before the prompt of the turn that changed it,
 * so the path can go to the end of that prompt instead. The result depends
 * only on the messages up to there: a later turn sends the same text again.
 *
 * The paths Pi gives for skills and project files in the directory become
 * relative; other text can come from an extension and stays as it is. Only the
 * request changes; the journal and the session's messages stay the same. A
 * prompt an extension replaced has no sections and is sent as it is, and so is
 * a history in which an extension changed the `cwd` section, or in which a
 * later text quotes a `<cwd>` block that the model could take for the path.
 */
export function moveCwdToUserMessages(messages: PiMessage[]): PiMessage[] {
  const out: PiMessage[] = [];
  const sent = new Map<string, string | null>();
  let cwd: string | undefined;
  let unstated: string | undefined;
  let isQuotedLater = false;

  for (const message of messages) {
    if (message.role === 'user' && unstated !== undefined) {
      out.push(withCwd(message, unstated));
      unstated = undefined;
      isQuotedLater = false;
      continue;
    }
    isQuotedLater ||= quotesCwd(message);
    if (message.role !== 'system' || !message.sections) {
      out.push(message);
      continue;
    }
    const cwdSection = message.sections['cwd'];
    if (cwdSection != null) {
      const stated = PI_CWD_SECTION.exec(cwdSection)?.[1];
      if (stated === undefined) return messages;
      cwd = stated;
      unstated = stated;
    }
    const stable = withStableSections(message, cwd, sent);
    if (stable) out.push(stable);
  }
  // An extension can remove the prompt that would state the directory.
  return unstated === undefined && !isQuotedLater ? out : messages;
}

/** Providers send tool results in user messages too. */
function quotesCwd(message: PiMessage): boolean {
  if (message.role !== 'user' && message.role !== 'toolResult') return false;
  return typeof message.content === 'string'
    ? message.content.includes('<cwd>')
    : message.content.some(
        part => part.type === 'text' && part.text.includes('<cwd>'),
      );
}

/** The message without `cwd`, or nothing if it then repeats what was sent. */
function withStableSections(
  message: PiSystemMessage,
  cwd: string | undefined,
  sent: Map<string, string | null>,
): PiSystemMessage | undefined {
  const sections: Record<string, string | null> = {};
  for (const [name, section] of Object.entries(message.sections ?? {})) {
    const stable =
      section === null || cwd === undefined
        ? section
        : name === 'cwd'
          ? CWD_SECTION
          : withRelativePaths(name, section, cwd);
    if (sent.get(name) === stable) continue;
    sent.set(name, stable);
    sections[name] = stable;
  }
  const { sections: _sections, ...rest } = message;
  if (Object.keys(sections).length > 0) return { ...rest, sections };
  return message.content.length > 0 ||
    message.toolsAdded?.length ||
    message.toolsRemoved?.length
    ? rest
    : undefined;
}

/** Shorten the paths in the two sections where Pi itself writes the directory. */
function withRelativePaths(name: string, section: string, cwd: string): string {
  switch (name) {
    case 'project_context':
      return section.replaceAll(
        `<project_instructions path="${cwd}/`,
        '<project_instructions path="',
      );
    case 'skills':
      return section.replaceAll(
        `<location>${escapeXml(cwd)}/`,
        '<location>',
      );
    default:
      return section;
  }
}

/** Escapes as Pi does for skill locations. */
function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/** Apply {@link moveCwdToUserMessages} to every request of a session's runtime. */
export function installCwdInUserMessages(runtime: ModelRuntime): void {
  for (const method of ['streamSimple', 'stream'] as const) {
    const inner = runtime[method].bind(runtime) as ModelRuntime['streamSimple'];
    Object.defineProperty(runtime, method, {
      value: ((model, context, options) =>
        inner(
          model,
          { ...context, messages: moveCwdToUserMessages(context.messages) },
          options,
        )) satisfies ModelRuntime['streamSimple'],
      configurable: true,
      writable: true,
    });
  }
}

function withCwd(message: PiUserMessage, cwd: string): PiUserMessage {
  const statement = `<cwd>\n${cwd}\n</cwd>`;
  if (typeof message.content === 'string') {
    return { ...message, content: `${message.content}\n\n${statement}` };
  }
  // Extend the last text, so the message keeps its number of blocks.
  const last = message.content.map(part => part.type).lastIndexOf('text');
  return {
    ...message,
    content:
      last === -1
        ? [...message.content, { type: 'text', text: statement }]
        : message.content.map((part, index) =>
            index === last && part.type === 'text'
              ? { ...part, text: `${part.text}\n\n${statement}` }
              : part,
          ),
  };
}
