import { z } from "zod";

const ID = "[A-Za-z0-9_\\-.@|]+";
export const OBJECT_RE = new RegExp(`^([a-z_][a-z0-9_]*):(${ID})$`);
export const SUBJECT_RE = new RegExp(`^([a-z_][a-z0-9_]*):(${ID}|\\*)(?:#([a-z_][a-z0-9_]*))?$`);

export interface ObjectRef {
  type: string;
  id: string;
}

export interface SubjectRef {
  type: string;
  /** "*" is a wildcard: every subject of that type (public access). */
  id: string;
  /** Present for usersets, e.g. group:eng#member. */
  relation?: string;
}

export function parseObject(s: string): ObjectRef {
  const m = OBJECT_RE.exec(s);
  if (!m) throw new Error(`invalid object "${s}", expected "type:id"`);
  return { type: m[1]!, id: m[2]! };
}

export function parseSubject(s: string): SubjectRef {
  const m = SUBJECT_RE.exec(s);
  if (!m) throw new Error(`invalid subject "${s}", expected "type:id" or "type:id#relation"`);
  return m[3] ? { type: m[1]!, id: m[2]!, relation: m[3] } : { type: m[1]!, id: m[2]! };
}

export const formatObject = (o: ObjectRef) => `${o.type}:${o.id}`;
export const formatSubject = (s: SubjectRef) => `${s.type}:${s.id}${s.relation ? `#${s.relation}` : ""}`;

/** The relationship tuple:  (subject) -[relation]-> (object) */
export const TupleSchema = z.object({
  object: z.string().regex(OBJECT_RE, "object must be type:id"),
  relation: z.string().regex(/^[a-z_][a-z0-9_]*$/),
  subject: z.string().regex(SUBJECT_RE, "subject must be type:id or type:id#relation"),
  /** Just-in-time access: the tuple stops granting access at this instant. */
  expiresAt: z.string().datetime({ offset: true }).optional().nullable(),
});

export type TupleKey = z.infer<typeof TupleSchema>;

export interface StoredTuple {
  id: string;
  object: string;
  relation: string;
  subject: string;
  expiresAt: string | null;
  createdAt: string;
  createdRevision: number;
  deletedRevision: number | null;
  createdBy: string | null;
  reason: string | null;
}
