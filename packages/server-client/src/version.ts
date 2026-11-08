import { readFileSync } from 'node:fs';

// The same package manifest ships in the Node distribution and the ELF payload.
export const CLIENT_VERSION: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
