import {
  Node,
  SyntaxKind,
  type ClassDeclaration,
  type FunctionDeclaration,
  type InterfaceDeclaration,
  type SourceFile,
  type TypeAliasDeclaration,
  type VariableDeclaration,
} from 'ts-morph';
import type { ModuleProject } from './substrate.js';
import { toId } from './substrate.js';
import type {
  FieldRef,
  FileNode,
  FrameworkSignals,
  ModelSignal,
  Module,
  Provenance,
  RouteSignal,
  SchemaSignal,
  SymbolKind,
  SymbolNode,
  SymbolRef,
  SymbolRefVia,
} from './types.js';

export interface SymbolExtraction {
  symbols: SymbolNode[];
  symbolRefs: SymbolRef[];
  frameworkSignals: FrameworkSignals;
}

const HTTP_VERBS = new Set(['get', 'post', 'put', 'delete', 'patch', 'options', 'head', 'all']);
const NEST_METHOD_DECORATORS = new Set(['Get', 'Post', 'Put', 'Delete', 'Patch', 'Options', 'Head', 'All']);
const TYPEORM_RELATION_DECORATORS = new Set(['OneToOne', 'OneToMany', 'ManyToOne', 'ManyToMany']);
const CLASS_VALIDATOR_PREFIXES = /^(Is|Min|Max|Length|Matches|IsNot|Contains|IsEnum|IsEmail|IsUUID|IsInt|IsString|IsNumber|IsBoolean|IsDate|IsOptional|ValidateNested|ArrayM)/;
const MAX_FIELDS = 60;
const EXTRACTED = (evidence: string[]): Provenance => ({ method: 'extracted', evidence });

const isPascalCase = (name: string) => /^[A-Z][A-Za-z0-9]*$/.test(name);
const isHookName = (name: string) => /^use[A-Z]/.test(name);

/**
 * Foundation extraction (deterministic, `extracted`): exported top-level symbols, cross-file
 * symbol references (from the already-walked import declarations), and framework signals
 * (express routes, Drizzle/TypeORM/Prisma models, Zod/class-validator/type-graphql schemas).
 * Reuses the per-module Projects built by the substrate — no second parse.
 */
