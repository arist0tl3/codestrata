import { Node, type SourceFile } from 'ts-morph';
import { readmeContext } from './distill.js';
import type { LLMProvider } from './llm.js';
import { layerSignalHash, loadLayerCache, saveLayerCache } from './semantic-cache.js';
import { toId, type ModuleProject } from './substrate.js';
import type {
  Entity,
  EntityField,
  EntityKind,
  EntityRelationKind,
  EntityRelationship,
  IR,
  ModelSignal,
  Provenance,
  SchemaSignal,
  SymbolNode,
} from './types.js';

const EXTRACTED = (evidence: string[]): Provenance => ({ method: 'extracted', evidence });
// Directories that hold real business objects (not repositories/ports/base classes).
const ENTITY_DIR = /(^|\/)(entities|aggregates|value-objects|valueobjects)(\/|$)/;
const DTO_DIR = /(^|\/)(dtos|dto)(\/|$)/;
// Shape symbols whose names are clearly plumbing (ports, base classes, transport), not domain objects.
const NON_ENTITY_NAME =
  /(Props|State|Options|Config|Context|Provider|Handler|Middleware|Params|Args|Ref|Store|Client|Service|Controller|Guard|Filter|Interceptor|Pipe|Repository|Repo|Port|Gateway|Factory|Mapper|UseCase|Usecase|Command|Query|Result|Root)$/;

interface Member {
  name: string;
  kind: EntityKind;
  symbolId?: string;
  fileId: string;
  fields: EntityField[];
  relations: { name: string; target: string; kind: string }[]; // ORM-declared, deterministic
  extendsNames: string[];
  sym?: SymbolNode; // retained for type-checker resolution
}

/**
 * Deterministic entity candidates — the grounding signal, the `--no-llm` fallback, and the input
 * to `refineEntities`. ORM models (Drizzle/TypeORM/Prisma) are first-class candidates and their
 * relationships come straight from the declared FKs (`extracted`). Plain-TS interfaces/DTOs in
 * domain directories are also candidates; their relationships are resolved with the ts-morph type
 * checker scoped to this candidate set (falling back to name matching).
 */
