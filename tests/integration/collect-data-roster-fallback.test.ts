/**
 * @module tests/integration/collect-data-roster-fallback.test
 * @description Regression tests for the standalone-checkout roster fallback in
 * {@link scripts/collect-data.cjs} (fix SAA-3573, review SAA-3577).
 * @summary Reproduces the GitHub Pages standalone checkout, where the umbrella
 * `.gitmodules` is absent, and asserts the committed roster assets survive
 * byte-for-byte. Pre-fix the script regenerated an empty roster, writing
 * `modules.json = []`, `module-versions.json = {}`, `modules.auto.json = []` and
 * blanking the per-module `slogans.json`; post-fix it preserves those assets and
 * exits 0. A second case asserts the umbrella roster (33 modules) is still written
 * unchanged when `.gitmodules` is present, and a guard case documents the
 * current residual risk of an empty/malformed committed roster (R1).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = path.resolve(__dirname, '../..');
const SCRIPT_REL = path.join('scripts', 'collect-data.cjs');
const DATA_REL = path.join('src', 'assets', 'data');
const CATALOGS_REL = path.join('scripts', 'catalogs');

const ROSTER_ASSETS = [
  'modules.json',
  'module-versions.json',
  'slogans.json',
  'modules.auto.json',
] as const;

interface RosterEntry {
  name: string;
  links?: { repo?: string };
}

const COMMITTED_ROSTER: RosterEntry[] = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, DATA_REL, 'modules.json'), 'utf8')
);

const EXPECTED_ROSTER_SIZE = 33;

interface Sandbox {
  readonly root: string;
  readonly webPage: string;
  readonly shim: string;
  readonly dataFile: (name: string) => string;
  readonly cleanup: () => void;
}

function sha256(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * Builds a throwaway `web-page` checkout whose parent directory has no
 * `.gitmodules`. The script, committed data assets and `scripts/catalogs` are
 * copied; `node_modules` is symlinked so `glob` resolves without reinstalling.
 * A `--require` shim disables `fetch` so every case is deterministic and
 * network-free in CI.
 */
function createSandbox(): Sandbox {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'saa-3580-collect-data-'));
  const webPage = path.join(root, 'web-page');

  fs.mkdirSync(path.join(webPage, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, SCRIPT_REL), path.join(webPage, SCRIPT_REL));

  fs.mkdirSync(path.dirname(path.join(webPage, DATA_REL)), { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, DATA_REL), path.join(webPage, DATA_REL), {
    recursive: true,
  });

  fs.mkdirSync(path.dirname(path.join(webPage, CATALOGS_REL)), { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, CATALOGS_REL), path.join(webPage, CATALOGS_REL), {
    recursive: true,
  });

  fs.symlinkSync(
    path.join(REPO_ROOT, 'node_modules'),
    path.join(webPage, 'node_modules'),
    'dir'
  );

  const shim = path.join(root, 'no-network.cjs');
  fs.writeFileSync(
    shim,
    "globalThis.fetch = () => Promise.reject(new Error('network disabled by SAA-3580 regression test'));\n"
  );

  return {
    root,
    webPage,
    shim,
    dataFile: (name: string) => path.join(webPage, DATA_REL, name),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function runCollectData(sandbox: Sandbox) {
  return spawnSync(
    process.execPath,
    ['--require', sandbox.shim, path.join(sandbox.webPage, SCRIPT_REL)],
    { cwd: sandbox.webPage, encoding: 'utf8', timeout: 60000 }
  );
}

/**
 * Writes a `.gitmodules` fixture describing the canonical roster. Building it
 * from the committed `modules.json` keeps the umbrella case reproducible in a
 * standalone CI checkout that does not have the real umbrella file.
 */
function writeGitmodules(sandbox: Sandbox): void {
  const body =
    COMMITTED_ROSTER.map((entry) => {
      const url = entry.links?.repo || `https://github.com/decaf-ts/${entry.name}`;
      return `[submodule "${entry.name}"]\n\tpath = ${entry.name}\n\turl = ${url}`;
    }).join('\n') + '\n';
  fs.writeFileSync(path.join(sandbox.root, '.gitmodules'), body);
}

describe('collect-data standalone roster fallback (SAA-3580)', () => {
  it('standalone (no .gitmodules): exits 0, reports fallback and preserves committed roster assets byte-for-byte (post-fix; pre-fix would write modules.json=[], module-versions.json={}, modules.auto.json=[] and blank slogans)', () => {
    const sandbox = createSandbox();
    try {
      expect(fs.existsSync(path.join(sandbox.root, '.gitmodules'))).toBe(false);

      const before = Object.fromEntries(
        ROSTER_ASSETS.map((name) => [name, sha256(sandbox.dataFile(name))])
      );

      const result = runCollectData(sandbox);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(output).toContain('[collect-data] fallback');
      expect(output).not.toContain('[collect-data] roster ');

      for (const name of ROSTER_ASSETS) {
        expect(sha256(sandbox.dataFile(name))).toBe(before[name]);
      }

      const modules = JSON.parse(fs.readFileSync(sandbox.dataFile('modules.json'), 'utf8'));
      expect(modules).toHaveLength(EXPECTED_ROSTER_SIZE);
    } finally {
      sandbox.cleanup();
    }
  });

  it('umbrella (.gitmodules present): reports and writes the 33-module roster, unchanged behavior (passes pre-fix and post-fix)', () => {
    const sandbox = createSandbox();
    try {
      writeGitmodules(sandbox);
      const expectedNames = COMMITTED_ROSTER.map((entry) => entry.name);

      const result = runCollectData(sandbox);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(output).toMatch(/\[collect-data\] roster 33 module\(s\)/);

      const modules = JSON.parse(fs.readFileSync(sandbox.dataFile('modules.json'), 'utf8'));
      expect(modules).toHaveLength(EXPECTED_ROSTER_SIZE);
      expect(modules.map((entry: RosterEntry) => entry.name)).toEqual(expectedNames);
    } finally {
      sandbox.cleanup();
    }
  });

  it('standalone with an empty [] committed modules.json: fallback preserves the file and exits 0 (documents current R1 residual risk; a non-empty fail-closed guard would instead expect a non-zero exit)', () => {
    const sandbox = createSandbox();
    try {
      fs.writeFileSync(sandbox.dataFile('modules.json'), '[]');
      const before = sha256(sandbox.dataFile('modules.json'));

      const result = runCollectData(sandbox);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(output).toContain('[collect-data] fallback');
      expect(sha256(sandbox.dataFile('modules.json'))).toBe(before);
      expect(fs.readFileSync(sandbox.dataFile('modules.json'), 'utf8')).toBe('[]');
    } finally {
      sandbox.cleanup();
    }
  });

  it('standalone with a malformed committed modules.json: fallback preserves the file and exits 0 (documents current R1 residual risk)', () => {
    const sandbox = createSandbox();
    try {
      const malformed = '{ this is not valid json';
      fs.writeFileSync(sandbox.dataFile('modules.json'), malformed);
      const before = sha256(sandbox.dataFile('modules.json'));

      const result = runCollectData(sandbox);
      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(0);
      expect(output).toContain('[collect-data] fallback');
      expect(sha256(sandbox.dataFile('modules.json'))).toBe(before);
      expect(fs.readFileSync(sandbox.dataFile('modules.json'), 'utf8')).toBe(malformed);
    } finally {
      sandbox.cleanup();
    }
  });
});
