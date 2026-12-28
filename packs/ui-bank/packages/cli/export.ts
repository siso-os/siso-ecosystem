// Editable exports use the same validated screens and React state machines as the bank.
import { compileApp, parseDataset, parseEdg, parseScreenSpec, pascal } from "../compiler/index.ts";
import type { AppSource, Dataset, ScreenSpec } from "../compiler/index.ts";
import { titleCase } from "../contract/index.ts";
import type { Row } from "../contract/index.ts";
import { emitCss, isLookId } from "../dna/index.ts";
import { ORGANS, isOrganId } from "../organs/index.ts";
import { readModuleSeal } from "../shared/index.ts";

export type Files = Record<string, string>;
export interface Example extends AppSource { readonly name: string }
export interface Screen {
  readonly id: string;
  readonly title: string;
  readonly component: string;
  readonly html: string;
  readonly react: string;
}

// Keep integer money literal in the editable sample. JSON.stringify alone cannot encode bigint.
function sampleRows(rows: readonly Row[] = []): string {
  const entries = rows.map(({ id, values }) => {
    const fields = Object.entries(values).map(([key, value]) =>
      `${JSON.stringify(key)}: ${typeof value === "bigint" ? `${value}n` : JSON.stringify(value)}`);
    return `  { id: ${JSON.stringify(id)}, values: { ${fields.join(", ")} } }`;
  });
  return `Promise.resolve<readonly Row[]>([\n${entries.join(",\n")}\n])`;
}

function editableReact(source: string, spec: ScreenSpec, data: Dataset): string {
  if (readModuleSeal(source).state !== "valid") throw new Error(`Invalid compiler output for ${spec.id}`);
  const name = pascal(spec.id);
  const fields = spec.relations.map((rel) => {
    const key = pascal(rel.id);
    return `  ${key.charAt(0).toLowerCase()}${key.slice(1)}Rows: ${sampleRows(data[rel.entity])}`;
  });
  const wizard = spec.organ === "form-wizard";
  const body = source.slice(source.indexOf("\n") + 1)
    .replace(/^\/\/ Do not edit by hand:.*\n/m, "")
    .replaceAll('from "@siso/ui-bank/', 'from "./runtime/');
  const rowsProp = wizard ? "" : "\n      rows={previewRows}";
  const relProp = fields.length === 0 ? "" : "\n      relations={relations}";
  return `"use client";
import "./tokens.css";
${body}
// Import the named component for your own data, grants and write handler.
// This default example is read-only and makes no network requests.
const previewGrants = new Set<Capability>(${wizard ? "[]" : `[${name.toUpperCase()}_CAPABILITY]`});
${wizard ? "" : `const previewRows = ${sampleRows(data[spec.entity])};\n`}${fields.length === 0 ? "" : `const relations = {\n${fields.join(",\n")}\n};\n`}
export default function ${name}Preview(): ReactElement {
  return (
    <${name}
      grants={previewGrants}
      send={async () => { throw new Error("Connect a write handler first"); }}${rowsProp}${relProp}
    />
  );
}
`;
}

export function compileExample(example: Example, look?: string) {
  const edg = parseEdg(example.edg);
  const data = parseDataset(example.data ?? {}, edg);
  const { dna, files } = compileApp({ ...example, title: titleCase(example.name), brand: isLookId(look) ? { look } : look ? { preset: look } : example.brand });
  const styles = new Set<string>();
  const screens = example.screens.map((raw): Screen => {
    const spec = parseScreenSpec(raw);
    const component = pascal(spec.id);
    const html = files[`${spec.id}.html`], react = files[`${component}.tsx`];
    if (!html || !react || !isOrganId(spec.organ)) throw new Error(`Missing screen ${spec.id}`);
    styles.add(ORGANS[spec.organ].css);
    return { id: spec.id, title: spec.title, component, html, react: editableReact(react, spec, data) };
  });
  // Avoid resetting the host app's body, typography or unrelated controls.
  const css = emitCss(dna).replaceAll(":root", ":scope").replace(/^body \{ margin: 0; min-height: 100vh;/m, ":scope {");
  const tokens = `@scope ([data-dna="${dna.id}"]) {\n${css}${[...styles].join("\n")}\n}\n`;
  return { name: example.name, look: dna.id, screens, tokens, index: files["index.html"] ?? "" };
}

export function exportFiles(example: Example, runtime: Files, format: string, look?: string): Files {
  const app = compileExample(example, look);
  const files: Files = { "tokens.css": app.tokens };
  if (format !== "react") files["index.html"] = app.index;
  if (format !== "html") Object.assign(files, runtime);
  for (const screen of app.screens) {
    if (format !== "react") files[`${screen.id}.html`] = screen.html;
    if (format !== "html") files[`${screen.component}.tsx`] = screen.react;
  }
  return files;
}

export function registry(examples: Example[], runtime: Files): Files {
  const schema = "https://ui.shadcn.com/schema";
  const output: Files = {};
  const items = examples.map((example) => {
    const name = example.name;
    const files = Object.entries(exportFiles(example, runtime, "react")).map(([file, content]) => ({
      path: `${name}/${file}`, type: file.endsWith(".tsx") ? "registry:component" : "registry:file",
      target: `@components/siso-ui/${name}/${file}`, content,
    }));
    const item = { $schema: `${schema}/registry-item.json`, name, title: titleCase(name), type: "registry:block", files };
    output[`${name}.json`] = JSON.stringify(item, null, 2) + "\n";
    return item;
  });
  output["registry.json"] = JSON.stringify({
    $schema: `${schema}/registry.json`, name: "siso-ui", homepage: "https://ui.sisolabs.space", items,
  }, null, 2) + "\n";
  return output;
}
