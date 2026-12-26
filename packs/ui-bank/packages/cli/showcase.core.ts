// uihub: siso-ui-bank
import { escapeHtml, titleCase } from "../contract/index.ts";
import { emitCss, emitTokens, LOOK_IDS, look, PRESET_IDS, preset } from "../dna/index.ts";
import { compileExample } from "./export.core.ts";
import type { Example } from "./export.core.ts";

export function showcase(examples: readonly Example[]): string {
  // Each screen is identical across themes except for its DNA id, polarity and stylesheet.
  const base = preset("clinical-grid");
  const apps = examples.map(example => {
    const { screens } = compileExample(example, "clinical-grid");
    return { name: example.name, screens: screens.map(screen => ({
      ...screen, html: screen.html.replace(emitCss(base), "/* theme */"),
    })) };
  });
  const themes = [
    ...PRESET_IDS.map(id => ({ id, dna: preset(id) })),
    ...LOOK_IDS.map(id => ({ id, dna: look(id) })),
  ].map(({ id, dna }) => ({ id, name: dna.name, dna: dna.id, polarity: dna.polarity, css: emitCss(dna) }));
  const choices = themes.map(({ id, name }) => `<option value="${escapeHtml(id)}">${escapeHtml(name)}</option>`);
  const options = examples.map(e => `<option value="${escapeHtml(e.name)}">${escapeHtml(titleCase(e.name))}</option>`);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Design switcher · SISO UI Bank</title>
<style>
${emitTokens(preset("clinical-grid"))}
@media (prefers-color-scheme: dark) { ${emitTokens(preset("obsidian-studio"))} }
* { box-sizing: border-box }
body { margin:0; color:var(--ui-ink); background:var(--ui-canvas); font: 15px/1.4 var(--ui-font-body) }
main { max-width:1560px; margin:auto; padding:16px }
header, .row, button, label { display:flex; align-items:center; gap:8px }
header, .row { flex-wrap:wrap }
header { justify-content:space-between; margin-bottom:16px }
h1 { margin:0; font-size:22px; letter-spacing:-.03em }
small,label { color:var(--ui-muted); font-size:14px }
button, select, pre, iframe, .install { border:1px solid var(--ui-line-strong); border-radius:8px }
button, select { font:inherit; min-height:44px; background:var(--ui-canvas); color:var(--ui-ink); padding:6px 12px; cursor:pointer }
button { justify-content:center; font-weight:550 }
button:hover,select:hover { background:var(--ui-accent-soft) }
:focus-visible { outline:3px solid var(--ui-focus); outline-offset:2px }
.install { display:flex; align-items:center; gap:8px; margin:12px 0; padding:4px 4px 4px 14px; background:var(--ui-surface); font-size:14px }
code { flex:1; min-width:0; overflow-wrap:anywhere; font-family:var(--ui-font-mono) }
#copy { background:var(--ui-accent); color:var(--ui-on-accent); border-color:var(--ui-accent) }
iframe, pre { display:block; margin:0; width:100%; height:max(540px,calc(100dvh - 218px)); background:var(--ui-surface) }
pre { overflow:auto; padding:16px; font:14px/1.6 var(--ui-font-mono); tab-size:2 }
[hidden] { display:none }
@media (max-width:900px) {
  header { gap:12px }
  .row { width:100% }
  label { flex:1; flex-direction:column; align-items:start; min-width:0; gap:4px }
  select { font-size:16px; width:100% }
  #toggle { align-self:end }
}
@media (max-width:540px) {
  label:first-child { flex-basis:100% }
  .install { font-size:13px }
  #toggle { width:100% }
}
</style>
</head>
<body>
<main>
<header>
<div><small>SISO UI Bank</small><h1>Design switcher</h1></div>
<div class="row">
<label>Look<select id="look">${choices.join("")}</select></label>
<label>Example<select id="example">${options.join("")}</select></label>
<label>Screen<select id="screen"></select></label>
<button id="toggle" aria-controls="preview code">View React</button>
</div>
</header>
<div class="install"><code id="command"></code><button id="copy" aria-live="polite">Copy command</button></div>
<iframe id="preview" sandbox="allow-same-origin" title="Screen preview"></iframe>
<pre id="code" tabindex="0" aria-label="React source" hidden></pre>
</main>
<script type="application/json" id="variants">${JSON.stringify({ apps, themes }).replaceAll("<", "\\u003c")}</script>
<script>
const byId = id => document.getElementById(id);
const { apps, themes } = JSON.parse(byId("variants").textContent);
const example = byId("example"), screenSelect = byId("screen"), preview = byId("preview");
const code = byId("code"), command = byId("command"), toggle = byId("toggle"), copy = byId("copy");
const lookSelect = byId("look");
function render(reset) {
  const theme = themes.find(t => t.id === lookSelect.value);
  const app = apps.find(a => a.name === example.value);
  if (reset) screenSelect.replaceChildren(...app.screens.map(s => new Option(s.title, s.id)));
  const screen = app.screens.find(s => s.id === screenSelect.value);
  command.textContent = "npx siso-ui add " + app.name + " --look " + theme.id;
  copy.textContent = "Copy command";
  code.textContent = screen.react.replaceAll("clinical-grid", theme.dna);
  code.scrollTop = 0;
  preview.srcdoc = screen.html.replace('data-dna="clinical-grid"', 'data-dna="' + theme.dna + '"')
    .replace('data-polarity="light"', 'data-polarity="' + theme.polarity + '"')
    .replace('name="color-scheme" content="light"', 'name="color-scheme" content="' + theme.polarity + '"')
    .replace("/* theme */", () => theme.css);
}
preview.onload = () => {
  for (const link of preview.contentDocument.querySelectorAll("nav a")) {
    link.onclick = event => {
      event.preventDefault();
      screenSelect.value = link.getAttribute("href").replace(/\\.html$/, "");
      render(false);
    };
  }
};
example.onchange = () => render(true);
screenSelect.onchange = () => render(false);
lookSelect.onchange = () => render(false);
toggle.onclick = () => {
  preview.hidden = !preview.hidden;
  code.hidden = !preview.hidden;
  toggle.textContent = code.hidden ? "View React" : "Show preview";
};
copy.onclick = async () => {
  try {
    await navigator.clipboard.writeText(command.textContent);
    copy.textContent = "Copied";
  } catch {
    const range = document.createRange();
    range.selectNodeContents(command);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    copy.textContent = "Text selected";
  }
};
render(true);
</script>
</body>
</html>
`;
}
