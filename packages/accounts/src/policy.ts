/** What a run that a tool starts takes over from the run of that tool. */
export interface SubagentPolicy {
  /**
   * `inherit`: the account of the parent run, while it can serve a run, even
   * when it is full. `select`: its own account. Defaults to `select`.
   */
  account?: 'inherit' | 'select';
  /**
   * `inherit`: the workload of the parent run. `select`: the one of its own
   * `credentials()` call. Defaults to `select`.
   */
  workload?: 'inherit' | 'select';
}

const CHOICES = ['inherit', 'select'];

function assertObject(name: string, value: unknown): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(
      `"${name}" must be an object, received: ${JSON.stringify(value)}.`,
    );
  }
}

export function validateSubagentPolicy(
  policy: SubagentPolicy = {},
): Required<SubagentPolicy> {
  assertObject('subagents', policy);
  const { account = 'select', workload = 'select' } = policy;
  for (const [name, value] of Object.entries({ account, workload })) {
    if (!CHOICES.includes(value)) {
      throw new Error(
        `"subagents.${name}" must be one of ${CHOICES.join(', ')}, received: ${JSON.stringify(value)}.`,
      );
    }
  }
  return { account, workload };
}
