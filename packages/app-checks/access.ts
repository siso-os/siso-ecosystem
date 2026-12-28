// Who gets in: a stranger must not lock a person out, a sign-out must hold, and nobody reads another account's records.
import { broken, cannotJudge, held, judged, type Verdict } from './verdict.ts';

export interface Device { readonly from: string; /** What the app left on this device at its last sign-in. */ readonly kept?: string }
export interface SignInApp {
  readonly account: { readonly name: string; readonly password: string };
  signIn(name: string, password: string, device: Device): Promise<{ readonly ok: boolean; readonly kept?: string }>;
}

/** Wrong passwords, first from one address and then from many, and then the owner on their usual device. */
export function strangersCannotLockTheOwnerOut(app: SignInApp, tries = 100): Promise<Verdict> {
  return judged('strangers-cannot-lock-the-owner-out', async () => {
    const { name, password } = app.account, usual = '192.0.2.10', stranger = '198.51.100.7';
    const first = await app.signIn(name, password, { from: usual });
    if (!first.ok) return cannotJudge('the right password did not sign in before anything was tried');
    for (let n = 0; n < tries; n += 1) await app.signIn(name, `wrong-${n}`, { from: stranger });
    if ((await app.signIn(name, password, { from: stranger })).ok) {
      return broken(`an address that just sent ${tries} wrong passwords is still let try: nothing slows guessing`);
    }
    for (let n = 0; n < tries; n += 1) await app.signIn(name, `other-${n}`, { from: `203.0.113.${(n % 250) + 1}` });
    const owner = await app.signIn(name, password, { from: usual, ...(first.kept === undefined ? {} : { kept: first.kept }) });
    return owner.ok ? held('the guessing is stopped and the owner still gets in')
      : broken('wrong passwords from strangers keep the owner out on their own device');
  });
}

export interface SessionApp {
  /** Signs the same person in and gives what their browser would hold, such as the cookie. */
  signIn(): Promise<string>;
  opens(credential: string): Promise<boolean>;
  signOut(credential: string): Promise<void>;
  /** Stops the app and starts it again on the same store. */
  restart(): Promise<void>;
}

export function signedOutStaysOut(app: SessionApp): Promise<Verdict> {
  return judged('signed-out-stays-out', async () => {
    const copy = await app.signIn();
    if (!await app.opens(copy)) return cannotJudge('a fresh sign-in did not open the app');
    await app.signOut(copy);
    if (await app.opens(copy)) return broken('a copy of the credential still opens the app after its person signed out');
    await app.restart();
    return await app.opens(copy) ? broken('the sign-out was forgotten by the restart: the old credential opens the app again')
      : held('a signed-out credential stays out, across a restart too');
  });
}

export type Account = 'owner' | 'other';
export interface AccountApp {
  /** Makes a private record for this account and gives its id. */
  make(account: Account): Promise<string>;
  /** Did the record's content come back? `other` has the same rights as `owner`, in another account. */
  read(as: Account | 'nobody', id: string): Promise<boolean>;
}

export function anotherAccountIsRefused(app: AccountApp): Promise<Verdict> {
  return judged('another-account-is-refused', async () => {
    const mine = await app.make('owner'), theirs = await app.make('other');
    if (!await app.read('owner', mine) || !await app.read('other', theirs)) return cannotJudge('an account could not read its own record');
    if (await app.read('other', mine)) return broken('another account with the same rights reads the record by its id');
    return await app.read('nobody', mine) ? broken('the record is read with no sign-in at all') : held('only its own account reads it');
  });
}
