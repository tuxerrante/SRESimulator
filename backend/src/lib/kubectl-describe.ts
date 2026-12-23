/**
 * kubectl's generic describer (k8s.io/kubectl/pkg/describe, genericDescriber),
 * which `oc describe` uses for a custom resource such as a Machine: name,
 * namespace, labels and annotations, then every other field of the object
 * with its keys sorted and named by `smartLabelFor`, then the events, all
 * through a tabwriter with a padding of two.
 */

export type Unstructured = { [key: string]: UnstructuredValue };
export type UnstructuredValue = string | number | boolean | null | Unstructured | UnstructuredValue[];

export interface DescribedEvent {
  type: "Normal" | "Warning";
  reason: string;
  /** HumanDuration since the event, e.g. `95s`. */
  age: string;
  from: string;
  message: string;
}

/** fatih/camelcase.Split: runs of one character class, an upper run giving its last letter to a lower run after it. */
function camelSplit(field: string): string[] {
  const kind = (char: string) =>
    /[a-z]/.test(char) ? 1 : /[A-Z]/.test(char) ? 2 : /[0-9]/.test(char) ? 3 : 4;
  const runs: string[][] = [];
  let last = 0;
  for (const char of field) {
    const current = kind(char);
    if (current === last) runs[runs.length - 1].push(char);
    else runs.push([char]);
    last = current;
  }
  for (let i = 0; i < runs.length - 1; i++) {
    if (kind(runs[i][0]) === 2 && kind(runs[i + 1][0]) === 1) {
      runs[i + 1].unshift(runs[i].pop()!);
    }
  }
  return runs.filter((run) => run.length > 0).map((run) => run.join(""));
}

const ACRONYMS = new Set(["API", "URL", "UID", "GUID"]);

/** kubectl's `smartLabelFor`: `providerID` is "Provider ID", `apiVersion` is "API Version". */
export function smartLabel(field: string): string {
  if (/[^A-Za-z-]/.test(field)) return field;
  const parts = camelSplit(field);
  const merged: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const next = parts[i + 1];
    if (next !== undefined && part.length >= 2 && part === part.toUpperCase() && /^[A-Z]/.test(next)) {
      merged.push(part + next);
      i++;
      continue;
    }
    merged.push(part);
  }
  return merged
    .filter((part) => part !== "_")
    .map((part) =>
      ACRONYMS.has(part.toUpperCase())
        ? part.toUpperCase()
        : part === part.toLowerCase()
          ? part.charAt(0).toUpperCase() + part.slice(1)
          : part,
    )
    .join(" ");
}

/**
 * Go's text/tabwriter with minwidth 0, padding 2 and no flags: a column block
 * is a run of consecutive lines that have a cell in that column, and each of
 * its cells is padded to the widest one plus two.
 */
export function tabwrite(text: string): string {
  const lines = text.split("\n").map((line) => line.split("\t"));
  const widths: number[][] = lines.map(() => []);
  const layout = (from: number, to: number, column: number) => {
    let line = from;
    while (line < to) {
      if (lines[line].length - 1 <= column) {
        line++;
        continue;
      }
      const start = line;
      let width = 0;
      while (line < to && lines[line].length - 1 > column) {
        width = Math.max(width, lines[line][column].length + 2);
        line++;
      }
      for (let i = start; i < line; i++) widths[i][column] = width;
      layout(start, line, column + 1);
    }
  };
  layout(0, lines.length, 0);
  return lines
    .map((cells, line) =>
      cells
        .map((cell, column) => (column < cells.length - 1 ? cell.padEnd(widths[line][column]) : cell))
        .join("")
        .trimEnd(),
    )
    .join("\n");
}

function scalar(value: UnstructuredValue): string {
  return value === null ? "<nil>" : String(value);
}

/** `printUnstructuredContent`: two spaces of indent per level, maps and lists as headings. */
function printContent(out: string[], level: number, content: Unstructured): void {
  const indent = "  ".repeat(level);
  for (const field of Object.keys(content).sort()) {
    const value = content[field];
    if (Array.isArray(value)) {
      out.push(`${indent}${smartLabel(field)}:`);
      for (const child of value) {
        if (child !== null && typeof child === "object" && !Array.isArray(child)) printContent(out, level + 1, child);
        else out.push(`${"  ".repeat(level + 1)}${scalar(child)}`);
      }
    } else if (value !== null && typeof value === "object") {
      out.push(`${indent}${smartLabel(field)}:`);
      printContent(out, level + 1, value);
    } else {
      out.push(`${indent}${smartLabel(field)}:\t${scalar(value)}`);
    }
  }
}

const LAST_APPLIED = "kubectl.kubernetes.io/last-applied-configuration";

/** `printLabelsMultiline` (`key=value`) and `printAnnotationsMultiline` (`key: value`, short values). */
function printMultiline(out: string[], title: string, entries: Record<string, string>, separator: "=" | ": "): void {
  const keys = Object.keys(entries)
    .filter((key) => key !== LAST_APPLIED)
    .sort();
  if (keys.length === 0) {
    out.push(`${title}:\t<none>`);
    return;
  }
  keys.forEach((key, i) => out.push(`${i === 0 ? `${title}:` : ""}\t${key}${separator}${entries[key]}`));
}

/**
 * `oc describe` of one custom resource. No events print `Events: <none>`;
 * null leaves the section out, as kubectl does when it does not show events.
 */
export function describeObject(object: Unstructured, events: readonly DescribedEvent[] | null): string {
  const metadata = (object.metadata ?? {}) as Unstructured;
  const { name, namespace, labels, annotations } = metadata;
  // Printed above, or (managedFields) never.
  const shown = new Set(["name", "namespace", "labels", "annotations", "managedFields"]);
  const restMetadata = Object.fromEntries(Object.entries(metadata).filter(([key]) => !shown.has(key)));
  const out: string[] = [
    `Name:\t${scalar(name ?? "")}`,
    `Namespace:\t${scalar(namespace ?? "")}`,
  ];
  printMultiline(out, "Labels", (labels ?? {}) as Record<string, string>, "=");
  printMultiline(out, "Annotations", (annotations ?? {}) as Record<string, string>, ": ");
  printContent(out, 0, { ...object, metadata: restMetadata });
  if (events === null) return tabwrite(out.join("\n"));
  if (events.length === 0) {
    out.push("Events:\t<none>");
    return tabwrite(out.join("\n"));
  }
  // DescribeEvents flushes the writer first: the event table aligns on its own.
  const table = [
    "  Type\tReason\tAge\tFrom\tMessage",
    "  ----\t------\t----\t----\t-------",
    ...events.map((event) => `  ${event.type}\t${event.reason}\t${event.age}\t${event.from}\t${event.message}`),
  ];
  return `${tabwrite(out.join("\n"))}\nEvents:\n${tabwrite(table.join("\n"))}`;
}
