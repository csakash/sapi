/**
 * JSON Schema for the schemas clients declare: tool parameters and JSON output (ARI-42 OUT-1).
 *
 * Two halves:
 *   - `checkSchema` runs when a request arrives, on sapi's own thread. It checks the schema's
 *     shape and size, compiles (never runs) its regular expressions and resolves its `$ref`s, so
 *     a schema sapi can't check is refused with a 400 before any provider work.
 *   - `validate` checks one value (tool arguments, a JSON answer) against a schema. It runs inside
 *     the output-check worker (`src/output-check.ts`), never on the gateway's own thread: a
 *     regular expression from the request can take exponential time, and the worker is stopped
 *     when it overruns, so the gateway and its kill switches stay responsive (AUTH-4).
 *
 * It is an interpreter: no code is generated from a schema (no ajv, no Zod JIT). Keywords sapi
 * knows but can't check are refused rather than skipped, so sapi never claims to have checked
 * something it didn't; keywords it doesn't know are annotations, as the JSON Schema spec says.
 * Messages name schema paths only, never values.
 */
import { isIP } from "node:net";
import { GatewayError } from "./canonical.ts";

export type JsonSchema = boolean | { [k: string]: unknown };

export const SCHEMA_LIMITS = {
  maxBytes: 64 * 1024,
  maxDepth: 32,
  maxNodes: 2000,
  maxPatternLength: 1000,
  maxEnum: 1000,
} as const;

/** Keywords sapi knows but doesn't check: refused, so nothing is silently left unchecked. */
const UNSUPPORTED = [
  "unevaluatedProperties",
  "unevaluatedItems",
  "$dynamicRef",
  "$dynamicAnchor",
  "$recursiveRef",
  "$recursiveAnchor",
];

const TYPES = new Set(["string", "number", "integer", "boolean", "object", "array", "null"]);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isSchema = (v: unknown): v is JsonSchema => typeof v === "boolean" || isObj(v);
const isCount = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0;

/** A schema key or property name that is safe to show; anything else is masked. */
function seg(k: string): string {
  return /^[A-Za-z0-9_$-]{1,64}$/.test(k) ? `.${k}` : ".(name)";
}

/** Compile a JSON Schema regular expression (ECMA-262): with the `u` flag when it allows it. */
export function compilePattern(p: string): RegExp | null {
  if (p.length > SCHEMA_LIMITS.maxPatternLength) return null;
  try {
    return new RegExp(p, "u");
  } catch {
    try {
      return new RegExp(p);
    } catch {
      return null;
    }
  }
}

/** Follow a local `$ref` ("#" or "#/a/b"); undefined when it doesn't point at a schema. */
export function resolveRef(root: JsonSchema, ref: string): JsonSchema | undefined {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  let node: unknown = root;
  for (const raw of ref.slice(2).split("/")) {
    let part: string;
    try {
      part = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
    } catch {
      return undefined;
    }
    if (Array.isArray(node) && /^\d+$/.test(part)) node = node[Number(part)];
    else if (isObj(node) && Object.hasOwn(node, part)) node = node[part];
    else return undefined;
  }
  return isSchema(node) ? node : undefined;
}

