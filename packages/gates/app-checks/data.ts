// What leaves the app or is relied on later: a backup that says it is good, and a photo anybody may look at.
import { broken, cannotJudge, held, judged, type Verdict } from './verdict.ts';

export interface BackupApp {
  /** A backup, made the app's way, of a business that has records in it. */
  real(): Promise<Uint8Array>;
  /** A backup made the same way of a new install: tables and the app's own bookkeeping, not one record of the business. */
  fresh(): Promise<Uint8Array>;
  /** Would the app's own check call this a good backup of the business `real` came from? A throw is a no. */
  passes(copy: Uint8Array): Promise<boolean>;
}

export function emptyBackupIsRefused(app: BackupApp): Promise<Verdict> {
  return judged('empty-backup-is-refused', async () => {
    const real = await app.real(), passes = async (copy: Uint8Array): Promise<boolean> => app.passes(copy).catch(() => false);
    if (!await passes(real)) return cannotJudge('a real backup did not pass');
    const bad = [
      ['one of a new install, with none of the records', await app.fresh()],
      ['an empty file', new Uint8Array()],
      ['half of a file', real.slice(0, real.length >> 1)],
    ] as const;
    const took: string[] = [];
    for (const [name, copy] of bad) if (await passes(copy)) took.push(name);
    return took.length > 0 ? broken(`passed as a good backup: ${took.join('; ')}`) : held('only the whole copy with its records passes');
  });
}

export interface PhotoApp {
  /** Takes an uploaded photo in and gives the bytes a stranger is later served. */
  publish(photo: Uint8Array<ArrayBuffer>): Promise<Uint8Array>;
}

/** A 1 x 1 grey JPEG. */
const PIXEL = [
  '/9j/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAAL',
  'CAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAA//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AN//Z',
].join('');
export const PLACE_MARKS = { exif: 'PLACE-IN-EXIF-51.5007N', xmp: 'PLACE-IN-XMP-51.5007N', trailer: 'PLACE-IN-SECOND-PICTURE-51.5007N' } as const;

const app1 = (body: Buffer): Buffer => Buffer.concat([Buffer.from([0xff, 0xe1, (body.length + 2) >> 8, (body.length + 2) & 0xff]), body]);
/** EXIF as a telephone writes it: a pointer to a GPS block, here holding the mark as the area's name. */
function exif(mark: string): Buffer {
  const tiff = Buffer.alloc(44);
  tiff.write('MM\0*', 0, 'latin1');
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(1, 8);
  for (const [at, tag, type, count, value] of [[10, 0x8825, 4, 1, 26], [28, 0x001c, 7, mark.length, 44]] as const) {
    tiff.writeUInt16BE(tag, at);
    tiff.writeUInt16BE(type, at + 2);
    tiff.writeUInt32BE(count, at + 4);
    tiff.writeUInt32BE(value, at + 8);
  }
  tiff.writeUInt16BE(1, 26);
  return app1(Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff, Buffer.from(mark, 'latin1')]));
}

/** A photo with its place written three ways a telephone does: EXIF, XMP, and a second picture hung on behind the first. */
export function photoWithItsPlace(): Uint8Array<ArrayBuffer> {
  const plain = Buffer.from(PIXEL, 'base64'), start = plain.subarray(0, 2), rest = plain.subarray(2);
  const xmp = app1(Buffer.from(`http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>${PLACE_MARKS.xmp}</x:xmpmeta>`, 'latin1'));
  return new Uint8Array(Buffer.concat([start, exif(PLACE_MARKS.exif), xmp, rest, start, exif(PLACE_MARKS.trailer), rest]));
}

export function publishedPhotoHasNoPlace(app: PhotoApp): Promise<Verdict> {
  return judged('published-photo-has-no-place', async () => {
    const out = Buffer.from(await app.publish(photoWithItsPlace()));
    if (out.length < 20 || out[0] !== 0xff || out[1] !== 0xd8) return cannotJudge('what is served is not a JPEG');
    const left = Object.entries(PLACE_MARKS).filter(([, mark]) => out.includes(mark)).map(([name]) => name);
    return left.length > 0 ? broken(`where the photo was taken is still served: ${left.join(', ')}`) : held('nothing of where it was taken is served');
  });
}