export function extractSymbols(
  root: string,
  projects: ModuleProject[],
  files: FileNode[],
  _modules: Module[],
): SymbolExtraction {
  const knownIds = new Set(files.map((f) => f.id));
  const moduleIdByFile = new Map(files.map((f) => [f.id, f.moduleId]));

  const symbols: SymbolNode[] = [];
  const routes: RouteSignal[] = [];
  const models: ModelSignal[] = [];
  const schemas: SchemaSignal[] = [];

  // fileId → Map(exported name → symbolId) — built as we go, used to resolve refs in pass 2.
  const exportedByFile = new Map<string, Map<string, string>>();
  // fileId → Map(local name → symbolId) — for resolving in-file handler/table references.
  const localByFile = new Map<string, Map<string, string>>();

  for (const { project } of projects) {
    for (const sf of project.getSourceFiles()) {
      const fileId = toId(root, sf.getFilePath());
      if (!knownIds.has(fileId)) continue;
      const moduleId = moduleIdByFile.get(fileId);
      const ctx: FileCtx = {
        fileId,
        moduleId,
        counts: new Map<string, number>(),
        exported: new Map<string, string>(),
        local: new Map<string, string>(),
        symbols,
        routes,
        models,
        schemas,
      };
      collectFileSymbols(sf, ctx);
      collectFrameworkCalls(sf, ctx);
      exportedByFile.set(fileId, ctx.exported);
      localByFile.set(fileId, ctx.local);
    }
  }

  // --- pass 2: cross-file references from import/export declarations ---
  const symbolRefs: SymbolRef[] = [];
  const seenRef = new Set<string>();
  const pushRef = (from: string, to: string, via: SymbolRefVia) => {
    const key = `${from}\0${to}\0${via}`;
    if (seenRef.has(key)) return;
    seenRef.add(key);
    symbolRefs.push({ from, to, via });
  };

  for (const { project } of projects) {
    for (const sf of project.getSourceFiles()) {
      const fromId = toId(root, sf.getFilePath());
      if (!knownIds.has(fromId)) continue;

      const decls = [...sf.getImportDeclarations(), ...sf.getExportDeclarations()];
      for (const decl of decls) {
        const targetSf = decl.getModuleSpecifierSourceFile?.();
        if (!targetSf) continue;
        const toFileId = toId(root, targetSf.getFilePath());
        const exports = exportedByFile.get(toFileId);
        if (!exports) continue;
        const isReExport = Node.isExportDeclaration(decl);

        // Named imports / re-exports.
        const named = 'getNamedImports' in decl ? decl.getNamedImports() : decl.getNamedExports?.() ?? [];
        for (const spec of named) {
          const symId = exports.get(spec.getName());
          if (symId) pushRef(fromId, symId, isReExport ? 're-export' : 'named-import');
        }
        // Default import.
        const def = 'getDefaultImport' in decl ? decl.getDefaultImport?.() : undefined;
        if (def) {
          const symId = exports.get('default') ?? [...exports.values()][0];
          if (symId) pushRef(fromId, symId, 'default-import');
        }
        // Namespace import / `export * from` → coarse wildcard target.
        const ns = 'getNamespaceImport' in decl ? decl.getNamespaceImport?.() : undefined;
        const isStarExport = isReExport && named.length === 0 && !decl.getNamespaceExport?.();
        if (ns || isStarExport) pushRef(fromId, `${toFileId}#*`, isReExport ? 're-export' : 'namespace-import');
      }
    }
  }

  symbols.sort((a, b) => a.id.localeCompare(b.id));
  symbolRefs.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.via.localeCompare(b.via));
  routes.sort((a, b) => a.id.localeCompare(b.id));
  models.sort((a, b) => a.id.localeCompare(b.id));
  schemas.sort((a, b) => a.id.localeCompare(b.id));

  return { symbols, symbolRefs, frameworkSignals: { routes, models, schemas } };
}

interface FileCtx {
  fileId: string;
  moduleId?: string;
  counts: Map<string, number>;
  exported: Map<string, string>;
  local: Map<string, string>;
  symbols: SymbolNode[];
  routes: RouteSignal[];
  models: ModelSignal[];
  schemas: SchemaSignal[];
}

/** Register a symbol, disambiguating id collisions (overloads/dups) with a ~n suffix. */
function addSymbol(
  ctx: FileCtx,
  name: string,
  kind: SymbolKind,
  exported: boolean,
  extra: Partial<SymbolNode> = {},
): SymbolNode {
  let id = `${ctx.fileId}#${name}`;
  const n = ctx.counts.get(id) ?? 0;
  ctx.counts.set(id, n + 1);
  if (n > 0) id = `${id}~${n}`;
  const sym: SymbolNode = {
    id,
    name,
    kind,
    fileId: ctx.fileId,
    ...(ctx.moduleId ? { moduleId: ctx.moduleId } : {}),
    exported,
    provenance: EXTRACTED([`${kind} ${exported ? 'exported' : 'local'} in ${ctx.fileId}`]),
    ...extra,
  };
  ctx.symbols.push(sym);
  ctx.local.set(name, id);
  if (exported) ctx.exported.set(name, id);
  return sym;
}

