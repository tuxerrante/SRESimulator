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

const ACRONYMS = new Set(["API", "URL", "UID", "GUID"]);

/** kubectl's `smartLabelFor`: `providerID` is "Provider ID", `apiVersion` is "API Version". */
export function smartLabel(field: string): string {
  if (/[^A-Za-z]/.test(field)) return field;
  return (field.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+/g) ?? [])
    .map((word) => (ACRONYMS.has(word.toUpperCase()) ? word.toUpperCase() : word[0].toUpperCase() + word.slice(1)))
    .join(" ");
}

/** kubectl's tabwriter: each run of lines with the same cells is padded to its widest ones. */
export function tabwrite(text: string, padding = 2): string {
  const lines = text.split("\n").map((line) => line.split("\t"));
  for (let start = 0, end = 0; start < lines.length; start = end) {
    while (end < lines.length && lines[end].length === lines[start].length) end++;
    const run = lines.slice(start, end);
    for (let column = 0; column < run[0].length - 1; column++) {
      const width = Math.max(...run.map((cells) => cells[column].length)) + padding;
      for (const cells of run) cells[column] = cells[column].padEnd(width);
    }
  }
  return lines.map((cells) => cells.join("").trimEnd()).join("\n");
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

/** `printLabelsMultiline` (`key=value`) and `printAnnotationsMultiline` (`key: value`, short values). */
function printMultiline(out: string[], title: string, entries: Record<string, string>, separator: "=" | ": "): void {
  const keys = Object.keys(entries).sort();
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
  // Printed above.
  const shown = new Set(["name", "namespace", "labels", "annotations"]);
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
