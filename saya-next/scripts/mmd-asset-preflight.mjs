import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, relative, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

const [directory, appScript] = process.argv.slice(2);
if (!directory) throw new Error('Usage: mmd-asset-preflight.mjs MMD_DIRECTORY [APP_JS]');
const root = realpathSync(directory);
const app = readFileSync(appScript ?? new URL('../../Code/static/js/app.js', import.meta.url), 'utf8');
const modelPaths = Array.from(app.matchAll(/url:\s*'\/MMD\/([^']+\.pmx)'/giu), match => match[1]);
if (!modelPaths.length) throw new Error('No PMX routes configured in app.js');
const require = createRequire(import.meta.url);
const { Parser } = require(fileURLToPath(new URL('../../Code/static/libs/three-r106/mmdparser.min.js', import.meta.url)));

function withinRoot(path) {
  const position = relative(root, path);
  return position !== '..' && !position.startsWith('../') && !isAbsolute(position);
}

function locate(parent, requested) {
  const normalized = requested.replaceAll('\\', '/');
  if (!normalized || win32.isAbsolute(requested) || isAbsolute(normalized)) return null;
  const path = resolve(parent, normalized);
  if (!withinRoot(path)) return null;
  try {
    const actual = realpathSync(path);
    return withinRoot(actual) && statSync(actual, { throwIfNoEntry: false })?.isFile() ? path : null;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
    throw error;
  }
}

const models = modelPaths.map(path => {
  const local = locate(root, path);
  if (!local) return { path, state: 'missing_model' };
  try {
    const bytes = readFileSync(local);
    const { metadata, textures, morphs } = new Parser().parsePmx(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), false,
    );
    const uniqueTextures = [...new Set(textures.filter(Boolean))];
    const missingTextures = uniqueTextures.filter(texture => !locate(dirname(local), texture));
    return { path, state: missingTextures.length ? 'missing_textures' : 'ready', bytes: bytes.byteLength,
      vertices: metadata.vertexCount, texture_count: uniqueTextures.length, missing_textures: missingTextures,
      mouth_morph: morphs.some(morph => ['あ', 'a', 'A'].includes(morph.name)) };
  } catch {
    return { path, state: 'invalid_pmx' };
  }
});
const ready = models.filter(model => model.state === 'ready').length;
console.log(JSON.stringify({ directory: root, ready, models }, null, 2));
if (!ready) process.exitCode = 1;