function collectFileSymbols(sf: SourceFile, ctx: FileCtx): void {
  const isTsx = sf.getFilePath().endsWith('x'); // .tsx / .jsx
  for (const cls of sf.getClasses()) collectClass(cls, ctx);
  for (const iface of sf.getInterfaces()) collectInterface(iface, ctx);
  for (const ta of sf.getTypeAliases()) collectTypeAlias(ta, ctx);
  for (const en of sf.getEnums()) {
    const name = en.getName();
    if (name) addSymbol(ctx, name, 'enum', en.isExported());
  }
  for (const fn of sf.getFunctions()) collectFunction(fn, ctx, isTsx);
  for (const vs of sf.getVariableStatements()) {
    const exported = vs.isExported();
    for (const decl of vs.getDeclarations()) collectVariable(decl, ctx, exported, isTsx);
  }
}

function collectClass(cls: ClassDeclaration, ctx: FileCtx): void {
  const name = cls.getName();
  if (!name) return;
  const decorators = cls.getDecorators().map((d) => d.getName());
  const frameworkTags: string[] = [];

  const fields: FieldRef[] = [];
  for (const prop of cls.getProperties()) {
    if (fields.length >= MAX_FIELDS) break;
    fields.push(propToField(prop.getName(), prop.getTypeNode()?.getText(), prop.hasQuestionToken()));
  }

  const isEntity = decorators.includes('Entity');
  const isObjectType = decorators.includes('ObjectType') || decorators.includes('InputType');
  const hasValidators = cls
    .getProperties()
    .some((p) => p.getDecorators().some((d) => CLASS_VALIDATOR_PREFIXES.test(d.getName())));
  if (isEntity) frameworkTags.push('typeorm-entity');
  if (isObjectType) frameworkTags.push('type-graphql');
  if (hasValidators) frameworkTags.push('class-validator');
  if (decorators.includes('Injectable')) frameworkTags.push('nestjs-injectable');
  if (decorators.includes('Controller')) frameworkTags.push('nestjs-controller');

  const sym = addSymbol(ctx, name, 'class', cls.isExported(), {
    ...(decorators.length ? { decorators } : {}),
    ...(fields.length ? { fields } : {}),
    ...(frameworkTags.length ? { frameworkTags } : {}),
  });

  // TypeORM entity → ModelSignal (relations from relation decorators).
  if (isEntity) {
    const relations: ModelSignal['relations'] = [];
    for (const prop of cls.getProperties()) {
      const rel = prop.getDecorators().find((d) => TYPEORM_RELATION_DECORATORS.has(d.getName()));
      if (!rel) continue;
      const targetArg = rel.getArguments()[0]?.getText() ?? '';
      const target = targetArg.replace(/^\(\)\s*=>\s*/, '').replace(/[^A-Za-z0-9_].*$/, '');
      relations.push({ name: prop.getName(), target, kind: rel.getName() });
    }
    ctx.models.push({
      id: `model:typeorm:${name}`,
      fileId: ctx.fileId,
      framework: 'typeorm',
      name,
      fields: fields.map((f) => ({ name: f.name, type: f.typeText, optional: f.optional })),
      relations,
      symbolId: sym.id,
      provenance: EXTRACTED([`@Entity class ${name}`]),
    });
  }
  // type-graphql / class-validator → SchemaSignal.
  if (isObjectType || hasValidators) {
    ctx.schemas.push({
      id: `schema:${isObjectType ? 'type-graphql' : 'class-validator'}:${ctx.fileId}#${name}`,
      fileId: ctx.fileId,
      framework: isObjectType ? 'type-graphql' : 'class-validator',
      name,
      kind: isObjectType ? 'object-type' : 'dto',
      fields: fields.map((f) => f.name),
      symbolId: sym.id,
      provenance: EXTRACTED([`${isObjectType ? '@ObjectType' : 'class-validator'} class ${name}`]),
    });
  }

  // NestJS controller → route signals.
  if (decorators.includes('Controller')) {
    const prefix = decoratorFirstString(cls.getDecorators().find((d) => d.getName() === 'Controller'));
    for (const method of cls.getMethods()) {
      for (const dec of method.getDecorators()) {
        if (!NEST_METHOD_DECORATORS.has(dec.getName())) continue;
        const sub = decoratorFirstString(dec);
        const routePath = joinRoute(prefix, sub);
        ctx.routes.push({
          id: `route:nestjs:${dec.getName().toUpperCase()}:${routePath}`,
          fileId: ctx.fileId,
          framework: 'nestjs',
          method: dec.getName().toUpperCase(),
          path: routePath,
          handlerSymbolId: sym.id,
          provenance: EXTRACTED([`@${dec.getName()} ${method.getName()} on @Controller ${name}`]),
        });
      }
    }
  }
}

