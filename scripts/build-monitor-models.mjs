import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const models = fileURLToPath(new URL('../models/', import.meta.url));
const monitor = join(models, 'monitor');
const ratios = new Map([
  ['六轴机器人.glb', '0.55'],
  ['工作台.glb', '0.18'],
  ['胶筒.glb', '0.10'],
  ['龙门架.glb', '0.24'],
  ['龙门架_新2.glb', '0.24'],
]);
const originals = {};
mkdirSync(monitor, { recursive: true });
for (const name of readdirSync(models).filter(name => name.endsWith('.glb')).sort()) {
  const input = join(models, name);
  // Keep the driven belt's UVs in their original coordinates for texture scrolling.
  const textureCoordinates = name === '传送带.glb' ? ['-vtf'] : [];
  execFileSync(process.env.GLTFPACK || 'gltfpack', [
    '-i', input, '-o', join(monitor, name),
    '-kn', '-km', '-ke', '-vpf', ...textureCoordinates, '-cc',
    '-si', ratios.get(name) ?? '0.28', '-se', '0.015', '-sp',
    '-tw', '-tl', '1536', '-tq', '8',
  ], { stdio: 'inherit' });
  const bytes = readFileSync(input);
  originals[name] = { size: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') };
}
writeFileSync(new URL('../src/scene/preview-originals.json', import.meta.url), JSON.stringify(originals, null, 2) + '\n');
