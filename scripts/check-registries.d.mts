export interface RegistryError {
  readonly line: number;
  readonly message: string;
}

export interface FamilyRow {
  readonly code: string;
  readonly codeNum: number;
  readonly name: string;
  readonly status: string;
  readonly networkRef: string;
  readonly line: number;
}

export interface TermRow {
  readonly tag: string;
  readonly tagNum: number;
  readonly name: string;
  readonly range: string;
  readonly value: string;
  readonly line: number;
}

export function parseFamiliesCsv(
  raw: string,
  fileLabel?: string,
): { readonly rows: FamilyRow[]; readonly errors: RegistryError[] };

export function parseTermsCsv(
  raw: string,
  fileLabel?: string,
): { readonly rows: TermRow[]; readonly errors: RegistryError[] };

export function checkFamiliesAppendOnly(
  baseRows: readonly FamilyRow[],
  headRows: readonly FamilyRow[],
  fileLabel?: string,
): RegistryError[];

export function checkTermsAppendOnly(
  baseRows: readonly TermRow[],
  headRows: readonly TermRow[],
  fileLabel?: string,
): RegistryError[];

export function resolveBaselineCommit(
  repoRoot: string,
  options?: {
    readonly baseRef?: string | undefined;
    readonly env?: NodeJS.ProcessEnv | undefined;
  },
): string | null;

export function validateRegistries(options?: {
  readonly repoRoot?: string | undefined;
  readonly baseRef?: string | undefined;
  readonly skipGit?: boolean | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}): {
  readonly ok: boolean;
  readonly baseline: string | null;
  readonly errors: RegistryError[];
};
