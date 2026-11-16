import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import jwt from 'jsonwebtoken';

// Standalone development only. The private key exists in memory for this invocation.
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const directory = new URL('../keys/', import.meta.url);
await mkdir(directory, { recursive: true });
const keyPath = new URL('dev-public.pem', directory);
await writeFile(keyPath, publicKey.export({ type: 'spki', format: 'pem' }));
const customerId = randomUUID();
const token = jwt.sign({ role: 'CUSTOMER', email: 'guest@example.test' }, privateKey, {
  algorithm: 'RS256', subject: customerId, issuer: 'restaurant-auth', audience: 'restaurant-api', expiresIn: '2h',
});
console.log(`Development public key: ${fileURLToPath(keyPath)}`);
console.log('Set JWT_PUBLIC_KEY_PATH=./keys/dev-public.pem and start/restart the service.');
console.log(`Customer ID: ${customerId}`);
console.log(`Development Bearer token (valid for 2 hours):\n${token}`);
