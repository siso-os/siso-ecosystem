// What `settlePage` needs from a Chrome page: the network gone quiet, the fonts in, the DOM still, a picture.
import { isRecord } from '../contract/contract.api.ts';
import type { CdpPage } from '../ui-verify/index.ts';
import { buildQuietFramesScript, type SettleDriver } from './settle.ts';

const IDLE_MS = 500;
/** A request still open after this is a feed or a long poll, not the page loading. */
const LONG_POLL_MS = 3000;
/** 30 seconds of looking, longer than the caller's own limit. */
const MOST_LOOKS = 600;

const evaluate = async (page: CdpPage, expression: string): Promise<unknown> => {
  const { result } = await page.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  return isRecord(result) ? result['value'] : undefined;
};

export const shoot = async (page: CdpPage): Promise<Buffer> =>
  Buffer.from(String((await page.send('Page.captureScreenshot', { format: 'png' }))['data']), 'base64');

/** Call before the page opens, so that no request goes unseen. */
export async function holdStillDriver(page: CdpPage): Promise<SettleDriver> {
  const open = new Map<string, number>();
  let changed = Date.now();
  const gone = (p: Readonly<Record<string, unknown>>): void => { if (open.delete(String(p['requestId']))) changed = Date.now(); };
  page.on('Network.requestWillBeSent', (p) => {
    if (p['type'] === 'EventSource' || p['type'] === 'WebSocket') return;
    changed = Date.now();
    open.set(String(p['requestId']), changed);
  });
  page.on('Network.loadingFinished', gone);
  page.on('Network.loadingFailed', gone);
  await page.send('Network.enable');
  // Motion that a reader can switch off is switched off: it is not what the page says.
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  return {
    async waitForNetworkIdle(signal) {
      for (let look = 0; look < MOST_LOOKS; look++) {
        signal.throwIfAborted();
        const now = Date.now();
        if (now - changed >= IDLE_MS && [...open.values()].every((since) => now - since >= LONG_POLL_MS)) return;
        await page.wait(50);
      }
      throw new Error('the network never went quiet');
    },
    async waitForFontsReady() { await evaluate(page, 'document.fonts.ready.then(() => true)'); },
    async waitForQuietFrames({ quietFrames, maxFrames }) {
      const v = await evaluate(page, buildQuietFramesScript(quietFrames, maxFrames));
      const seen = isRecord(v) ? v : {};
      return { quiet: seen['quiet'] === true, framesObserved: Number(seen['framesObserved'] ?? 0), mutationsObserved: Number(seen['mutationsObserved'] ?? 0) };
    },
    capturePng: () => shoot(page),
  };
}
