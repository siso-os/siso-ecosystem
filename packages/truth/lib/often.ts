/** Forty of the passwords that people use most, of 8 characters or more: each stands among the first 230 of the list in zxcvbn. Nobody types forty by
 * heart, so a site that refuses them all has a real list (ASVS 5.0, 6.2.4: the first 3000). */
export const OFTEN: readonly string[] = [
  'password 12345678 123456789 baseball football qwertyuiop 1234567890 superman 1qaz2wsx trustno1 sunshine iloveyou computer starwars princess',
  '11111111 1234qwer internet samantha whatever mercedes midnight password1 1q2w3e4r cocacola 12344321 qwerty123 passw0rd abcd1234 asdfghjkl',
  'qazwsxedc liverpool elephant nintendo babygirl minecraft password123 hello123 changeme welcome1',
].flatMap((line) => line.split(' '));
