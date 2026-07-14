// bootstrap-skills IR — v0.2 (see spec/v0.2.md)
// M0 populates `modules` only; the rest of the shape is declared so later milestones slot in.

export const SCHEMA_VERSION = '0.2.0';

export type Method = 'extracted' | 'inferred';
export interface Provenance {
  method: Method;
  evidence: string[];
  confidence?: number;
}

// --- Coarse scaffolding (Discover / M0) ---
export type ModuleRole = 'frontend' | 'backend' | 'shared' | 'tool' | 'unknown';
export type PackageManager = 'npm' | 'yarn' | 'pnpm' | 'bun';
export type Framework = 'next' | 'react-router' | 'express' | 'nestjs';

/** Whether a module is real product code or auxiliary (kept in IR, collapsed in the headline). */
export type ModuleSignificance = 'product' | 'example' | 'fixture' | 'docs';

export interface Module {
  id: string;
  name: string;
  path: string; // relative to target root ('.' for the root package)
  role: ModuleRole;
  significance: ModuleSignificance;
  packageManager?: PackageManager;
  private?: boolean;
  frameworks: Framework[];
  provenance: Provenance;
}

// --- Substrate (M1) ---
export type FileRole = 'source' | 'config' | 'test' | 'generated' | 'entrypoint';
export interface FileNode {
  id: string;
  path: string;
  moduleId?: string;
  roles: FileRole[];
  unused?: Provenance;
}
export interface FileEdge {
  from: string;
  to: string;
  kind: 'import';
  dynamic?: boolean;
}

// --- Units (M2/M3) ---
export type UnitKind = 'feature' | 'shared-block' | 'service' | 'app-shell' | 'unknown';
export interface Unit {
  id: string;
  name: string;
  kind: UnitKind;
  fileIds: string[];
  summary?: string; // one line — what it is
  description?: string; // how it works: responsibilities, key files, flow (LLM → inferred)
  connections?: string; // how it relates to other units (LLM → inferred)
  provenance: Provenance;
}

export type UnitEdgeType = 'uses' | 'contract' | 'co-change';
export interface UnitEdge {
  from: string;
  to: string;
  type: UnitEdgeType;
  weight: number; // normalized [0..1]
  detail?: string;
  provenance: Provenance;
}

export interface Contract {
  moduleId: string;
  kind: 'openapi' | 'graphql' | 'grpc' | 'package-exports';
  ref: string;
  provenance: Provenance;
}
export interface Convention {
  scope: 'global' | string;
  description: string;
  provenance: Provenance;
}

export interface IR {
  schemaVersion: string;
  target: { root: string; layout: 'monorepo' | 'multi-repo' };
  modules: Module[];
  files: FileNode[];
  fileEdges: FileEdge[];
  units: Unit[];
  unitEdges: UnitEdge[];
  contracts: Contract[];
  conventions: Convention[];
  generatedAt: string;
  sourceRevision: string;
}
