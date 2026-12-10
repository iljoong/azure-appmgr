import { readFileSync, writeFileSync } from 'node:fs';

const name = '@iljoong/gateway-dev';
const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
const linkPath = `node_modules/${name}`;
const link = lock.packages[linkPath];

delete manifest.devDependencies?.[name];
delete lock.packages[''].devDependencies?.[name];
if (link?.link) delete lock.packages[link.resolved];
delete lock.packages[linkPath];

writeFileSync('package.json', `${JSON.stringify(manifest, null, 2)}\n`);
writeFileSync('package-lock.json', `${JSON.stringify(lock, null, 2)}\n`);
