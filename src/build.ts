import type { BuildOption } from "./pb/clientpb/client";
import type { OperationOptions } from "./internal/timeout";

/** JSON values accepted by a build spec's typed option schema. */
export type BuildOptionValue =
  | null
  | boolean
  | string
  | number
  | readonly BuildOptionValue[]
  | { readonly [name: string]: BuildOptionValue };

/** The registration stream must stay open while this builder accepts work. */
export interface BuilderRegistrationOptions extends OperationOptions {
  /** Negotiate host metrics reporting for this registration. */
  hostMetrics?: boolean;
  /** Receives the server's registration ID for use with reportHostMetrics. */
  onHostMetricsRegistration?: (id: string) => void | Promise<void>;
}

/**
 * Encode one typed option, including input references, without silently
 * dropping values or rounding integers. The server validates option names and
 * value types against the referenced spec.
 */
export function buildOption(name: string, value: BuildOptionValue): BuildOption {
  if (typeof name !== "string" || name.trim().length === 0) {
    throw new TypeError("Build option name must be a nonempty string");
  }
  const snapshot = jsonValue(value, new Set<object>());
  return { Name: name, ValueJSON: Buffer.from(JSON.stringify(snapshot), "utf8") };
}

function jsonValue(value: unknown, ancestors: Set<object>): BuildOptionValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)) || Object.is(value, -0)) {
      throw new RangeError("Build option numbers must be finite, preserve their JSON value, and use safe integers");
    }
    return value;
  }
  if (typeof value !== "object") {
    throw new TypeError("Build option values must contain only JSON values");
  }
  if (ancestors.has(value)) throw new TypeError("Build option values must not contain cycles");
  const isArray = Array.isArray(value);
  if (!isArray && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    throw new TypeError("Build option objects must be plain JSON objects");
  }
  ancestors.add(value);
  try {
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const expectedKeys = isArray ? value.length : undefined;
    const entries: [string, BuildOptionValue][] = [];
    for (const key of Reflect.ownKeys(descriptors)) {
      if (isArray && key === "length") continue;
      const descriptor = descriptors[key as string];
      if (typeof key !== "string" || !descriptor.enumerable || !("value" in descriptor)) {
        throw new TypeError("Build option properties must be enumerable JSON data properties");
      }
      if (isArray && (!/^(0|[1-9][0-9]*)$/u.test(key) || Number(key) >= expectedKeys!)) {
        throw new TypeError("Build option arrays must not have extra properties");
      }
      entries.push([key, jsonValue(descriptor.value, ancestors)]);
    }
    if (isArray) {
      if (entries.length !== expectedKeys) throw new TypeError("Build option arrays must not contain holes");
      return entries.map(([, entry]) => entry);
    }
    // A null prototype preserves keys such as __proto__ as ordinary JSON data.
    return Object.assign(Object.create(null) as Record<string, BuildOptionValue>, Object.fromEntries(entries));
  } finally {
    ancestors.delete(value);
  }
}
