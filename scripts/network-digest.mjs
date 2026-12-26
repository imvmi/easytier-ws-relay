// Prints a NETWORK_SECRETS entry without the network secret itself.
// The secret is read from a prompt so that it does not end up in shell history.
import readline from 'node:readline/promises';
import { generateDigestFromStr } from '../src/worker/core/crypto.js';

const name = process.argv[2];
if (!name) {
  console.error('用法: npm run network-digest -- <network-name>');
  process.exit(1);
}
const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
const secret = await rl.question('network-secret: ');
rl.close();
if (!secret) {
  console.error('network-secret 不能为空');
  process.exit(1);
}
console.log(JSON.stringify({ [name]: `digest:${generateDigestFromStr(name, secret).toString('hex')}` }));
