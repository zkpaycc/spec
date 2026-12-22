export interface AnchorCheckExpected {
  readonly status: 'verified' | 'unsupported';
  readonly reason?:
    | 'unknown-scheme'
    | 'anchor-mismatch'
    | 'network-mismatch'
    | 'not-deployed'
    | 'code-mismatch'
    | 'upgradeable'
    | 'not-immutable';
}

export interface ProofEntry {
  readonly kind: 'payment' | 'sweep';
  readonly tx: string;
}

export interface DepositVectorCase {
  readonly name: string;
  readonly id: string;
  readonly network: string;
  readonly digest: string;
  readonly destination: string;
  readonly anchorCheck: AnchorCheckExpected;
  readonly chainRead?: Readonly<Record<string, unknown>>;
  readonly deposit: string | null;
  readonly extras?: Readonly<Record<string, unknown>>;
  readonly provedBy?: readonly ProofEntry[];
}

export interface DepositVectorFile {
  readonly fileVersion: 1;
  readonly scheme: string;
  readonly network: string;
  readonly anchor: string;
  readonly generatedFrom: string;
  readonly cases: readonly DepositVectorCase[];
}

export interface DriverContext {
  readonly scheme: string;
  readonly network: string;
  readonly rpcUrl: string;
  readonly generatedFrom: string;
  readonly repoRoot: string;
  readonly contractsDir: string;
}

export interface DepositVectorFamilyDriver {
  readonly scheme: string;
  generateNetworkFile(ctx: DriverContext): Promise<DepositVectorFile>;
}