export function candidateEntities(ir: IR, projects?: ModuleProject[]): Entity[] {
  const symById = new Map(ir.symbols.map((s) => [s.id, s]));
  const modelBySymbol = new Map<string, ModelSignal>();
  for (const m of ir.frameworkSignals.models) if (m.symbolId) modelBySymbol.set(m.symbolId, m);
  const schemaBySymbol = new Map<string, SchemaSignal>();
  for (const s of ir.frameworkSignals.schemas) if (s.symbolId) schemaBySymbol.set(s.symbolId, s);

  // --- collect members from the three candidate sources ---
  const members: Member[] = [];
  const seededSymbols = new Set<string>();

  for (const model of ir.frameworkSignals.models) {
    members.push({
      name: model.name,
      kind: 'entity',
      symbolId: model.symbolId,
      fileId: model.fileId,
      fields: model.fields.map((f) => ({ name: f.name, type: f.type, ...(f.optional ? { optional: true } : {}) })),
      relations: model.relations.map((r) => ({ name: r.name, target: r.target, kind: r.kind ?? 'references' })),
      extendsNames: [],
      sym: model.symbolId ? symById.get(model.symbolId) : undefined,
    });
    if (model.symbolId) seededSymbols.add(model.symbolId);
  }

  // type-graphql / class-validator object schemas → first-class; zod → enrichment only.
  for (const schema of ir.frameworkSignals.schemas) {
    if (schema.framework === 'zod' || schema.framework === 'graphql-sdl') continue;
    if (schema.symbolId && seededSymbols.has(schema.symbolId)) continue;
    members.push({
      name: schema.name,
      kind: schema.framework === 'type-graphql' ? 'entity' : 'dto',
      symbolId: schema.symbolId,
      fileId: schema.fileId,
      fields: (schema.fields ?? []).map((n) => ({ name: n, type: 'unknown' })),
      relations: [],
      extendsNames: [],
      sym: schema.symbolId ? symById.get(schema.symbolId) : undefined,
    });
    if (schema.symbolId) seededSymbols.add(schema.symbolId);
  }

  // domain-object shape symbols (from entities/value-objects/dtos dirs) + drizzle enums.
  for (const sym of ir.symbols) {
    if (seededSymbols.has(sym.id)) continue;
    const inEntityDir = ENTITY_DIR.test('/' + sym.fileId);
    const inDtoDir = DTO_DIR.test('/' + sym.fileId);
    const isDrizzleEnum = sym.frameworkTags?.includes('drizzle-enum');
    if (sym.kind === 'enum' && (isDrizzleEnum || inEntityDir)) {
      members.push({ name: sym.name, kind: 'enum', symbolId: sym.id, fileId: sym.fileId, fields: [], relations: [], extendsNames: [], sym });
      continue;
    }
    const shapeBearing = sym.kind === 'interface' || sym.kind === 'class' || sym.kind === 'type';
    if (!shapeBearing || (!inEntityDir && !inDtoDir) || NON_ENTITY_NAME.test(sym.name)) continue;
    members.push({
      name: sym.name,
      kind: inEntityDir ? 'entity' : 'dto',
      symbolId: sym.id,
      fileId: sym.fileId,
      fields: (sym.fields ?? []).map(fieldRefToEntityField),
      relations: [],
      extendsNames: [],
      sym,
    });
  }

  // --- group by normalized base name ---
  const groups = new Map<string, Member[]>();
  for (const m of members) {
    const base = normalizeBase(m.name);
    if (!base) continue;
    (groups.get(base) ?? groups.set(base, []).get(base)!).push(m);
  }

  // --- enrich groups with zod schemas + any shape symbol matching an existing base ---
  const enrich = (name: string, fields: EntityField[], symbolId?: string) => {
    const base = normalizeBase(name);
    const g = groups.get(base);
    if (!g) return;
    g.push({ name, kind: 'dto', symbolId, fileId: symbolId ? symById.get(symbolId)?.fileId ?? '' : '', fields, relations: [], extendsNames: [] });
  };
  for (const schema of ir.frameworkSignals.schemas) {
    if (schema.framework !== 'zod') continue;
    enrich(schema.name, (schema.fields ?? []).map((n) => ({ name: n, type: 'unknown' })), schema.symbolId);
  }

  // --- assemble Entity per group ---
  const usedSlugs = new Map<string, number>();
  const grouped: { id: string; base: string; ms: Member[] }[] = [];
  const entityIdByBase = new Map<string, string>();
  const entityIdBySymbol = new Map<string, string>();

  for (const [base, ms] of [...groups.entries()].sort()) {
    let slug = base.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'entity';
    const n = usedSlugs.get(slug) ?? 0;
    usedSlugs.set(slug, n + 1);
    if (n > 0) slug = `${slug}-${n}`;
    const id = `entity:${slug}`;
    entityIdByBase.set(base, id);
    for (const m of ms) if (m.symbolId) entityIdBySymbol.set(m.symbolId, id);
    grouped.push({ id, base, ms });
  }

  // second pass now that id maps exist → fields, relationships, unit linkage
  const fileToUnits = new Map<string, string[]>();
  for (const u of ir.units) for (const f of u.fileIds) (fileToUnits.get(f) ?? fileToUnits.set(f, []).get(f)!).push(u.id);
  const refsByTo = new Map<string, string[]>(); // symbolId → importing fileIds
  for (const r of ir.symbolRefs) (refsByTo.get(r.to) ?? refsByTo.set(r.to, []).get(r.to)!).push(r.from);

  const built: Entity[] = [];
  for (const ph of grouped) {
    const { id, base, ms } = ph;
    const primary = ms.find((m) => m.kind === 'entity') ?? ms[0]!;
    const kind: EntityKind = ms.some((m) => m.kind === 'entity') ? 'entity' : ms.some((m) => m.kind === 'enum') ? 'enum' : ms.some((m) => m.kind === 'dto') ? 'dto' : 'unknown';

    // fields: richest member (most fields), deduped by name
    const fieldSource = [...ms].sort((a, b) => b.fields.length - a.fields.length)[0]!;
    const fields = dedupeFields(fieldSource.fields);

    const memberSymbolIds = [...new Set(ms.map((m) => m.symbolId).filter(Boolean) as string[])].sort();
    const fileIds = [...new Set(ms.map((m) => m.fileId).filter(Boolean))].sort();

    const definedInUnits = new Set<string>();
    for (const f of fileIds) for (const uid of fileToUnits.get(f) ?? []) definedInUnits.add(uid);
    const referencedByUnits = new Set<string>();
    for (const sid of memberSymbolIds) for (const fromFile of refsByTo.get(sid) ?? []) for (const uid of fileToUnits.get(fromFile) ?? []) referencedByUnits.add(uid);
    const unitIds = [...new Set([...definedInUnits, ...referencedByUnits])].sort();

    // relationships: ORM FK declarations (deterministic) + interface extends
    const relationships: EntityRelationship[] = [];
    const seenRel = new Set<string>();
    const addRel = (to: string, k: EntityRelationKind, via: string | undefined, method: Provenance['method'], ev: string) => {
      if (!to || to === id) return;
      const key = `${to}\0${k}\0${via ?? ''}`;
      if (seenRel.has(key)) return;
      seenRel.add(key);
      relationships.push({ to, kind: k, ...(via ? { via } : {}), provenance: { method, evidence: [ev] } });
    };
    for (const m of ms) {
      for (const rel of m.relations) {
        const targetId = entityIdByBase.get(normalizeBase(rel.target));
        if (targetId) addRel(targetId, mapRelationKind(rel.kind), rel.name, 'extracted', `FK ${rel.name} → ${rel.target} (${rel.kind})`);
      }
    }

    built.push({
      id,
      name: titleCase(primary.name),
      kind,
      fields,
      memberSymbolIds,
      fileIds,
      definedInUnits: [...definedInUnits].sort(),
      referencedByUnits: [...referencedByUnits].sort(),
      unitIds,
      relationships,
      provenance: EXTRACTED([`${ms.length} member symbol(s), grouped by base name "${base}"`]),
    });
  }

  // plain-TS relationship resolution (type checker scoped to candidate members; falls back to names)
  resolvePlainTsRelationships(built, groups, entityIdByBase, entityIdBySymbol, ir, projects);

  return built.sort((a, b) => a.id.localeCompare(b.id));
}

