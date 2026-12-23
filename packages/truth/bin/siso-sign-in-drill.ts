#!/usr/bin/env node
// siso-sign-in-drill: sign up, forget the password, steal a cookie and guess on your own site, on this computer, and see who gets in.
//   node bin/siso.ts sign-in-drill <site file>     (in Bedrock; the site file may lie in any repo)
// The site file starts your program and says how a visitor signs in; packages/truth/fixtures/sign-in-site/drill.mjs is a whole one to copy.
// Never point it at a site that people use: it makes accounts and guesses passwords. Exit 0 = every case right; 1 = something is wrong; 2 = usage.
import { DRILLS } from '../drills.ts';

process.exit(await DRILLS['sign-in'].run(process.argv.slice(2)));
