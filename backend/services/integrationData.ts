import * as v from "valibot";
import { logger } from "./logger.ts";

type Source = { service: string; endpoint: string };

export const lenient = <Schema extends v.GenericSchema>(schema: Schema) =>
  v.fallback(v.optional(schema), undefined);
export const oneOrMany = <Schema extends v.GenericSchema>(item: Schema) =>
  lenient(v.union([v.array(item), item]));
export const lenientText = lenient(v.string());
export const lenientCount = lenient(v.union([v.number(), v.string()]));

const unreadable = ({ service, endpoint }: Source, reason: string) =>
  new Error(`${service} sent ${endpoint.split("?")[0]} data Aurral can't read: ${reason}`);

type ContainsStrictObject<S> = S extends { readonly type: "object" | "strict_object" }
  ? true
  : S extends { readonly entries: infer Entries }
    ? true extends { [K in keyof Entries]: ContainsStrictObject<Entries[K]> }[keyof Entries]
      ? true
      : false
    : S extends { readonly item: infer Item }
      ? ContainsStrictObject<Item>
      : S extends { readonly wrapped: infer Wrapped }
        ? ContainsStrictObject<Wrapped>
        : S extends { readonly value: infer Value }
          ? ContainsStrictObject<Value>
          : S extends { readonly options: readonly (infer Option)[] }
            ? true extends ContainsStrictObject<Option>
              ? true
              : false
            : S extends { readonly items: readonly (infer Item)[] }
              ? true extends ContainsStrictObject<Item>
                ? true
                : false
              : false;

type StrictObjectError = {
  readonly "Integration schemas must use v.looseObject() instead of v.object() so unknown keys survive round-trips": never;
};

export type LooseIntegrationSchema<Schema extends v.GenericSchema> = Schema &
  (ContainsStrictObject<Schema> extends true ? StrictObjectError : unknown);

export function readOne<Schema extends v.GenericSchema>(
  schema: LooseIntegrationSchema<Schema>,
  data: unknown,
  source: Source,
): v.InferOutput<Schema> {
  const result = v.safeParse(schema, data);
  if (!result.success) throw unreadable(source, v.summarize(result.issues));
  return result.output;
}

export function readMany<Schema extends v.GenericSchema>(
  schema: LooseIntegrationSchema<Schema>,
  data: unknown,
  source: Source,
): v.InferOutput<Schema>[] {
  if (!Array.isArray(data)) throw unreadable(source, "expected a list");
  const items: v.InferOutput<Schema>[] = [];
  let skipped = 0;
  let issue = "";
  for (const record of data) {
    const result = v.safeParse(schema, record);
    if (result.success) {
      items.push(result.output);
    } else {
      skipped += 1;
      issue ||= v.summarize(result.issues);
    }
  }
  if (skipped > 0) {
    logger.warn(
      source.service.toLowerCase(),
      `Skipped ${source.service} records Aurral can't read`,
      {
        endpoint: source.endpoint.split("?")[0],
        skipped,
        issue,
      },
    );
  }
  return items;
}