function collectInterface(iface: InterfaceDeclaration, ctx: FileCtx): void {
  const name = iface.getName();
  const fields: FieldRef[] = [];
  for (const prop of iface.getProperties()) {
    if (fields.length >= MAX_FIELDS) break;
    fields.push(propToField(prop.getName(), prop.getTypeNode()?.getText(), prop.hasQuestionToken()));
  }
  addSymbol(ctx, name, 'interface', iface.isExported(), { ...(fields.length ? { fields } : {}) });
}

function collectTypeAlias(ta: TypeAliasDeclaration, ctx: FileCtx): void {
  const name = ta.getName();
  const fields: FieldRef[] = [];
  const typeNode = ta.getTypeNode();
  if (typeNode && Node.isTypeLiteral(typeNode)) {
    for (const prop of typeNode.getProperties()) {
      if (fields.length >= MAX_FIELDS) break;
      fields.push(propToField(prop.getName(), prop.getTypeNode()?.getText(), prop.hasQuestionToken()));
    }
  }
  addSymbol(ctx, name, 'type', ta.isExported(), { ...(fields.length ? { fields } : {}) });
}

function collectFunction(fn: FunctionDeclaration, ctx: FileCtx, isTsx: boolean): void {
  const name = fn.getName();
  if (!name) return;
  const kind = classifyCallable(name, isTsx ? fn : undefined);
  addSymbol(ctx, name, kind, fn.isExported());
}

function collectVariable(decl: VariableDeclaration, ctx: FileCtx, exported: boolean, isTsx: boolean): void {
  const name = decl.getName();
  if (!name) return;
  const init = decl.getInitializer();

  // Drizzle table / enum, Zod schema — keyed by the const name.
  if (init && Node.isCallExpression(init)) {
    const callee = init.getExpression();
    const calleeName = calleeLeafName(callee);
    if (calleeName && /^(pgTable|mysqlTable|sqliteTable)$/.test(calleeName)) {
      const sym = addSymbol(ctx, name, 'const', exported, { frameworkTags: ['drizzle-table'] });
      emitDrizzleTable(name, init, ctx, sym.id);
      return;
    }
    if (calleeName === 'pgEnum') {
      addSymbol(ctx, name, 'enum', exported, { frameworkTags: ['drizzle-enum'] });
      return;
    }
    // Zod: z.object({...}) (and z.object(...).extend / .merge chains resolve to a leaf `object`).
    if (isZodObject(callee)) {
      const sym = addSymbol(ctx, name, 'const', exported, { frameworkTags: ['zod-schema'] });
      const keys = zodObjectKeys(init);
      ctx.schemas.push({
        id: `schema:zod:${ctx.fileId}#${name}`,
        fileId: ctx.fileId,
        framework: 'zod',
        name,
        kind: 'object',
        ...(keys.length ? { fields: keys } : {}),
        symbolId: sym.id,
        provenance: EXTRACTED([`z.object schema ${name}`]),
      });
      return;
    }
  }

  // React component / hook via arrow or function-expression initializer.
  const kind = classifyCallable(name, isTsx ? decl : undefined);
  addSymbol(ctx, name, kind === 'function' ? 'const' : kind, exported);
}

