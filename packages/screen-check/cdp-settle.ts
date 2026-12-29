// Ready to photograph, without a sleep. In the page: motion jumps to its last frame, the fonts are in, and the DOM has been still for some
// frames. `settlePage` then wants two pictures in a row that are the same. Works on any page that takes `Runtime.evaluate`.
import { isRecord } from '../contract/contract.api.ts';
import type { CdpPage } from '../ui-verify/index.ts';
import { holdStillDriver } from './hold-still.ts';
import { buildQuietFramesScript, type SettleDriver } from './settle.ts';

/** Ends motion rather than stopping it: a card that fades in must be seen, not caught at opacity 0. */
export const FREEZE_CSS = `*, *::before, *::after {
  animation-delay: 0s !important; animation-duration: 0s !important; animation-iteration-count: 1 !important;
  animation-fill-mode: both !important; transition: none !important; caret-color: transparent !important; scroll-behavior: auto !important;
}`;

/** An expression for the page; its promise gives `{ quiet, framesObserved, mutationsObserved }`. Safe to run again. */
export function buildSettleScript(quietFrames = 2, maxFrames = 60): string {
  // An adopted sheet, not a <style>: a strict content policy refuses the second, and it would count as a mutation.
  return `(async () => {
  if (!globalThis.__settleSheet) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(${JSON.stringify(FREEZE_CSS)});
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    globalThis.__settleSheet = sheet;
  }
  await document.fonts.ready;
  return await ${buildQuietFramesScript(quietFrames, maxFrames)};
})()`;
}

/** The settle script at its defaults, to paste into any browser tool. */
export const BUILD_SETTLE_SCRIPT = buildSettleScript();

/** Call before the page opens, so that no request goes unseen; then `settlePage(driver)` once it has. */
export async function cdpSettleDriver(page: CdpPage): Promise<SettleDriver> {
  return {
    ...await holdStillDriver(page),
    // The settle script waits for them.
    waitForFontsReady: () => Promise.resolve(),
    async waitForQuietFrames({ quietFrames, maxFrames, signal }) {
      signal.throwIfAborted();
      const expression = buildSettleScript(quietFrames, maxFrames);
      const { result, exceptionDetails } = await page.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      const seen = isRecord(result) ? result['value'] : undefined;
      if (exceptionDetails !== undefined || !isRecord(seen)) throw new Error('the settle script failed in the page');
      return {
        quiet: seen['quiet'] === true,
        framesObserved: Number(seen['framesObserved'] ?? 0),
        mutationsObserved: Number(seen['mutationsObserved'] ?? 0),
      };
    },
  };
}
