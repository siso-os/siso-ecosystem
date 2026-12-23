// How the sign-in drill uses this site. In your own repo this is drills/sign-in.mjs, and `siso drills` writes the first one from your code.
export default {
  // What you type to start it, and its settings by the names they have there. Nothing else from outside reaches it.
  start: 'node packages/truth/fixtures/sign-in-site/server.mjs',
  settings: ({ port, home, mail, folder }) => ({ PORT: port, SITE_URL: home, MAIL_URL: mail, FILE: `${folder}/users.json`, FAULT: process.env.FAULT ?? '' }),

  // How a visitor does it. `ask` keeps their cookies.
  signUp: (ask, who) => ask('POST', '/signup', who),
  signIn: (ask, who) => ask('POST', '/login', who),
  signOut: (ask) => ask('POST', '/logout'),
  whoAmI: (ask) => ask('GET', '/me'),
  change: (ask, old, password) => ask('POST', '/password', { old, password }),
  forgot: {
    ask: (ask, email) => ask('POST', '/forgot', { email }),
    use: (ask, token, password) => ask('POST', '/reset', { token, password }),
  },
  // Something a visitor without an account leaves under an address, and the page that lists them for somebody signed in.
  kept: {
    make: (ask, email) => ask('POST', '/orders', { email }),
    list: (ask) => ask('GET', '/orders'),
  },
};