/** Resolve non-ORM field references to other entities. Type checker for accuracy; name-matching fallback. */
function resolvePlainTsRelationships(
  entities: Entity[],
  groups: Map<string, Member[]>,
  entityIdByBase: Map<string, string>,
  entityIdBySymbol: Map<string, string>,
  ir: IR,
  projects?: ModuleProject[],
): void {
  const entityById = new Map(entities.map((e) => [e.id, e]));
  const symToFileName = new Map(ir.symbols.map((s) => [s.id, { fileId: s.fileId, name: s.name }]));
  const symbolIdByFileName = new Map(ir.symbols.map((s) => [`${s.fileId}#${s.name}`, s.id]));

  // Build a node lookup for candidate members only (bounded), when projects are available.
  const nodeBySymbol = projects ? candidateNodeLookup(projects, entities, ir) : new Map<string, Node>();
  const checkerFileIds = new Set<string>();
  for (const e of entities) for (const f of e.fileIds) checkerFileIds.add(f);

  for (const entity of entities) {
    const members = groups.get(baseOfEntity(entity, entityIdByBase)) ?? [];
    for (const m of members) {
      if (m.relations.length) continue; // ORM member → relations already declared
      if (!m.sym) continue;
      // extends clause → 'extends'
      for (const ext of m.extendsNames) {
        const targetId = entityIdByBase.get(normalizeBase(ext));
        if (targetId && targetId !== entity.id) pushRel(entity, targetId, 'extends', undefined, 'extracted', `extends ${ext}`);
      }
      // field type references
      for (const field of m.sym.fields ?? []) {
        const isArray = field.isArray === true;
        let targetId: string | undefined;
        let refSymbolId: string | undefined;
        // 1) type checker (accurate for generics/unions/aliases)
        const node = nodeBySymbol.get(m.sym.id);
        if (node) {
          const resolved = resolveViaChecker(node, field.name, symbolIdByFileName);
          if (resolved) {
            refSymbolId = resolved;
            targetId = entityIdBySymbol.get(resolved);
          }
        }
        // 2) name-matching fallback over the typeText identifiers
        if (!targetId) {
          for (const ident of typeIdentifiers(field.typeText)) {
            const t = entityIdByBase.get(normalizeBase(ident));
            if (t && t !== entity.id) {
              targetId = t;
              break;
            }
          }
        }
        if (targetId && targetId !== entity.id) {
          pushRel(entity, targetId, isArray ? 'has-many' : 'has-one', field.name, refSymbolId ? 'extracted' : 'inferred', `field ${field.name}: ${field.typeText}`);
          if (refSymbolId) field.refSymbolId = refSymbolId;
          const ef = entity.fields.find((f) => f.name === field.name);
          if (ef) ef.refEntityId = targetId;
        }
      }
    }
  }

  function pushRel(entity: Entity, to: string, kind: EntityRelationKind, via: string | undefined, method: Provenance['method'], ev: string) {
    if (entity.relationships.some((r) => r.to === to && r.kind === kind && r.via === via)) return;
    entity.relationships.push({ to, kind, ...(via ? { via } : {}), provenance: { method, evidence: [ev] } });
  }
  void entityById;
  void symToFileName;
  void checkerFileIds;
}

