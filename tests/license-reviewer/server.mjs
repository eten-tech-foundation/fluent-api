import { copyFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { parseLicenseCommandOptions } from '../../src/domains/bible-provider-resources/classification/license-command-options.ts';
import { startLicenseWorkbenchServer } from '../../src/domains/bible-provider-resources/classification/license-workbench-server.ts';
import { licenseFileIo } from '../../src/domains/bible-provider-resources/classification/license-write.ts';

const [directory, ...profiles] = process.argv.slice(2);
if (!process.send || !directory) throw new Error('Start the fixture through the reviewer suite');
const { options } = parseLicenseCommandOptions(
  [
    '--source=database',
    '--destination=json',
    `--input=${join(directory, 'input.json')}`,
    `--output=${join(directory, 'output.json')}`,
    `--cache-dir=${join(directory, 'cache')}`,
    `--report-dir=${join(directory, 'reports')}`,
    '--report-formats=none',
  ],
  false,
  {}
);
const snapshot = {
  tableExists: true,
  classifications: [],
  context: {
    label: 'Synthetic reviewer source',
    projection: 'classification-only',
    resources: [
      {
        provider: 'dbl',
        externalId: '1',
        bibleId: 1,
        name: 'Test Bible',
        abbreviation: 'TB',
        rawNotice: 'Copyright Example Press. All rights reserved.',
        ttsLicenseStatus: 'unknown',
      },
    ],
  },
};

if (profiles.includes('navigation')) {
  for (let index = 2; index <= 24; index++) {
    snapshot.context.resources.push({
      ...snapshot.context.resources[0],
      bibleId: index,
      externalId: String(index),
      name: `Test Bible ${index}`,
      rawNotice: `Copyright Example Press. Licence terms ${index}.`,
    });
  }
}

if (profiles.includes('settings')) {
  snapshot.context.resources.push({
    ...snapshot.context.resources[0],
    bibleId: 2,
    externalId: '2',
    name: 'Second Test Bible',
    rawNotice: 'Terms available on request.',
  });
  const example = new URL(
    '../../src/domains/bible-provider-resources/classification/assets/practice-example.json',
    import.meta.url
  );
  await Promise.all(
    ['input.json', 'alternate.json'].map((file) => copyFile(example, join(directory, file)))
  );
}

function refuse(effect) {
  process.send?.({ effect });
  throw new Error(`Unexpected fixture effect: ${effect}`);
}

const database = async () => ({
  load: async () => structuredClone(snapshot),
  apply: async () => refuse('database write'),
});
const heldPreview = Promise.withResolvers();
process.on('message', (message) => {
  if (message === 'release preview read') heldPreview.resolve();
});
process.once('disconnect', () => heldPreview.resolve());
let previewReadHeld = false;
const readOnlyFiles = {
  ...licenseFileIo,
  async read(path) {
    if (!previewReadHeld && path === join(directory, 'output.json-held-preview')) {
      previewReadHeld = true;
      process.send?.({ previewReadHeld });
      await heldPreview.promise;
    }
    return licenseFileIo.read(path);
  },
  write: async () => refuse('file write'),
  link: async () => refuse('file link'),
  mkdir: async () => refuse('directory creation'),
  rename: async () => refuse('file rename'),
  remove: async () => refuse('file removal'),
};
const app = await startLicenseWorkbenchServer(options, 0, false, undefined, {
  apiKey: 'fixture-only',
  database,
  destinationDatabase: database,
  fs: readOnlyFiles,
  transport: async () => refuse('model request'),
});

async function close() {
  try {
    await app.close();
  } catch {
    process.exitCode = 1;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

process.once('disconnect', () => void close());
if (process.connected) process.send({ url: app.url });
else await close();
