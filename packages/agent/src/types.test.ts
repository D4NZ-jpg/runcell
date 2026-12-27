import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type {
  StreamRun,
  ToolDefinition,
  ToolExecuteContext,
  UIMessageStreamOptions,
} from './index.js';

const source = ts.createSourceFile(
  'types.ts',
  readFileSync(new URL('./types.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest,
  true,
);

function documentation(node: ts.Node): string {
  return ts
    .getJSDocCommentsAndTags(node)
    .filter(ts.isJSDoc)
    .map(doc => ts.getTextOfJSDocComment(doc.comment))
    .join('\n');
}

describe('public type exports', () => {
  it('exports the options accepted by the UI message stream methods', () => {
    expectTypeOf<
      Parameters<StreamRun<unknown>['toUIMessageStream']>[0]
    >().toEqualTypeOf<UIMessageStreamOptions | undefined>();
    expectTypeOf<
      Parameters<StreamRun<unknown>['toUIMessageStreamResponse']>[0]
    >().toEqualTypeOf<(UIMessageStreamOptions & ResponseInit) | undefined>();
  });

  it('accepts tools with and without the execute context', () => {
    expectTypeOf<Parameters<ToolDefinition['execute']>[1]>().toEqualTypeOf<
      ToolExecuteContext | undefined
    >();
    expectTypeOf<(input: unknown) => unknown>().toExtend<
      ToolDefinition['execute']
    >();
    expectTypeOf<
      (input: unknown, context: ToolExecuteContext) => unknown
    >().toExtend<ToolDefinition['execute']>();
  });
});

describe('public type documentation', () => {
  it('attaches the host-side tool documentation to ToolDefinition', () => {
    const tool = source.statements.find(
      statement =>
        ts.isInterfaceDeclaration(statement) &&
        statement.name.text === 'ToolDefinition',
    );
    expect(tool).toBeDefined();
    expect(tool && documentation(tool)).toContain(
      'A host-side tool the agent can call.',
    );

    const schema = source.statements.find(
      statement =>
        ts.isTypeAliasDeclaration(statement) &&
        statement.name.text === 'AgentSchema',
    );
    expect(schema).toBeDefined();
    expect(schema && documentation(schema)).not.toContain('host-side tool');
  });

  it('documents run concurrency as selection on the existing limiter', () => {
    const run = source.statements.find(
      (statement): statement is ts.InterfaceDeclaration =>
        ts.isInterfaceDeclaration(statement) &&
        statement.name.text === 'RunOptionsBase',
    );
    const concurrency = run?.members.find(
      member => member.name?.getText(source) === 'concurrency',
    );
    expect(concurrency).toBeDefined();
    const docs = concurrency && documentation(concurrency);
    expect(docs).toContain("agent's or inherited limiter");
    expect(docs).not.toContain('limiter on the run');
    expect(docs).toContain('another agent');
  });
});