/** Route/tagged-template framework signals that live in nested call sites (express, gql). */
function collectFrameworkCalls(sf: SourceFile, ctx: FileCtx): void {
  sf.forEachDescendant((node) => {
    if (Node.isCallExpression(node)) {
      const callee = node.getExpression();
      if (!Node.isPropertyAccessExpression(callee)) return;
      const verb = callee.getName().toLowerCase();
      if (!HTTP_VERBS.has(verb)) return;
      const objName = leafIdentifier(callee.getExpression());
      if (!isRouterLike(objName)) return;
      const first = node.getArguments()[0];
      if (!first || !Node.isStringLiteral(first)) return;
      const routePath = first.getLiteralText();
      if (!routePath.startsWith('/')) return;
      // handler = last identifier argument, resolved to an in-file symbol when possible.
      let handlerSymbolId: string | undefined;
      for (const arg of [...node.getArguments()].reverse()) {
        if (Node.isIdentifier(arg)) {
          handlerSymbolId = ctx.local.get(arg.getText());
          break;
        }
      }
      ctx.routes.push({
        id: `route:express:${verb.toUpperCase()}:${routePath}`,
        fileId: ctx.fileId,
        framework: 'express',
        method: verb.toUpperCase(),
        path: routePath,
        ...(handlerSymbolId ? { handlerSymbolId } : {}),
        provenance: EXTRACTED([`${objName ?? 'router'}.${verb}('${routePath}')`]),
      });
    } else if (Node.isTaggedTemplateExpression(node)) {
      const tag = leafIdentifier(node.getTag());
      if (tag !== 'gql' && tag !== 'graphql') return;
      const text = node.getTemplate().getText();
      for (const m of text.matchAll(/\b(type|input|enum|interface)\s+([A-Z][A-Za-z0-9_]*)/g)) {
        ctx.schemas.push({
          id: `schema:graphql-sdl:${ctx.fileId}#${m[2]}`,
          fileId: ctx.fileId,
          framework: 'graphql-sdl',
          name: m[2]!,
          kind: m[1]!,
          provenance: EXTRACTED([`gql \`${m[1]} ${m[2]}\``]),
        });
      }
    }
  });
}

