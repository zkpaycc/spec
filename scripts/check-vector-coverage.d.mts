export declare const RULE_ID_PATTERN: RegExp;
export declare const EXCEPTIONS: Readonly<Record<string, string>>;

export declare function extractSpecRuleIds(specMarkdown: string): Set<string>;
export declare function collectVectorRuleIds(vectorsDir: string): Set<string>;
export declare function checkVectorCoverage(opts: {
  readonly specPath: string;
  readonly vectorsDir: string;
  readonly exceptions?: Readonly<Record<string, string>>;
}): {
  readonly specRules: string[];
  readonly coveredRules: string[];
  readonly errors: string[];
};