class SchemaProblem extends Error {
  constructor(
    readonly path: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Check a client's schema before it is used. Throws a 400 naming `where` and the schema path.
 * `rootMustBeObject` is set for tool parameters and JSON answers (both APIs require an object).
 */
export function checkSchema(schema: unknown, where: string, opts: { rootMustBeObject?: boolean } = {}): JsonSchema {
  const fail = (path: string, msg: string): never => {
    throw new GatewayError("bad_request", `Invalid request: ${where}${path === "$" ? "" : path.slice(1)}: ${msg}`, {
      param: where,
    });
  };
  if (!isSchema(schema)) fail("$", "a JSON Schema must be an object.");
  let size: number;
  try {
    size = JSON.stringify(schema).length;
  } catch {
    return fail("$", "the schema isn't valid JSON.");
  }
  if (size > SCHEMA_LIMITS.maxBytes) fail("$", `the schema is larger than ${SCHEMA_LIMITS.maxBytes / 1024} KB.`);
  const root = schema as JsonSchema;
  if (opts.rootMustBeObject && isObj(root) && root.type !== undefined && root.type !== "object")
    fail("$", 'the schema must describe an object ("type": "object").');
  let nodes = 0;
  const walk = (s: unknown, path: string, depth: number): void => {
    if (++nodes > SCHEMA_LIMITS.maxNodes)
      throw new SchemaProblem("$", `the schema has more than ${SCHEMA_LIMITS.maxNodes} parts.`);
    if (depth > SCHEMA_LIMITS.maxDepth)
      throw new SchemaProblem(path, `the schema is nested more than ${SCHEMA_LIMITS.maxDepth} levels deep.`);
    if (typeof s === "boolean") return;
    if (!isObj(s)) throw new SchemaProblem(path, "expected a schema (an object or a boolean).");
    for (const k of UNSUPPORTED)
      if (Object.hasOwn(s, k)) throw new SchemaProblem(path + seg(k), `"${k}" isn't supported by sapi.`);
    const sub = (k: string) => {
      if (Object.hasOwn(s, k)) walk(s[k], path + seg(k), depth + 1);
    };
    const subMap = (k: string) => {
      if (!Object.hasOwn(s, k)) return;
      const m = s[k];
      if (!isObj(m)) throw new SchemaProblem(path + seg(k), "expected an object of schemas.");
      for (const [name, v] of Object.entries(m)) walk(v, path + seg(k) + seg(name), depth + 1);
    };
    const subList = (k: string, nonEmpty: boolean) => {
      if (!Object.hasOwn(s, k)) return;
      const l = s[k];
      if (!Array.isArray(l) || (nonEmpty && l.length === 0))
        throw new SchemaProblem(path + seg(k), "expected a list of schemas.");
      l.forEach((v, i) => {
        walk(v, `${path}${seg(k)}[${i}]`, depth + 1);
      });
    };
    const want = (k: string, ok: (v: unknown) => boolean, what: string) => {
      if (Object.hasOwn(s, k) && !ok(s[k])) throw new SchemaProblem(path + seg(k), `expected ${what}.`);
    };

    if (Object.hasOwn(s, "type")) {
      const t = s.type;
      const list = Array.isArray(t) ? t : [t];
      if (list.length === 0 || !list.every((x) => typeof x === "string" && TYPES.has(x)))
        throw new SchemaProblem(path + seg("type"), "expected a JSON Schema type or a list of them.");
    }
    want(
      "enum",
      (v) => Array.isArray(v) && v.length <= SCHEMA_LIMITS.maxEnum,
      `a list of at most ${SCHEMA_LIMITS.maxEnum} values`,
    );
    want("required", (v) => Array.isArray(v) && v.every((x) => typeof x === "string"), "a list of property names");
    for (const k of [
      "minProperties",
      "maxProperties",
      "minItems",
      "maxItems",
      "minContains",
      "maxContains",
      "minLength",
      "maxLength",
    ])
      want(k, isCount, "a whole number, 0 or more");
    for (const k of ["minimum", "maximum"]) want(k, (v) => typeof v === "number" && Number.isFinite(v), "a number");
    for (const k of ["exclusiveMinimum", "exclusiveMaximum"])
      want(k, (v) => typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)), "a number");
    want("multipleOf", (v) => typeof v === "number" && Number.isFinite(v) && v > 0, "a number above 0");
    want("uniqueItems", (v) => typeof v === "boolean", "true or false");
    want("nullable", (v) => typeof v === "boolean", "true or false");
    want("format", (v) => typeof v === "string", "a string");
    if (Object.hasOwn(s, "pattern")) {
      if (typeof s.pattern !== "string" || !compilePattern(s.pattern))
        throw new SchemaProblem(
          path + seg("pattern"),
          `expected a valid regular expression of at most ${SCHEMA_LIMITS.maxPatternLength} characters.`,
        );
    }
    if (Object.hasOwn(s, "patternProperties")) {
      const pp = s.patternProperties;
      if (!isObj(pp)) throw new SchemaProblem(path + seg("patternProperties"), "expected an object of schemas.");
      for (const [p, v] of Object.entries(pp)) {
        if (!compilePattern(p))
          throw new SchemaProblem(path + seg("patternProperties"), "expected valid regular expressions as keys.");
        walk(v, `${path}${seg("patternProperties")}.(pattern)`, depth + 1);
      }
    }
    if (Object.hasOwn(s, "dependentRequired")) {
      const d = s.dependentRequired;
      if (!isObj(d) || !Object.values(d).every((l) => Array.isArray(l) && l.every((x) => typeof x === "string")))
        throw new SchemaProblem(path + seg("dependentRequired"), "expected an object of property-name lists.");
    }
    if (Object.hasOwn(s, "dependencies")) {
      const d = s.dependencies;
      if (!isObj(d)) throw new SchemaProblem(path + seg("dependencies"), "expected an object.");
      for (const [name, v] of Object.entries(d)) {
        if (Array.isArray(v)) {
          if (!v.every((x) => typeof x === "string"))
            throw new SchemaProblem(path + seg("dependencies") + seg(name), "expected property names.");
        } else walk(v, path + seg("dependencies") + seg(name), depth + 1);
      }
    }
    if (Object.hasOwn(s, "$ref")) {
      if (typeof s.$ref !== "string" || resolveRef(root, s.$ref) === undefined)
        throw new SchemaProblem(
          path + seg("$ref"),
          '"$ref" must point at a schema inside the same schema ("#/$defs/…").',
        );
    }
    subMap("properties");
    subMap("$defs");
    subMap("definitions");
    subMap("dependentSchemas");
    for (const k of [
      "additionalProperties",
      "propertyNames",
      "additionalItems",
      "contains",
      "not",
      "if",
      "then",
      "else",
    ])
      sub(k);
    if (Object.hasOwn(s, "items")) {
      if (Array.isArray(s.items)) subList("items", false);
      else sub("items");
    }
    subList("prefixItems", false);
    for (const k of ["anyOf", "oneOf", "allOf"]) subList(k, true);
  };
  try {
    walk(root, "$", 0);
  } catch (e) {
    if (e instanceof SchemaProblem) fail(e.path, e.message);
    throw e;
  }
  return root;
}

