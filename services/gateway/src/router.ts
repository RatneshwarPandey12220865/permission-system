import { z } from "zod";

export const RouteRuleSchema = z.union([
  z.object({
    method: z.union([z.string(), z.array(z.string())]),
    path: z.string().startsWith("/"),
    action: z.string().regex(/^[a-z_][a-z0-9_]*$/),
    /** Resource template; {param} placeholders are filled from the path, e.g. "doc:{id}". */
    resource: z.string().regex(/^[a-z_][a-z0-9_]*:/),
    public: z.literal(false).optional(),
  }),
  z.object({
    method: z.union([z.string(), z.array(z.string())]),
    path: z.string().startsWith("/"),
    public: z.literal(true),
  }),
]);

export type RouteRule = z.infer<typeof RouteRuleSchema>;

export type RouteMatch = { public: true } | { public: false; action: string; resource: string };

interface Compiled {
  methods: Set<string>;
  regex: RegExp;
  params: string[];
  rule: RouteRule;
}

const PARAM_VALUE = /^[A-Za-z0-9_\-.@|]+$/;

/** Maps an HTTP request onto the (action, resource) pair the PDP understands. First match wins. */
export class Router {
  private compiled: Compiled[];

  constructor(rules: unknown) {
    const parsed = z.array(RouteRuleSchema).parse(rules);
    this.compiled = parsed.map((rule) => {
      const params: string[] = [];
      const pattern = rule.path
        .split("/")
        .map((seg) => {
          if (seg.startsWith(":")) {
            params.push(seg.slice(1));
            return "([^/]+)";
          }
          return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        })
        .join("/");
      const methods = new Set((Array.isArray(rule.method) ? rule.method : [rule.method]).map((m) => m.toUpperCase()));
      return { methods, regex: new RegExp(`^${pattern}/?$`), params, rule };
    });
  }

  match(method: string, path: string): RouteMatch | null {
    for (const c of this.compiled) {
      if (!c.methods.has(method.toUpperCase())) continue;
      const m = c.regex.exec(path);
      if (!m) continue;
      if (c.rule.public) return { public: true };
      const values: Record<string, string> = {};
      for (let i = 0; i < c.params.length; i++) {
        const v = decodeURIComponent(m[i + 1]!);
        // Reject values that could smuggle a different object id into the resource.
        if (!PARAM_VALUE.test(v)) return null;
        values[c.params[i]!] = v;
      }
      const resource = c.rule.resource.replace(/\{(\w+)\}/g, (_, name: string) => values[name] ?? "");
      return { public: false, action: c.rule.action, resource };
    }
    return null;
  }
}