/** Build ts-morph declaration nodes for the candidate member symbols (bounded scan). */
function candidateNodeLookup(projects: ModuleProject[], entities: Entity[], ir: IR): Map<string, Node> {
  const want = new Set<string>();
  for (const e of entities) for (const s of e.memberSymbolIds) want.add(s);
  const nameById = new Map(ir.symbols.map((s) => [s.id, s.name]));
  const byFile = new Map<string, Set<string>>(); // fileId → symbol names wanted
  for (const id of want) {
    const name = nameById.get(id);
    const fileId = id.split('#')[0]!;
    if (!name) continue;
    (byFile.get(fileId) ?? byFile.set(fileId, new Set()).get(fileId)!).add(name);
  }
  const out = new Map<string, Node>();
  try {
    for (const { project } of projects) {
      for (const sf of project.getSourceFiles()) {
        const fileId = toId(sfRoot(sf, ir), sf.getFilePath());
        const names = byFile.get(fileId);
        if (!names) continue;
        for (const iface of sf.getInterfaces()) if (names.has(iface.getName())) out.set(`${fileId}#${iface.getName()}`, iface);
        for (const cls of sf.getClasses()) { const n = cls.getName(); if (n && names.has(n)) out.set(`${fileId}#${n}`, cls); }
        for (const ta of sf.getTypeAliases()) if (names.has(ta.getName())) out.set(`${fileId}#${ta.getName()}`, ta);
      }
    }
  } catch {
    /* checker unavailable — name-matching fallback handles it */
  }
  return out;
}

/** Root that toId() should be relative to — the IR target root. */
function sfRoot(_sf: SourceFile, ir: IR): string {
  return ir.target.root;
}

/** Resolve one property's type to a candidate symbol id via the type checker. Guarded. */
function resolveViaChecker(node: Node, propName: string, symbolIdByFileName: Map<string, string>): string | undefined {
  try {
    if (!(Node.isInterfaceDeclaration(node) || Node.isClassDeclaration(node))) return undefined;
    const prop = node.getProperties().find((p) => p.getName() === propName);
    if (!prop) return undefined;
    let type = prop.getType();
    if (type.isArray()) type = type.getArrayElementType() ?? type;
    if (type.isUnion()) type = type.getUnionTypes().find((t) => !t.isUndefined() && !t.isNull()) ?? type;
    const sym = type.getSymbol() ?? type.getAliasSymbol();
    const decl = sym?.getDeclarations()?.[0];
    if (!decl) return undefined;
    const declName = sym!.getName();
    const declFile = decl.getSourceFile().getFilePath();
    // Map the absolute file back to a fileId by suffix match against known symbol ids.
    for (const [key, id] of symbolIdByFileName) {
      if (key.endsWith(`#${declName}`) && declFile.endsWith(key.split('#')[0]!)) return id;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

// ---------------- LLM refinement ----------------

interface RefinedEntity {
  id: string;
  name: string;
  summary: string;
  kind: EntityKind;
  mergeInto?: string;
}
const REFINE_SYSTEM = `You curate the business-object (entity) model of a codebase for an onboarding map.
You are given DETERMINISTICALLY-derived entity candidates (grouped from ORM tables, schemas, and
domain types). Do not invent entities or fields. For each candidate decide:
- name: the business object in 1-3 words (e.g. "User", "Song Request", "Subscription Plan").
- summary: one line — what this object represents in the domain.
- kind: one of entity | dto | enum | unknown (keep the given kind unless clearly wrong).
- mergeInto (optional): if this candidate is the SAME business object as another candidate, set this
  to that candidate's id so they fold together. Only merge true synonyms.
Ground every judgement in the provided fields, relationships, and file paths.`;

const REFINE_SCHEMA = {
  type: 'object',
  // Relaxed at the ROOT so a stray top-level key doesn't trip the CLI's schema validator (which
  // rejects → silently retries internally until our timeout). We read only `.entities`. Item objects
  // stay strict below.
  additionalProperties: true,
  required: ['entities'],
  properties: {
    entities: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'name', 'summary', 'kind'],
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          summary: { type: 'string' },
          kind: { type: 'string', enum: ['entity', 'dto', 'enum', 'unknown'] },
          mergeInto: { type: 'string' },
        },
      },
    },
  },
} as const;

