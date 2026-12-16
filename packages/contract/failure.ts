// Failure taxonomy, ported in shape from poteto-noodle internal/failure/taxonomy.go: every failure names who owns the
// fix, how far it reaches, whether execution may go on, and its class. A class the table does not know is hard: a new
// or unmigrated class never silently becomes retryable.

export type FailureOwner = 'backend' | 'agent' | 'runtime' | 'third_party';
export type FailureScope = 'system' | 'order' | 'stage' | 'session';
export type FailureRecoverability = 'hard' | 'recoverable' | 'degrade';

export interface Failure {
  readonly class: string;
  readonly owner: FailureOwner;
  readonly scope: FailureScope;
  readonly recoverability: FailureRecoverability;
  /** False when the class was not in the table and the hard fallback applied. */
  readonly known: boolean;
}

export type FailureTable = Readonly<Record<string, Omit<Failure, 'class' | 'known'>>>;

/** noodle's six classes. */
export const NOODLE_CLASSES: FailureTable = {
  backend_invariant: { owner: 'backend', scope: 'system', recoverability: 'hard' },
  backend_recoverable: { owner: 'backend', scope: 'order', recoverability: 'recoverable' },
  agent_mistake: { owner: 'agent', scope: 'stage', recoverability: 'recoverable' },
  agent_start_unrecoverable: { owner: 'runtime', scope: 'session', recoverability: 'hard' },
  agent_start_retryable: { owner: 'runtime', scope: 'session', recoverability: 'recoverable' },
  warning_only: { owner: 'backend', scope: 'stage', recoverability: 'degrade' },
};

const UNKNOWN_FALLBACK = { owner: 'runtime', scope: 'system', recoverability: 'hard' } as const;

export function createFailureTaxonomy(table: FailureTable = NOODLE_CLASSES): {
  readonly classify: (cls: string) => Failure;
  readonly classes: readonly string[];
} {
  const own = new Map(Object.entries(table));
  return {
    classes: [...own.keys()],
    classify(cls) {
      const row = own.get(cls);
      return row ? { class: cls, ...row, known: true } : { class: cls, ...UNKNOWN_FALLBACK, known: false };
    },
  };
}
