const YAML_OUTPUT = /\s(?:-o|--output)[ =]*["']?yaml\b/;
/** A pipeline, a redirect or a second command: the output is not one object. */
const COMPOUND = /[|;&<>\n]/;
const TOP_LEVEL_KEY = /^([A-Za-z][A-Za-z0-9]*):(?:\s|$)/;

interface Nested {
  indent: string;
  fields: Map<string, string[]>;
}

/** The fields nested directly under a top-level one, or null when it holds a value or a list. */
function nestedFields(block: readonly string[]): Nested | null {
  const indent = /^ +(?=[^\s-])/.exec(block[1] ?? "")?.[0];
  if (!indent) return null;
  const fields = new Map<string, string[]>();
  let field: string[] | undefined;
  for (const line of block.slice(1)) {
    const key = line.startsWith(indent) && /^([^\s:-][^\s:]*):(?:\s|$)/.exec(line.slice(indent.length))?.[1];
    if (key) {
      field = [];
      fields.set(key, field);
    }
    if (!field) return null;
    field.push(line);
  }
  return { indent, fields };
}

/** A field printed twice as one, the later value winning, or null when that is not safe. */
function mergeCopies(first: readonly string[], second: readonly string[]): string[] | null {
  const a = nestedFields(first);
  const b = nestedFields(second);
  if (!a || !b || a.indent !== b.indent) return null;
  return [second[0], ...[...new Map([...a.fields, ...b.fields]).values()].flat()];
}

/**
 * `oc get -o yaml` with its top-level fields in alphabetical order, as the
 * real tool prints them: models sometimes put `status` first, or print `spec`
 * or `status` twice. Anything that is not a single object is unchanged.
 */
export function orderYamlFields(output: string, command: string): string {
  if (!YAML_OUTPUT.test(command) || COMPOUND.test(command.trim())) return output;

  const blocks: { key: string; lines: string[] }[] = [];
  for (const line of output.split("\n")) {
    const key = TOP_LEVEL_KEY.exec(line)?.[1];
    if (key) {
      blocks.push({ key, lines: [line] });
    } else if (blocks.length > 0 && /^(?:\s|- |-?$)/.test(line)) {
      blocks[blocks.length - 1].lines.push(line);
    } else {
      return output;
    }
  }

  const fields = new Map<string, string[]>();
  for (const { key, lines } of blocks) {
    const earlier = fields.get(key);
    // Any other repeated field, such as `metadata`, starts a second object.
    const merged = !earlier
      ? lines
      : key === "spec" || key === "status"
        ? mergeCopies(earlier, lines)
        : null;
    if (!merged) return output;
    fields.set(key, merged);
  }
  if (!fields.has("kind")) return output;

  return [...fields.keys()]
    .sort()
    .flatMap((key) => fields.get(key) ?? [])
    .join("\n");
}
