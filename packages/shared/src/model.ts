import { z } from "zod";

/**
 * Authorization model, modelled on Google Zanzibar / OpenFGA userset rewrites.
 *
 *  this         – direct tuples; lists which subject types may be written ("user", "user:*", "group#member")
 *  computed     – computed userset: another relation on the same object
 *  ttu          – tuple-to-userset: follow `tupleset` to a parent object and evaluate `computed` there
 *  union / intersection / exclusion – set algebra over rewrites
 */
export type Rewrite =
  | { this: string[] }
  | { computed: string }
  | { ttu: { tupleset: string; computed: string } }
  | { union: Rewrite[] }
  | { intersection: Rewrite[] }
  | { exclusion: { base: Rewrite; subtract: Rewrite } };

export const RewriteSchema: z.ZodType<Rewrite> = z.lazy(() =>
  z.union([
    z.object({ this: z.array(z.string().min(1)) }).strict(),
    z.object({ computed: z.string().min(1) }).strict(),
    z.object({ ttu: z.object({ tupleset: z.string().min(1), computed: z.string().min(1) }).strict() }).strict(),
    z.object({ union: z.array(RewriteSchema).min(1) }).strict(),
    z.object({ intersection: z.array(RewriteSchema).min(1) }).strict(),
    z.object({ exclusion: z.object({ base: RewriteSchema, subtract: RewriteSchema }).strict() }).strict(),
  ]),
);

export const TypeDefinitionSchema = z
  .object({
    relations: z.record(z.string().regex(/^[a-z_][a-z0-9_]*$/), RewriteSchema).default({}),
    /** Relations considered administrative; contextual policy applies stricter rules to them. */
    adminRelations: z.array(z.string()).optional(),
  })
  .strict();

export const AuthorizationModelSchema = z
  .object({
    schema_version: z.literal("1.0"),
    types: z.record(z.string().regex(/^[a-z_][a-z0-9_]*$/), TypeDefinitionSchema),
  })
  .strict();

export type TypeDefinition = z.infer<typeof TypeDefinitionSchema>;
export type AuthorizationModel = z.infer<typeof AuthorizationModelSchema>;

/**
 * Semantic validation beyond the shape: every referenced relation and type must exist,
 * so a bad model is rejected at write time instead of failing checks at runtime.
 */
export function validateModel(model: AuthorizationModel): string[] {
  const errors: string[] = [];
  const types = model.types;

  const visit = (typeName: string, relation: string, rw: Rewrite) => {
    const rels = types[typeName]?.relations ?? {};
    if ("this" in rw) {
      for (const allowed of rw.this) {
        const [typePart, rest] = allowed.split("#");
        const baseType = typePart!.replace(/:\*$/, "");
        if (!types[baseType]) errors.push(`${typeName}#${relation}: unknown subject type "${baseType}"`);
        if (rest && !types[baseType]?.relations?.[rest])
          errors.push(`${typeName}#${relation}: unknown userset relation "${allowed}"`);
      }
    } else if ("computed" in rw) {
      if (!rels[rw.computed]) errors.push(`${typeName}#${relation}: computed relation "${rw.computed}" not defined`);
    } else if ("ttu" in rw) {
      const ts = rels[rw.ttu.tupleset];
      if (!ts) {
        errors.push(`${typeName}#${relation}: tupleset "${rw.ttu.tupleset}" not defined`);
      } else if (!("this" in ts)) {
        errors.push(`${typeName}#${relation}: tupleset "${rw.ttu.tupleset}" must be a direct relation`);
      } else {
        const parentTypes = ts.this.map((s) => s.split("#")[0]!.replace(/:\*$/, ""));
        if (!parentTypes.some((pt) => types[pt]?.relations?.[rw.ttu.computed]))
          errors.push(`${typeName}#${relation}: no parent type of "${rw.ttu.tupleset}" defines "${rw.ttu.computed}"`);
      }
    } else if ("union" in rw) {
      rw.union.forEach((c) => visit(typeName, relation, c));
    } else if ("intersection" in rw) {
      rw.intersection.forEach((c) => visit(typeName, relation, c));
    } else {
      visit(typeName, relation, rw.exclusion.base);
      visit(typeName, relation, rw.exclusion.subtract);
    }
  };

  for (const [typeName, def] of Object.entries(types)) {
    for (const [relation, rw] of Object.entries(def.relations ?? {})) visit(typeName, relation, rw);
    for (const ar of def.adminRelations ?? [])
      if (!def.relations?.[ar]) errors.push(`${typeName}: adminRelations references unknown relation "${ar}"`);
  }
  return errors;
}

/** Checks that a tuple's subject is permitted by the direct ("this") rewrite of its relation. */
export function validateTupleAgainstModel(
  model: AuthorizationModel,
  objectType: string,
  relation: string,
  subject: { type: string; id: string; relation?: string },
): string | null {
  const typeDef = model.types[objectType];
  if (!typeDef) return `unknown object type "${objectType}"`;
  const rw = typeDef.relations?.[relation];
  if (!rw) return `type "${objectType}" has no relation "${relation}"`;
  const direct = collectDirect(rw);
  if (direct.length === 0) return `relation "${objectType}#${relation}" is computed and cannot be written directly`;
  const candidate =
    subject.id === "*" ? `${subject.type}:*` : subject.relation ? `${subject.type}#${subject.relation}` : subject.type;
  if (!direct.includes(candidate))
    return `subject "${candidate}" not allowed on ${objectType}#${relation}; allowed: ${direct.join(", ")}`;
  return null;
}

function collectDirect(rw: Rewrite): string[] {
  if ("this" in rw) return rw.this;
  if ("union" in rw) return rw.union.flatMap(collectDirect);
  if ("intersection" in rw) return rw.intersection.flatMap(collectDirect);
  if ("exclusion" in rw) return [...collectDirect(rw.exclusion.base), ...collectDirect(rw.exclusion.subtract)];
  return [];
}
