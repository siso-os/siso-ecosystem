// The little of jsdom that the bench asks for: a window with a document, whose pages the React beside this file draws on.
'use strict';

class Node {}
class VirtualConsole {}
class JSDOM {
  constructor(_html, { virtualConsole }) {
    if (!(virtualConsole instanceof VirtualConsole)) throw new Error('jsdom would write to the console');
    const pages = new Set();
    const document = {
      pages,
      body: { append: (page) => { pages.add(page); } },
      createElement: () => {
        const page = { remove: () => { pages.delete(page); } };
        return page;
      },
    };
    this.window = { document, Node };
  }
}
module.exports = { JSDOM, VirtualConsole };
