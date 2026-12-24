import { config } from './config.js';
import { RELEASE_ASSETS } from './services/index-downloader.js';
import { encryptFile } from './utils/fileCrypto.js';
import path from 'node:path';

/** `npm run index:encrypt`: writes the encrypted release files next to the index. CI uploads only these. */
const files: Array<[string, string]> = [
  [config.app.indexPath, RELEASE_ASSETS.index],
  [config.app.embeddingsPath, RELEASE_ASSETS.embeddings],
  [config.app.buildCachePath, RELEASE_ASSETS.buildCache],
];
for (const [src, name] of files) {
  await encryptFile(src, path.join(path.dirname(src), name), config.github.indexEncryptionKey);
  console.log(`Encrypted ${name}`);
}
