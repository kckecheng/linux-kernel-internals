// Build entry point: wires config, manifest, anchors, rendering, printing and self-check.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadManifest } from './src/config.mjs';
import { buildAnchorMap } from './src/headings.mjs';
import { extractLinkTargets, renderBook } from './src/render.mjs';
import { printPdf } from './src/print.mjs';

// Resolve the self-check script relative to this file, independent of the caller's cwd.
const toolsPdfDir = dirname(fileURLToPath(import.meta.url));

/**
 * Create a reader that loads chapter Markdown from the book root.
 * @param {import('./src/config.mjs').BuildConfig} config build configuration
 * @returns {(file: string) => string} reader function
 */
function createReader(config) {
  return file => readFileSync(join(config.root, file), 'utf8');
}

/**
 * Run verify.py against the generated PDF; delete the output and throw on failure.
 * The invariant is the set of unique named link targets: the href="#..." targets
 * produced by rendering are written to a temporary JSON file and passed explicitly
 * to verify.py, along with the unique count for the fallback comparison.
 * @param {import('./src/config.mjs').BuildConfig} config build configuration
 * @param {string[]} targets unique link target names from the render result
 * @param {number} headingCount minimum expected outline entries
 * @returns {void}
 */
function selfCheck(config, targets, headingCount) {
  // verify.py runs with toolsPdfDir as cwd; relative paths would resolve there
  // and point to the wrong location. Normalize to absolute paths for both the
  // self-check and output cleanup so behavior is identical from any caller cwd.
  const outPath = resolve(config.outPath);
  const manifestPath = resolve(config.manifestPath);
  const targetsFile = join(tmpdir(), `pdf-book-targets-${process.pid}.json`);
  let failure = null;
  try {
    writeFileSync(targetsFile, JSON.stringify(targets), 'utf8');
    const verify = spawnSync(
      'python',
      [
        join(toolsPdfDir, 'verify.py'),
        outPath,
        manifestPath,
        '--expected-links', String(targets.length),
        '--expected-targets', targetsFile,
        '--headings', String(headingCount),
      ],
      { cwd: toolsPdfDir, encoding: 'utf8' },
    );
    if (verify.stdout) process.stdout.write(verify.stdout);
    // Self-check failure and spawn failure share the cleanup branch; never leave an unverified PDF.
    if (verify.error) {
      failure = `Unable to run self-check: ${verify.error.message}`;
    } else if (verify.status !== 0) {
      if (verify.stderr) process.stderr.write(verify.stderr);
      failure = `Self-check failed (exit code ${verify.status})`;
    }
  } catch (error) {
    failure = `Self-check error: ${error.message}`;
  } finally {
    if (existsSync(targetsFile)) rmSync(targetsFile, { force: true });
  }
  if (failure !== null) {
    if (existsSync(outPath)) rmSync(outPath, { force: true });
    throw new Error(`${failure}; removed output: ${outPath}`);
  }
}

/**
 * Run the full build pipeline and return the output path.
 * @param {string[]} argv command-line arguments (excluding the program name)
 * @returns {Promise<string>} path of the generated PDF
 */
async function build(argv) {
  const config = loadConfig(argv);
  const chapters = loadManifest(config.manifestPath, config.root);
  const read = createReader(config);

  const anchorMap = buildAnchorMap(chapters, read);
  const result = renderBook(chapters, config, anchorMap, read);

  await printPdf(result.html, config);
  selfCheck(config, extractLinkTargets(result.html), result.headingCount);
  return config.outPath;
}

build(process.argv.slice(2))
  .then(outPath => {
    console.log(`Build complete: ${outPath}`);
  })
  .catch(error => {
    console.error(`Build failed: ${error.message}`);
    process.exitCode = 1;
  });
