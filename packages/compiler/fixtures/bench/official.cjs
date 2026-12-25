// Stands in for React's own compiler, and for its port to Rust: gives the source back as it is, unless a comment in it says what to do.
//   // babel: refuse              the compiler throws
//   // babel, oxc: one => two     both write `two` where the source says `one`
'use strict';

function compiled(name, source) {
  let code = source;
  for (const [, names, what] of source.matchAll(/^\/\/ ([a-z, ]+): (.+)$/gm)) {
    if (!names.split(', ').includes(name)) continue;
    if (what === 'refuse') throw new Error(`\n  ${name} would not take it\nsecond line`);
    const [from, to] = what.split(' => ');
    code = code.split('\n').map((line) => (line.startsWith('// ') ? line : line.replaceAll(from, to))).join('\n');
  }
  return code;
}
const plugin = () => ({});
/** Babel takes a little longer every time, so that the middle and the slowest are not the same number. */
let asked = 0;
module.exports = {
  plugin,
  babel: (source, { filename, babelrc, configFile, plugins, parserOpts }) => {
    if (plugins[0][0] !== plugin || babelrc || configFile || parserOpts.plugins.join() !== 'jsx,typescript') {
      throw new Error(`${filename}: babel was asked another way`);
    }
    asked += 1;
    globalThis.spend?.(20 + asked);
    return { code: compiled('babel', source) };
  },
  oxc: (file, source, { jsx, lang = 'by its name' }) => {
    if (jsx !== 'preserve' || (lang === 'jsx') !== file.endsWith('.js')) throw new Error(`${file}: oxc was asked another way`);
    globalThis.spend?.(2);
    if (source.includes('// oxc: half')) return { code: source, errors: [{ message: 'half of it' }] };
    return source.includes('// oxc: nothing') ? {} : { code: compiled('oxc', source), errors: [] };
  },
};