// ---------------------------------------------------------------------------------------------
// Validation (runs in the output-check worker)

export type Problem = { path: string; message: string };

export const DEFAULT_MAX_STEPS = 200_000;
const MAX_VALUE_DEPTH = 128;

class TooComplex extends Error {}

/** JSON with sorted keys: equal values give equal strings (for enum, const and uniqueItems). */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (isObj(v))
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

const typeName = (v: unknown): string =>
  v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "number" ? "number" : typeof v;

function hasType(v: unknown, t: string): boolean {
  if (t === "integer") return typeof v === "number" && Number.isInteger(v);
  if (t === "number") return typeof v === "number" && Number.isFinite(v);
  return typeName(v) === t;
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^([01]\d|2[0-3]):([0-5]\d):([0-5]\d|60)(\.\d+)?([Zz]|[+-]([01]\d|2[0-3]):[0-5]\d)?$/;

function validDate(s: string): boolean {
  const m = DATE.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** The common formats; any other format is an annotation, as the spec allows. */
function formatOk(format: string, s: string): boolean {
  switch (format) {
    case "date":
      return validDate(s);
    case "time":
      return TIME.test(s);
    case "date-time": {
      const i = s.search(/[Tt ]/);
      return i === 10 && validDate(s.slice(0, 10)) && TIME.test(s.slice(11)) && /([Zz]|[+-]\d\d:\d\d)$/.test(s);
    }
    case "email":
      return s.length <= 320 && /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(s);
    case "uuid":
      return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(s);
    case "ipv4":
      return isIP(s) === 4;
    case "ipv6":
      return isIP(s) === 6;
    case "uri":
      return /^[A-Za-z][A-Za-z0-9+.-]*:/.test(s) && URL.canParse(s);
    case "hostname":
      return s.length <= 253 && /^(?!-)[A-Za-z0-9-]{1,63}(?<!-)(\.(?!-)[A-Za-z0-9-]{1,63}(?<!-))*\.?$/.test(s);
    default:
      return true;
  }
}

class Validator {
  private steps = 0;
  private readonly regexes = new Map<string, RegExp | null>();

  constructor(
    private readonly root: JsonSchema,
    private readonly maxSteps: number,
  ) {}

  private re(p: string): RegExp | null {
    if (!this.regexes.has(p)) this.regexes.set(p, compilePattern(p));
    return this.regexes.get(p)!;
  }

  check(s: JsonSchema, v: unknown, path: string, depth: number): Problem | null {
    if (++this.steps > this.maxSteps) throw new TooComplex();
    if (depth > MAX_VALUE_DEPTH) return { path, message: "is nested too deeply" };
    if (s === true) return null;
    if (s === false) return { path, message: "isn't allowed here" };
    if (s.nullable === true && v === null) return null;
    const bad = (message: string, at = path): Problem => ({ path: at, message });

    if (typeof s.$ref === "string") {
      const target = resolveRef(this.root, s.$ref);
      if (target === undefined) return bad("refers to a schema that doesn't exist");
      const p = this.check(target, v, path, depth + 1);
      if (p) return p;
    }
    if (s.type !== undefined) {
      const types = Array.isArray(s.type) ? (s.type as string[]) : [s.type as string];
      if (!types.some((t) => hasType(v, t))) return bad(`should be ${types.join(" or ")}, not ${typeName(v)}`);
    }
    if (Array.isArray(s.enum)) {
      const c = canonical(v);
      if (!s.enum.some((e) => canonical(e) === c)) return bad("isn't one of the allowed values");
    }
    if (Object.hasOwn(s, "const") && canonical(s.const) !== canonical(v)) return bad("isn't the required value");

    if (typeof v === "string") {
      const len = [...v].length;
      if (isCount(s.minLength) && len < (s.minLength as number))
        return bad(`is shorter than ${s.minLength} characters`);
      if (isCount(s.maxLength) && len > (s.maxLength as number)) return bad(`is longer than ${s.maxLength} characters`);
      if (typeof s.pattern === "string") {
        const r = this.re(s.pattern);
        if (!r?.test(v)) return bad("doesn't match the required pattern");
      }
      if (typeof s.format === "string" && !formatOk(s.format, v)) return bad(`isn't a valid ${s.format.slice(0, 32)}`);
    }

    if (typeof v === "number") {
      const exMin = s.exclusiveMinimum;
      const exMax = s.exclusiveMaximum;
      if (typeof s.minimum === "number" && (exMin === true ? v <= s.minimum : v < s.minimum))
        return bad(`is below the minimum ${s.minimum}`);
      if (typeof s.maximum === "number" && (exMax === true ? v >= s.maximum : v > s.maximum))
        return bad(`is above the maximum ${s.maximum}`);
      if (typeof exMin === "number" && v <= exMin) return bad(`should be above ${exMin}`);
      if (typeof exMax === "number" && v >= exMax) return bad(`should be below ${exMax}`);
      if (typeof s.multipleOf === "number") {
        const q = v / s.multipleOf;
        if (!Number.isFinite(q) || Math.abs(q - Math.round(q)) > 1e-9)
          return bad(`isn't a multiple of ${s.multipleOf}`);
      }
    }

    if (isObj(v)) {
      const p = this.checkObject(s, v, path, depth);
      if (p) return p;
    }
    if (Array.isArray(v)) {
      const p = this.checkArray(s, v, path, depth);
      if (p) return p;
    }

    if (Array.isArray(s.allOf))
      for (const sub of s.allOf as JsonSchema[]) {
        const p = this.check(sub, v, path, depth + 1);
        if (p) return p;
      }
    if (Array.isArray(s.anyOf) && !(s.anyOf as JsonSchema[]).some((sub) => !this.check(sub, v, path, depth + 1)))
      return bad("doesn't match any of the allowed shapes");
    if (Array.isArray(s.oneOf)) {
      let n = 0;
      for (const sub of s.oneOf as JsonSchema[]) if (!this.check(sub, v, path, depth + 1)) n++;
      if (n !== 1)
        return bad(n === 0 ? "doesn't match any of the allowed shapes" : "matches more than one of the allowed shapes");
    }
    if (isSchema(s.not) && !this.check(s.not, v, path, depth + 1)) return bad("matches a shape that isn't allowed");
    if (isSchema(s.if)) {
      const branch = this.check(s.if, v, path, depth + 1) ? s.else : s.then;
      if (isSchema(branch)) {
        const p = this.check(branch, v, path, depth + 1);
        if (p) return p;
      }
    }
    return null;
  }

  private checkObject(
    s: Record<string, unknown>,
    v: Record<string, unknown>,
    path: string,
    depth: number,
  ): Problem | null {
    const keys = Object.keys(v);
    if (Array.isArray(s.required))
      for (const r of s.required as string[])
        if (!Object.hasOwn(v, r)) return { path, message: `is missing the required property ${seg(r).slice(1)}` };
    if (isCount(s.minProperties) && keys.length < (s.minProperties as number))
      return { path, message: `has fewer than ${s.minProperties} properties` };
    if (isCount(s.maxProperties) && keys.length > (s.maxProperties as number))
      return { path, message: `has more than ${s.maxProperties} properties` };
    const props = isObj(s.properties) ? s.properties : {};
    const patterns = isObj(s.patternProperties) ? Object.entries(s.patternProperties) : [];
    for (const k of keys) {
      const at = path + seg(k);
      let matched = false;
      if (Object.hasOwn(props, k)) {
        matched = true;
        const p = this.check(props[k] as JsonSchema, v[k], at, depth + 1);
        if (p) return p;
      }
      for (const [pat, sub] of patterns) {
        const r = this.re(pat);
        if (r?.test(k)) {
          matched = true;
          const p = this.check(sub as JsonSchema, v[k], at, depth + 1);
          if (p) return p;
        }
      }
      if (!matched && Object.hasOwn(s, "additionalProperties")) {
        const ap = s.additionalProperties as JsonSchema;
        if (ap === false) return { path, message: "has a property that isn't allowed" };
        const p = this.check(ap, v[k], at, depth + 1);
        if (p) return p;
      }
      if (isSchema(s.propertyNames) && this.check(s.propertyNames, k, path, depth + 1))
        return { path, message: "has a property name that isn't allowed" };
    }
    const depReq = isObj(s.dependentRequired) ? s.dependentRequired : {};
    const depAll = isObj(s.dependencies) ? s.dependencies : {};
    const depSchemas = isObj(s.dependentSchemas) ? s.dependentSchemas : {};
    for (const k of keys) {
      const need = [
        ...(Array.isArray(depReq[k]) ? (depReq[k] as string[]) : []),
        ...(Array.isArray(depAll[k]) ? (depAll[k] as string[]) : []),
      ];
      for (const n of need)
        if (!Object.hasOwn(v, n)) return { path, message: `is missing the required property ${seg(n).slice(1)}` };
      for (const sub of [depSchemas[k], Array.isArray(depAll[k]) ? undefined : depAll[k]]) {
        if (isSchema(sub)) {
          const p = this.check(sub, v, path, depth + 1);
          if (p) return p;
        }
      }
    }
    return null;
  }

  private checkArray(s: Record<string, unknown>, v: unknown[], path: string, depth: number): Problem | null {
    if (isCount(s.minItems) && v.length < (s.minItems as number))
      return { path, message: `has fewer than ${s.minItems} items` };
    if (isCount(s.maxItems) && v.length > (s.maxItems as number))
      return { path, message: `has more than ${s.maxItems} items` };
    const tuple = Array.isArray(s.prefixItems) ? s.prefixItems : Array.isArray(s.items) ? s.items : [];
    const rest = Array.isArray(s.prefixItems) ? s.items : Array.isArray(s.items) ? s.additionalItems : s.items;
    for (let i = 0; i < v.length; i++) {
      const sub = i < tuple.length ? tuple[i] : rest;
      if (!isSchema(sub)) continue;
      const p = this.check(sub, v[i], `${path}[${i}]`, depth + 1);
      if (p) return p;
    }
    if (isSchema(s.contains)) {
      let n = 0;
      for (const item of v) if (!this.check(s.contains, item, path, depth + 1)) n++;
      const min = isCount(s.minContains) ? (s.minContains as number) : 1;
      if (n < min) return { path, message: "doesn't contain the required items" };
      if (isCount(s.maxContains) && n > (s.maxContains as number))
        return { path, message: "contains too many matching items" };
    }
    if (s.uniqueItems === true) {
      const seen = new Set<string>();
      for (const item of v) {
        const c = canonical(item);
        if (seen.has(c)) return { path, message: "has duplicate items" };
        seen.add(c);
      }
    }
    return null;
  }
}

/** Check one value against a schema that passed `checkSchema`. Null means it fits. */
export function validate(schema: JsonSchema, value: unknown, maxSteps = DEFAULT_MAX_STEPS): Problem | null {
  try {
    return new Validator(schema, maxSteps).check(schema, value, "$", 0);
  } catch (e) {
    if (e instanceof TooComplex || e instanceof RangeError)
      return { path: "$", message: "is too complex to check against this schema" };
    throw e;
  }
}
