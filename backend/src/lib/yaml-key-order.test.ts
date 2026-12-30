import { describe, expect, it } from "vitest";
import { orderYamlFields } from "./yaml-key-order";

const GET = "oc get route shop -n web -o yaml";

describe("orderYamlFields", () => {
  it("puts the fields in the order the real tool prints, nested lines included", () => {
    const output = [
      "status:",
      "  ingress:",
      "  - host: shop.example.com",
      "kind: Route",
      "metadata:",
      "  name: shop",
      "spec:",
      "  host: shop.example.com",
      "apiVersion: route.openshift.io/v1",
    ].join("\n");

    expect(orderYamlFields(output, GET)).toBe(
      [
        "apiVersion: route.openshift.io/v1",
        "kind: Route",
        "metadata:",
        "  name: shop",
        "spec:",
        "  host: shop.example.com",
        "status:",
        "  ingress:",
        "  - host: shop.example.com",
      ].join("\n"),
    );
  });

  it("keeps unindented list items under their field", () => {
    const output = "kind: List\nitems:\n- kind: Pod\n  status: {}\napiVersion: v1";
    expect(orderYamlFields(output, "oc get pods -oyaml")).toBe(
      "apiVersion: v1\nitems:\n- kind: Pod\n  status: {}\nkind: List",
    );
  });

  it("prints a repeated field once, with the later value of what both copies have", () => {
    const output = [
      "status:",
      "  ingress:",
      "  - host: old.example.com",
      "kind: Route",
      "spec:",
      "  host: shop.example.com",
      "  to:",
      "    kind: Service",
      "spec:",
      "  tls:",
      "    termination: edge",
      "status:",
      "  ingress:",
      "  - host: shop.example.com",
    ].join("\n");

    expect(orderYamlFields(output, GET)).toBe(
      [
        "kind: Route",
        "spec:",
        "  host: shop.example.com",
        "  to:",
        "    kind: Service",
        "  tls:",
        "    termination: edge",
        "status:",
        "  ingress:",
        "  - host: shop.example.com",
      ].join("\n"),
    );
  });

  it.each([
    ["another output format", "status: x\nkind: Pod", "oc get pod a -o json"],
    ["a pipeline", "status: x\nkind: Pod", `${GET} | grep -v name`],
    ["two objects in a row", "status: x\nkind: Pod\nmetadata:\n  name: a\nkind: Pod\nmetadata:\n  name: b", GET],
    ["two commands", "status: x\nkind: Pod", `${GET}; ${GET}`],
    ["a redirect", "status: x\nkind: Pod", `${GET} > route.yaml`],
    ["copies it cannot merge", "status: x\nkind: Pod\nspec:\n  a: 1\nspec: {}", GET],
    ["an error", 'Error from server (NotFound): routes "shop" not found', GET],
    ["several documents", "status: x\nkind: Pod\n---\napiVersion: v1", GET],
    ["no object", "status: x\nmetadata: y", GET],
  ])("leaves %s unchanged", (_what, output, command) => {
    expect(orderYamlFields(output, command)).toBe(output);
  });
});
