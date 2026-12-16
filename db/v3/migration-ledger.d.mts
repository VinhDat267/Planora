import type pg from 'pg';

export interface BaselineFileEntry {
  filename: string;
  sha256: string;
}

export interface BaselineConstraintSpec {
  schema: string;
  table: string;
  constraint: string;
  column: string;
  constraintDef: string;
}

export interface BaselineManifest {
  version: string;
  postgresServerVersion?: string;
  files: BaselineFileEntry[];
  landmarkTables: string[];
  landmarkColumns?: Array<{ schema?: string; table: string; column: string }>;
  schedulesKindCheck: {
    schema: string;
    table: string;
    constraint: string;
    requiredTokens: string[];
  };
  validatedConstraints: BaselineConstraintSpec[];
}

export interface VerifyBaselineOptions {
  schema?: string;
}

export interface ApplyPendingOptions {
  baselineManifest?: BaselineManifest;
  onApplied?: (filename: string) => void;
  schema?: string;
}

export interface ApplyPendingResult {
  mode: 'fresh' | 'bootstrapped' | 'incremental';
  applied: string[];
  bootstrapped: boolean;
}

export declare function normalizeSqlForHash(raw: string | Buffer): string;
export declare function computeMigrationSha256(raw: string | Buffer): string;
export declare function normalizeConstraintDef(def: string): string;
export declare function loadBaselineManifest(directory?: string): Promise<BaselineManifest>;
export declare function verifyBaseline(
  client: pg.PoolClient | pg.Client | pg.Pool,
  baselineManifest?: BaselineManifest,
  options?: VerifyBaselineOptions,
): Promise<void>;
export declare function applyPending(
  client: pg.PoolClient | pg.Client,
  directory: string,
  options?: ApplyPendingOptions,
): Promise<ApplyPendingResult>;
