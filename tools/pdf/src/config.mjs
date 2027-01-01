// Configuration and manifest loading: all book values come from arguments, the manifest or optional config.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Chapter entry, the shared contract across build stages.
 * @typedef {Object} Chapter
 * @property {number} number chapter number
 * @property {string} file chapter filename (relative to the book root)
 * @property {string} title chapter title
 * @property {string} part part name
 */

/**
 * Build configuration.
 * @typedef {Object} BuildConfig
 * @property {string} root book root directory
 * @property {string} manifestPath manifest path
 * @property {string} outPath output PDF path
 * @property {string} title book title
 * @property {string|null} subtitle book subtitle
 * @property {string|null} covers cover baseline line (e.g. Linux 7.4 (x86_64))
 * @property {number} tocDepth TOC depth (fixed at 2)
 * @property {boolean} headed whether to launch a headed browser for debugging
 */

const TOOL_CONFIG_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'book.config.json');

// Command-line flags that take a value and their configuration keys.
const VALUE_FLAGS = new Map([
  ['--root', 'root'],
  ['--manifest', 'manifest'],
  ['--out', 'out'],
  ['--title', 'title'],
  ['--subtitle', 'subtitle'],
  ['--covers', 'covers'],
]);

// Join user-visible paths with forward slashes for stable defaults on Windows.
function joinPosix(...parts) {
  return parts
    .filter(part => part !== '' && part !== null && part !== undefined)
    .map(part => String(part).replace(/\\/g, '/'))
    .join('/')
    .replace(/\/{2,}/g, '/');
}

// Parent directory of a forward-slash path.
function dirnamePosix(value) {
  const normalized = String(value).replace(/\\/g, '/');
  const index = normalized.lastIndexOf('/');
  return index === -1 ? '' : normalized.slice(0, index);
}

// Last segment of a forward-slash path, used as the default book title.
function basenamePosix(value) {
  const parts = String(value).replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : String(value);
}

// Read the optional bundled tool config; return an empty object if absent.
function readToolConfig() {
  if (!existsSync(TOOL_CONFIG_PATH)) return {};
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(TOOL_CONFIG_PATH, 'utf8'));
  } catch (error) {
    throw new Error(`Failed to parse config file: ${TOOL_CONFIG_PATH} (${error.message})`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Config file must be a JSON object: ${TOOL_CONFIG_PATH}`);
  }
  return parsed;
}

// Read optional <root>/tools/book.json; name the file on parse errors or missing fields.
function readBookMeta(root) {
  const metaPath = joinPosix(root, 'tools', 'book.json');
  if (!existsSync(metaPath)) return {};
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(metaPath, 'utf8'));
  } catch (error) {
    throw new Error(`Failed to parse book metadata: ${metaPath} (${error.message})`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Book metadata must be a JSON object: ${metaPath}`);
  }
  for (const key of ['title', 'covers']) {
    if (typeof parsed[key] !== 'string' || parsed[key].trim() === '') {
      throw new Error(`Book metadata missing required field ${key}: ${metaPath}`);
    }
  }
  if (parsed.subtitle !== undefined && (typeof parsed.subtitle !== 'string' || parsed.subtitle.trim() === '')) {
    throw new Error(`Book metadata field subtitle must be a non-empty string: ${metaPath}`);
  }
  return parsed;
}

/**
 * Parse command-line arguments and load the build configuration.
 * Precedence: CLI > <root>/tools/book.json > book.config.json > defaults.
 * @param {string[]} argv command-line arguments (excluding the program name)
 * @returns {BuildConfig} build configuration
 */
export function loadConfig(argv) {
  const fileConfig = readToolConfig();
  const cli = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--headed') {
      cli.headed = true;
      continue;
    }
    if (VALUE_FLAGS.has(token)) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`Option requires a value: ${token}`);
      }
      cli[VALUE_FLAGS.get(token)] = value;
      index += 1;
      continue;
    }
    throw new Error(`Unknown option: ${token}`);
  }

  const root = cli.root ?? fileConfig.root;
  if (typeof root !== 'string' || root.trim() === '') {
    throw new Error('Missing required option: --root (book root directory)');
  }

  const meta = readBookMeta(root);

  // Use the book root directory name (or book.json title) as the default title.
  const title = cli.title ?? meta.title ?? fileConfig.title ?? basenamePosix(root);
  const subtitle = cli.subtitle ?? meta.subtitle ?? fileConfig.subtitle ?? null;
  const covers = cli.covers ?? meta.covers ?? fileConfig.covers ?? null;
  const manifestPath = cli.manifest ?? fileConfig.manifest ?? joinPosix(root, 'tools', 'chapters.json');
  const outPath = cli.out ?? fileConfig.out ?? joinPosix(root, 'build', `${title}.pdf`);
  const headed = cli.headed === true || fileConfig.headed === true;

  return { root, manifestPath, outPath, title, subtitle, covers, tocDepth: 2, headed };
}

/**
 * Read and validate the chapter manifest.
 * @param {string} path manifest file path
 * @param {string} [root] book root; when provided chapter files resolve against it,
 *                        otherwise it is derived from the manifest path
 * @returns {Chapter[]} chapters in manifest order
 */
export function loadManifest(path, root) {
  let data;
  try {
    data = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`Failed to read manifest: ${path} (${error.message})`);
  }
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error(`Manifest must be a non-empty array: ${path}`);
  }

  // Chapter files live under the book root: prefer explicit --root, else derive from the manifest path.
  const bookRoot = root === undefined || root === null || root === ''
    ? dirnamePosix(dirnamePosix(path))
    : root;
  const seen = new Set();
  let previous = -Infinity;

  return data.map((entry, index) => {
    const label = `${path}[${index}]`;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Manifest entry must be an object: ${label}`);
    }
    const { number, file, title, part } = entry;
    if (!Number.isInteger(number)) {
      throw new Error(`Manifest entry number must be an integer: ${label}`);
    }
    if (seen.has(number)) {
      throw new Error(`Duplicate manifest entry number: ${number} (${label})`);
    }
    if (number <= previous) {
      throw new Error(`Manifest entry numbers must strictly increase: ${number} (${label})`);
    }
    seen.add(number);
    previous = number;
    if (typeof file !== 'string' || file.trim() === '') {
      throw new Error(`Manifest entry file must be non-empty: ${label}`);
    }
    if (typeof title !== 'string' || title.trim() === '') {
      throw new Error(`Manifest entry title must be non-empty: ${label}`);
    }
    if (typeof part !== 'string') {
      throw new Error(`Manifest entry part must be a string: ${label}`);
    }
    const chapterPath = joinPosix(bookRoot, file);
    if (!existsSync(chapterPath)) {
      throw new Error(`Chapter file does not exist: ${chapterPath} (manifest ${path})`);
    }
    return { number, file, title, part };
  });
}
