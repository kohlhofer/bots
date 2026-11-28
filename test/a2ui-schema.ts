// A small JSON Schema (2020-12) checker for the keywords the published A2UI v1.0 schemas use, so a test can run what bots makes through them without a
// dependency. It is only as strict as these keywords: type, enum, const, properties, required, additionalProperties, unevaluatedProperties, items,
// minItems, minimum, minProperties, pattern, format (date, date-time), $ref, allOf, anyOf, oneOf, not and if/then. `discriminator`, `description`,
// `default` and the like are annotations. A `$ref` to the JSON Schema metaschema accepts anything (the schemas use it only to say "a schema"), and
// `patternProperties`/`propertyNames` are not checked. Each document is looked up by the file name a `$ref` uses.

type Json = unknown;
type Schema = Record<string, any> | boolean;
export type Docs = Record<string, Schema>;
type Result = { errors: string[]; seen: Set<string> };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const deepEqual = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const typeOk = (t: string, v: unknown): boolean =>
	t === "object" ? isObj(v) : t === "array" ? Array.isArray(v) : t === "string" ? typeof v === "string" : t === "boolean" ? typeof v === "boolean" : t === "null" ? v === null : t === "integer" ? Number.isInteger(v) : t === "number" ? typeof v === "number" : false;

function pointer(doc: Schema, frag: string): Schema {
	let at: any = doc;
	for (const part of frag.split("/").slice(1)) at = at?.[part.replace(/~1/g, "/").replace(/~0/g, "~")];
	if (at === undefined) throw new Error(`no schema at #${frag}`);
	return at;
}

export function checker(docs: Docs) {
	function resolve(ref: string, here: string): { schema: Schema; file: string } | "any" {
		if (ref.startsWith("https://json-schema.org/")) return "any";
		const [file, frag = ""] = ref.split("#");
		const name = file === "" ? here : file;
		const doc = docs[name];
		if (doc === undefined) throw new Error(`no document ${name} (from ${here})`);
		return { schema: frag ? pointer(doc, frag) : doc, file: name };
	}
	function check(schema: Schema, data: Json, file: string, at: string): Result {
		const out: Result = { errors: [], seen: new Set() };
		if (schema === true) return out;
		if (schema === false) return { errors: [`${at}: nothing is allowed here`], seen: out.seen };
		const fail = (m: string) => out.errors.push(`${at || "/"}: ${m}`);
		const merge = (r: Result) => {
			out.errors.push(...r.errors);
			for (const k of r.seen) out.seen.add(k);
		};
		if (typeof schema.$ref === "string") {
			const r = resolve(schema.$ref, file);
			if (r !== "any") merge(check(r.schema, data, r.file, at));
		}
		if (schema.type !== undefined) {
			const ts = Array.isArray(schema.type) ? schema.type : [schema.type];
			if (!ts.some((t: string) => typeOk(t, data))) fail(`not ${ts.join(" or ")}`);
		}
		if (schema.enum && !schema.enum.some((e: unknown) => deepEqual(e, data))) fail(`not one of ${JSON.stringify(schema.enum)}`);
		if ("const" in schema && !deepEqual(schema.const, data)) fail(`not ${JSON.stringify(schema.const)}`);
		if (typeof data === "string") {
			if (schema.pattern && !new RegExp(schema.pattern, "u").test(data)) fail(`does not match ${schema.pattern}`);
			if (schema.format === "date-time" && Number.isNaN(Date.parse(data))) fail("not a date-time");
			if (schema.format === "date" && !/^\d{4}-\d{2}-\d{2}$/.test(data)) fail("not a date");
		}
		if (typeof data === "number" && typeof schema.minimum === "number" && data < schema.minimum) fail(`below ${schema.minimum}`);
		if (Array.isArray(data)) {
			if (typeof schema.minItems === "number" && data.length < schema.minItems) fail(`fewer than ${schema.minItems} items`);
			if (schema.items) data.forEach((x, i) => merge(check(schema.items, x, file, `${at}/${i}`)));
		}
		if (isObj(data)) {
			const props = (schema.properties ?? {}) as Record<string, Schema>;
			for (const [k, sub] of Object.entries(props)) if (k in data) {
				out.seen.add(k);
				merge(check(sub, data[k], file, `${at}/${k}`));
			}
			for (const k of schema.required ?? []) if (!(k in data)) fail(`${k} is required`);
			if (typeof schema.minProperties === "number" && Object.keys(data).length < schema.minProperties) fail("too few properties");
			if (schema.additionalProperties !== undefined) {
				for (const k of Object.keys(data)) {
					if (k in props) continue;
					out.seen.add(k);
					if (schema.additionalProperties === false) fail(`${k} is not allowed`);
					else merge(check(schema.additionalProperties, data[k], file, `${at}/${k}`));
				}
			}
		}
		for (const sub of schema.allOf ?? []) merge(check(sub, data, file, at));
		if (schema.anyOf) {
			const ok = schema.anyOf.map((s: Schema) => check(s, data, file, at)).filter((r: Result) => !r.errors.length);
			if (!ok.length) fail("matches none of anyOf");
			for (const r of ok) for (const k of r.seen) out.seen.add(k);
		}
		if (schema.oneOf) {
			const ok = schema.oneOf.map((s: Schema) => check(s, data, file, at)).filter((r: Result) => !r.errors.length);
			if (ok.length !== 1) fail(`matches ${ok.length} of oneOf`);
			else for (const k of ok[0].seen) out.seen.add(k);
		}
		if (schema.not && !check(schema.not, data, file, at).errors.length) fail("matches a schema it must not");
		if (schema.if) {
			if (!check(schema.if, data, file, at).errors.length) {
				if (schema.then) merge(check(schema.then, data, file, at));
			} else if (schema.else) merge(check(schema.else, data, file, at));
		}
		if (schema.unevaluatedProperties !== undefined && isObj(data)) {
			for (const k of Object.keys(data)) {
				if (out.seen.has(k)) continue;
				if (schema.unevaluatedProperties === false) fail(`${k} is not evaluated by any keyword`);
				out.seen.add(k);
			}
		}
		return out;
	}
	return {
		/** The errors of `data` against `schema` of the document `file`, empty when it is valid. */
		errors: (file: string, data: Json, frag = ""): string[] => {
			const r = resolve(`${file}#${frag}`, file);
			return r === "any" ? [] : check(r.schema, data, r.file, "").errors;
		},
	};
}