// --- Drizzle table parsing (deterministic, syntactic) ---
function emitDrizzleTable(constName: string, call: Node, ctx: FileCtx, symbolId: string): void {
  if (!Node.isCallExpression(call)) return;
  const args = call.getArguments();
  const dbName = args[0] && Node.isStringLiteral(args[0]) ? args[0].getLiteralText() : constName;
  const colsObj = args[1];
  const fields: ModelSignal['fields'] = [];
  const relations: ModelSignal['relations'] = [];
  if (colsObj && Node.isObjectLiteralExpression(colsObj)) {
    for (const prop of colsObj.getProperties()) {
      if (!Node.isPropertyAssignment(prop)) continue;
      const col = prop.getName();
      const valueText = prop.getInitializerOrThrow().getText();
      const builder = valueText.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*\(/)?.[1] ?? 'unknown';
      const optional = !/\.notNull\s*\(/.test(valueText) && !/\.primaryKey\s*\(/.test(valueText);
      fields.push({ name: col, type: builder, optional });
      // FK: .references(() => Table.col) → many-to-one on this column.
      const refMatch = valueText.match(/\.references\s*\(\s*\(\s*\)\s*=>\s*([A-Za-z_][A-Za-z0-9_]*)/);
      if (refMatch) relations.push({ name: col, target: refMatch[1]!, kind: 'many-to-one' });
    }
  }
  ctx.models.push({
    id: `model:drizzle:${ctx.fileId}#${constName}`,
    fileId: ctx.fileId,
    framework: 'drizzle',
    name: constName,
    fields,
    relations,
    symbolId,
    provenance: EXTRACTED([`pgTable('${dbName}') with ${fields.length} columns, ${relations.length} FK(s)`]),
  });
}

// --- small helpers ---
function propToField(name: string, typeText: string | undefined, optional: boolean): FieldRef {
  const t = typeText ?? 'unknown';
  const isArray = /\[\]$/.test(t) || /^(Array|ReadonlyArray)</.test(t);
  return { name, typeText: t, ...(optional ? { optional: true } : {}), ...(isArray ? { isArray: true } : {}) };
}

/** function/const → hook if `use*`, component if PascalCase returning JSX, else function/const. */
function classifyCallable(name: string, jsxNode: Node | undefined): SymbolKind {
  if (isHookName(name)) return 'hook';
  if (isPascalCase(name) && jsxNode && hasJsx(jsxNode)) return 'component';
  return 'function';
}

function hasJsx(node: Node): boolean {
  return (
    node.getFirstDescendantByKind(SyntaxKind.JsxElement) !== undefined ||
    node.getFirstDescendantByKind(SyntaxKind.JsxSelfClosingElement) !== undefined ||
    node.getFirstDescendantByKind(SyntaxKind.JsxFragment) !== undefined
  );
}

/** The trailing identifier of a (possibly nested) property-access, e.g. `a.b.pgTable` → `pgTable`. */
function calleeLeafName(node: Node): string | undefined {
  if (Node.isIdentifier(node)) return node.getText();
  if (Node.isPropertyAccessExpression(node)) return node.getName();
  if (Node.isCallExpression(node)) return calleeLeafName(node.getExpression());
  return undefined;
}

/** The root identifier of an expression, e.g. `z.object` → `z`, `router` → `router`. */
function leafIdentifier(node: Node): string | undefined {
  if (Node.isIdentifier(node)) return node.getText();
  if (Node.isPropertyAccessExpression(node)) return leafIdentifier(node.getExpression());
  if (Node.isCallExpression(node)) return leafIdentifier(node.getExpression());
  return undefined;
}

/** True when the callee is a `z.*` chain rooted at `z` and ending in `.object` / `.object().extend`… */
function isZodObject(callee: Node): boolean {
  if (leafIdentifier(callee) !== 'z') return false;
  // Walk the chain looking for `.object`.
  let cur: Node | undefined = callee;
  while (cur) {
    if (Node.isPropertyAccessExpression(cur)) {
      if (cur.getName() === 'object') return true;
      cur = cur.getExpression();
    } else if (Node.isCallExpression(cur)) {
      cur = cur.getExpression();
    } else break;
  }
  return false;
}

function zodObjectKeys(call: Node): string[] {
  if (!Node.isCallExpression(call)) return [];
  // Find the first object-literal argument in the chain (the z.object({...}) shape).
  let cur: Node | undefined = call;
  while (cur && Node.isCallExpression(cur)) {
    const obj = cur.getArguments().find((a) => Node.isObjectLiteralExpression(a));
    if (obj && Node.isObjectLiteralExpression(obj)) {
      return obj.getProperties().slice(0, MAX_FIELDS).map((p) => (Node.isPropertyAssignment(p) || Node.isShorthandPropertyAssignment(p) ? p.getName() : '')).filter(Boolean);
    }
    const expr = cur.getExpression();
    cur = Node.isPropertyAccessExpression(expr) ? expr.getExpression() : undefined;
  }
  return [];
}

function isRouterLike(name: string | undefined): boolean {
  if (!name) return false;
  const n = name.toLowerCase();
  return n === 'app' || n === 'route' || n === 'router' || n === 'r' || n.endsWith('router') || n.endsWith('app');
}

function decoratorFirstString(dec: { getArguments(): Node[] } | undefined): string {
  const arg = dec?.getArguments()[0];
  return arg && Node.isStringLiteral(arg) ? arg.getLiteralText() : '';
}

function joinRoute(prefix: string, sub: string): string {
  const a = prefix.replace(/\/$/, '');
  const b = sub.replace(/^\//, '');
  const joined = [a, b].filter(Boolean).join('/');
  return joined.startsWith('/') ? joined : `/${joined}`;
}