/** Grounding line for one entity — code-free, sorted-stable. */
function entitySignal(e: Entity, nameOf: Map<string, string>): string {
  const rels = e.relationships.map((r) => `${r.kind} ${nameOf.get(r.to) ?? r.to}${r.via ? ` (via ${r.via})` : ''}`);
  const files = [...new Set(e.fileIds.map((f) => f.split('/').slice(-2).join('/')))];
  return [
    `id: ${e.id}`,
    `current name: ${e.name}`,
    `kind: ${e.kind}`,
    `fields: ${e.fields.slice(0, 20).map((f) => f.name).join(', ') || '(none)'}`,
    rels.length ? `relationships: ${rels.join('; ')}` : '',
    `files: ${files.slice(0, 6).join(', ')}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * LLM refinement: names + summarizes entities and folds true synonyms. Whole-layer cached & pinned
 * by grounding hash — re-runs reuse committed prose; only a grounding change re-extracts.
 */
export async function refineEntities(root: string, ir: IR, provider: LLMProvider): Promise<{ named: number; cached: number }> {
  if (ir.entities.length === 0) return { named: 0, cached: 0 };
  const nameOf = new Map(ir.entities.map((e) => [e.id, e.name]));
  const signals = ir.entities.map((e) => entitySignal(e, nameOf));
  const hash = layerSignalHash(signals);
  const cache = await loadLayerCache<{ entities: RefinedEntity[] }>(root, 'entities-cache.json');

  let refined = cache[hash];
  let named = 0;
  if (!refined) {
    const context = await readmeContext(root, ir);
    const prompt = context + `Refine these ${ir.entities.length} entity candidates. Return one entry per id.\n\n` + signals.join('\n---\n');
    refined = await provider.completeJSON<{ entities: RefinedEntity[] }>({ system: REFINE_SYSTEM, prompt, schema: REFINE_SCHEMA, maxTokens: 16000 });
    cache[hash] = refined;
    await saveLayerCache(root, 'entities-cache.json', cache);
    named = refined.entities.length;
  }

  applyRefinedEntities(ir, refined.entities, provider.id);
  return { named, cached: named ? 0 : ir.entities.length };
}

function applyRefinedEntities(ir: IR, refined: RefinedEntity[], providerId: string): void {
  const byId = new Map(ir.entities.map((e) => [e.id, e]));
  const refById = new Map(refined.map((r) => [r.id, r]));

  // 1) rename / summarize / retype in place.
  for (const r of refined) {
    const e = byId.get(r.id);
    if (!e) continue;
    e.name = r.name.trim();
    e.summary = r.summary.trim();
    if (r.kind) e.kind = r.kind;
    e.provenance = { method: 'inferred', evidence: [...e.provenance.evidence, `named + summarized by ${providerId} (pinned)`] };
  }

  // 2) merges: fold source into target (union members/fields/relationships/units), drop source.
  const dropped = new Set<string>();
  for (const r of refined) {
    if (!r.mergeInto || r.mergeInto === r.id) continue;
    const src = byId.get(r.id);
    let tgt = byId.get(r.mergeInto);
    // follow merge chains to a surviving target
    const seen = new Set<string>([r.id]);
    while (tgt && refById.get(tgt.id)?.mergeInto && !seen.has(tgt.id)) {
      seen.add(tgt.id);
      tgt = byId.get(refById.get(tgt.id)!.mergeInto!);
    }
    if (!src || !tgt || tgt.id === src.id) continue;
    mergeEntity(tgt, src, providerId);
    dropped.add(src.id);
  }
  if (dropped.size) {
    // repoint everything that referenced a dropped entity to its surviving merge target
    const redirect = new Map<string, string>();
    for (const r of refined) if (r.mergeInto && dropped.has(r.id)) redirect.set(r.id, r.mergeInto);
    const follow = (id: string) => { let cur = id; const seen = new Set<string>(); while (redirect.has(cur) && !seen.has(cur)) { seen.add(cur); cur = redirect.get(cur)!; } return cur; };
    ir.entities = ir.entities.filter((e) => !dropped.has(e.id));
    for (const e of ir.entities) for (const rel of e.relationships) rel.to = follow(rel.to);
    // use-cases were built from the pre-merge entities — keep their entityIds/reads/writes valid.
    for (const uc of ir.useCases) {
      uc.entityIds = [...new Set(uc.entityIds.map(follow))].sort();
      if (uc.reads) uc.reads = [...new Set(uc.reads.map(follow))].sort();
      if (uc.writes) uc.writes = [...new Set(uc.writes.map(follow))].sort();
    }
  }
}

function mergeEntity(tgt: Entity, src: Entity, providerId: string): void {
  tgt.memberSymbolIds = [...new Set([...tgt.memberSymbolIds, ...src.memberSymbolIds])].sort();
  tgt.fileIds = [...new Set([...tgt.fileIds, ...src.fileIds])].sort();
  tgt.definedInUnits = [...new Set([...tgt.definedInUnits, ...src.definedInUnits])].sort();
  tgt.referencedByUnits = [...new Set([...tgt.referencedByUnits, ...src.referencedByUnits])].sort();
  tgt.unitIds = [...new Set([...tgt.unitIds, ...src.unitIds])].sort();
  const haveField = new Set(tgt.fields.map((f) => f.name));
  for (const f of src.fields) if (!haveField.has(f.name)) tgt.fields.push(f);
  for (const rel of src.relationships) if (!tgt.relationships.some((r) => r.to === rel.to && r.kind === rel.kind && r.via === rel.via)) tgt.relationships.push(rel);
  tgt.provenance = { method: 'inferred', evidence: [...tgt.provenance.evidence, `merged ${src.name} by ${providerId}`] };
}

// ---------------- helpers ----------------
function fieldRefToEntityField(f: { name: string; typeText: string; optional?: boolean; isArray?: boolean; refSymbolId?: string }): EntityField {
  return { name: f.name, type: f.typeText, ...(f.optional ? { optional: true } : {}), ...(f.isArray ? { isArray: true } : {}) };
}

function dedupeFields(fields: EntityField[]): EntityField[] {
  const seen = new Set<string>();
  const out: EntityField[] = [];
  for (const f of fields) {
    if (seen.has(f.name)) continue;
    seen.add(f.name);
    out.push(f);
  }
  return out;
}

function mapRelationKind(k: string): EntityRelationKind {
  const l = k.toLowerCase();
  if (l.includes('onetomany') || l.includes('manytomany') || l === 'has-many' || l.includes('one-to-many')) return 'has-many';
  if (l.includes('onetoone') || l === 'has-one' || l.includes('one-to-one')) return 'has-one';
  if (l.includes('extends')) return 'extends';
  return 'references'; // many-to-one FK, default
}

const KNOWN_PLURAL_EXCEPTIONS = new Set(['data', 'media', 'metadata', 'schema']);
function singularize(w: string): string {
  if (KNOWN_PLURAL_EXCEPTIONS.has(w.toLowerCase())) return w;
  if (/ies$/i.test(w)) return w.slice(0, -3) + 'y';
  if (/(ses|xes|zes|ches|shes)$/i.test(w)) return w.slice(0, -2);
  // Keep words that only *look* plural: address (ss), status/focus (us), analysis (is).
  if (/(ss|us|is)$/i.test(w)) return w;
  if (/s$/i.test(w)) return w.slice(0, -1);
  return w;
}

function normalizeBase(name: string): string {
  let n = name.replace(/^I(?=[A-Z])/, ''); // strip interface I-prefix
  n = n.replace(/(Model|Entity|DTO|Dto|Schema|Input|Type|Table|Enum)$/i, '');
  n = singularize(n);
  return n.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function titleCase(name: string): string {
  const spaced = name.replace(/^I(?=[A-Z])/, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Identifiers in a type text, e.g. `User[]` → [User], `Map<string, Order>` → [Map, Order]. */
function typeIdentifiers(typeText: string): string[] {
  const skip = new Set(['string', 'number', 'boolean', 'Date', 'null', 'undefined', 'void', 'any', 'unknown', 'Array', 'Promise', 'Record', 'Map', 'Set', 'object']);
  return [...typeText.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)].map((m) => m[0]).filter((id) => !skip.has(id));
}

function baseOfEntity(e: Entity, entityIdByBase: Map<string, string>): string {
  for (const [base, id] of entityIdByBase) if (id === e.id) return base;
  return normalizeBase(e.name);
}
