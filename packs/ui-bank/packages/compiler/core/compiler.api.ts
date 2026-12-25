// Door: EDG + ScreenSpec compiler (parse, validate fail-closed, emit HTML and React).
export { ScreenSpecError, Issues, parseEdg, parseScreenSpec } from "../schema.core.ts";
export type { Issue, IssueCode, Edg, EdgEntity, ScreenSpec, ActionSpec, MetricSpec } from "../schema.core.ts";
export { validateScreen, parseDataset, organInput } from "../validate.core.ts";
export type { ResolvedScreen, ResolvedRelation, Dataset } from "../validate.core.ts";
export { compileScreenToHtml } from "../emit-html.core.ts";
export type { HtmlOptions, NavLink } from "../emit-html.core.ts";
export { compileScreenToReact, pascal } from "../emit-react.core.ts";
export { SHELL_IDS } from "../shell.core.ts";
export type { ShellId } from "../shell.core.ts";
export { compileApp, resolveBrand } from "../app.core.ts";
export type { AppSource, CompiledApp } from "../app.core.ts";
