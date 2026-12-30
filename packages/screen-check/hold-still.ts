// What `settlePage` needs from a Chrome page: the network gone quiet, the fonts in, the DOM still, a picture.
import { isRecord } from '../contract/contract.api.ts';
import type { CdpPage } from '../ui-verify/index.ts';
import { buildQuietFramesScript, type SettleDriver } from './settle.ts';

const IDLE_MS = 500;
/** A request still open after this is a feed or a long poll, not the page loading. */
const LONG_POLL_MS = 3000;
/** 30 seconds of looking, longer than the caller's own limit. */
const MOST_LOOKS = 600;

/**
 * What can still change a page, or load more of it, after its text is in: script, a frame, a plug-in, media, motion written in the page, a
 * move to another address, a file named in it. A page without any of these is finished once its frames are quiet. Read from the source,
 * because a script can take itself out of the DOM. A word that only looks like one of these costs the usual wait, never a missed change.
 */
const CAN_CHANGE = new RegExp([
  'script', String.raw`\bon[a-z]+\s*=`, 'frame', '<(?:object|embed|applet|portal|marquee|animate|set|link|video|audio)', 'http-equiv',
  String.raw`\bsrc(?:set)?\s*=`, String.raw`url\(`, '@import', '<!entity', String.raw`<\?xml`,
].join('|'), 'i');

const evaluate = async (page: CdpPage, expression: string): Promise<unknown> => {
  const { result } = await page.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  return isRecord(result) ? result['value'] : undefined;
};

/** The window as a PNG, or only its top part. */
export const shoot = async (page: CdpPage, top?: { readonly width: number; readonly height: number }): Promise<Buffer> => {
  const clip = top === undefined ? {} : { clip: { x: 0, y: 0, ...top, scale: 1 } };
  return Buffer.from(String((await page.send('Page.captureScreenshot', { format: 'png', ...clip }))['data']), 'base64');
};

/** Call before the page opens, so that no request goes unseen. */
export async function holdStillDriver(page: CdpPage): Promise<SettleDriver> {
  const open = new Map<string, number>();
  const asked: { readonly id: string; readonly url: string }[] = [];
  let changed = Date.now();
  const gone = (p: Readonly<Record<string, unknown>>): void => { if (open.delete(String(p['requestId']))) changed = Date.now(); };
  page.on('Network.requestWillBeSent', (p) => {
    if (p['type'] === 'EventSource' || p['type'] === 'WebSocket') return;
    changed = Date.now();
    open.set(String(p['requestId']), changed);
    asked.push({ id: String(p['requestId']), url: isRecord(p['request']) ? String(p['request']['url']) : '' });
  });
  page.on('Network.loadingFinished', gone);
  page.on('Network.loadingFailed', gone);
  /** A file on this machine that asked for nothing else and has nothing in it that could: there is no quiet to wait for. */
  const finished = async (): Promise<boolean> => {
    const [only, ...more] = asked;
    if (only === undefined || more.length > 0 || open.size > 0 || !only.url.startsWith('file:')) return false;
    const source = (await page.send('Network.getResponseBody', { requestId: only.id }).catch(() => ({ body: undefined })))['body'];
    return typeof source === 'string' && source !== '' && !CAN_CHANGE.test(source);
  };
  await page.send('Network.enable');
  // Motion that a reader can switch off is switched off: it is not what the page says.
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  return {
    async waitForNetworkIdle(signal) {
      for (let look = 0; look < MOST_LOOKS; look++) {
        signal.throwIfAborted();
        if (look === 0 && await finished()) return;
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
