import { buildOption, type BuildOptionValue } from "../build";

test("build options preserve JSON values and detach their encoded bytes from caller mutations", () => {
  const value = { enabled: false, count: 0, ratio: 1.5, text: "☃", empty: null, nested: [{ kind: "input-artifact", name: "source" }] };
  const option = buildOption("settings", value);
  expect(option.Name).toBe("settings");
  expect(JSON.parse(option.ValueJSON.toString("utf8"))).toEqual(value);
  value.nested[0].name = "changed";
  expect(JSON.parse(option.ValueJSON.toString("utf8")).nested[0].name).toBe("source");
});

test.each<BuildOptionValue>([null, true, false, "", 0, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 0.125, [], {}])(
  "build options encode JSON scalar and collection %p", (value) => {
    expect(JSON.parse(buildOption("value", value).ValueJSON.toString("utf8"))).toEqual(value);
  },
);

test.each([NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, Number.MIN_SAFE_INTEGER - 1, -0])(
  "build options reject numbers that cannot be preserved: %p", (value) => {
    expect(() => buildOption("number", value)).toThrow(RangeError);
  },
);

test.each([undefined, 1n, Symbol("value"), () => true, new Date(), Buffer.from("data"), new Map(), { nested: undefined }, [undefined], new Array(2)])(
  "build options reject values JSON would silently alter: %p", (value) => {
    expect(() => buildOption("value", value as BuildOptionValue)).toThrow(TypeError);
  },
);

test("build options reject cycles while allowing repeated noncyclic references", () => {
  const cycle: Record<string, BuildOptionValue> = {};
  cycle.self = cycle;
  expect(() => buildOption("cycle", cycle)).toThrow(/cycles/);
  const shared = { name: "shared" };
  expect(JSON.parse(buildOption("shared", [shared, shared]).ValueJSON.toString("utf8"))).toEqual([shared, shared]);
});

test("build options reject accessors without invoking them and do not invoke toJSON methods", () => {
  const getter = jest.fn(() => "value");
  const toJSON = jest.fn(() => ({ serialized: true }));
  expect(() => buildOption("getter", Object.defineProperty({}, "value", { enumerable: true, get: getter }))).toThrow(TypeError);
  expect(() => buildOption("method", { toJSON } as unknown as BuildOptionValue)).toThrow(TypeError);
  expect(getter).not.toHaveBeenCalled();
  expect(toJSON).not.toHaveBeenCalled();
});

test("build options preserve plain objects with special keys", () => {
  const input = JSON.parse('{"__proto__":{"value":1},"constructor":false}');
  expect(JSON.parse(buildOption("object", input).ValueJSON.toString("utf8"))).toEqual(input);
});

test.each(["", " ", null, 1])("build options reject invalid name %p", (name) => {
  expect(() => buildOption(name as string, true)).toThrow(TypeError);
});
