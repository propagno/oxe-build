'use strict';

/**
 * OXB-230-23: layout do repositório para os assets estáticos que o install copia.
 *
 * - `core`    → `.oxe/core/<kind>` (raiz `.oxe/` fica só com o estado do projeto)
 * - `nested`  → `.oxe/<kind>` (padrão até a 1.22)
 * - `classic` → `oxe/<kind>` na raiz do repositório
 * - `package` → nenhuma cópia (1.23.1): workflows, templates, personas, agentes e schemas são lidos do pacote oxe-cc
 *   instalado, sempre da mesma versão da CLI; o projeto guarda só o estado. Uma cópia local (personalização) ainda
 *   vale primeiro.
 *
 * A leitura é retroativa: `.oxe/core/` → `.oxe/` → `oxe/`, o primeiro que existir; no layout `package`, depois o pacote.
 */

const fs = require('fs');
const path = require('path');

/** Assets estáticos do install que o layout core isola em `.oxe/core/`. */
const ASSET_KINDS = ['workflows', 'templates', 'personas', 'agents', 'schemas', 'install'];
/** Os que também existem no layout clássico (`oxe/<kind>` na raiz). */
const CLASSIC_KINDS = new Set(['workflows', 'templates', 'personas', 'agents', 'schemas']);
const REPO_LAYOUTS = ['nested', 'classic', 'core', 'package'];
/** Assets que o layout package deixa no pacote (o `install/` é estado do install e fica no projeto). */
const PACKAGE_KINDS = ['workflows', 'templates', 'personas', 'agents', 'schemas'];
/** A pasta `oxe/` do pacote oxe-cc que esta CLI carrega. */
const PACKAGE_OXE_DIR = path.join(__dirname, '..', '..', 'oxe');

function packageAssetDir(kind) {
  return path.join(PACKAGE_OXE_DIR, kind);
}

function coreDir(projectRoot) {
  return path.join(projectRoot, '.oxe', 'core');
}

function readConfiguredLayout(projectRoot) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(projectRoot, '.oxe', 'config.json'), 'utf8'));
    const layout = cfg && cfg.install && cfg.install.repo_layout;
    return REPO_LAYOUTS.includes(layout) ? layout : null;
  } catch {
    return null;
  }
}

/** O projeto usa o layout core: `.oxe/core/` existe ou o config pede `repo_layout: "core"`. */
function isCoreLayout(projectRoot) {
  if (fs.existsSync(coreDir(projectRoot))) return true;
  return readConfiguredLayout(projectRoot) === 'core';
}

/** O projeto lê os assets estáticos do pacote (`install.repo_layout: "package"`). */
function isPackageLayout(projectRoot) {
  return readConfiguredLayout(projectRoot) === 'package';
}

/** Candidatos de leitura de um asset, na ordem de precedência. */
function assetCandidates(projectRoot, kind) {
  const list = [path.join(coreDir(projectRoot), kind), path.join(projectRoot, '.oxe', kind)];
  if (CLASSIC_KINDS.has(kind)) list.push(path.join(projectRoot, 'oxe', kind));
  return list;
}

/**
 * Diretório de um asset estático no projeto.
 * Leitura: o primeiro de `.oxe/core/<kind>`, `.oxe/<kind>`, `oxe/<kind>` que existir; sem nenhum, `null`.
 * Com `forWrite: true`, nunca devolve `null`: sem nenhum existente, o destino do layout do projeto.
 * @param {string} projectRoot
 * @param {string} kind
 * @param {{ forWrite?: boolean }} [options]
 * @returns {string | null}
 */
function resolveOxeAssetDir(projectRoot, kind, options = {}) {
  // package layout: the reference directory is the package's; a local file (an overlay or a hand edit) still wins
  // file by file — in the wrappers' resolution and in `workflow path` — but never stands for the whole set
  if (!options.forWrite && PACKAGE_KINDS.includes(kind) && isPackageLayout(projectRoot) && fs.existsSync(packageAssetDir(kind))) return packageAssetDir(kind);
  const found = assetCandidates(projectRoot, kind).find((p) => fs.existsSync(p));
  if (found) return found;
  if (!options.forWrite) return isPackageLayout(projectRoot) && PACKAGE_KINDS.includes(kind) && fs.existsSync(packageAssetDir(kind)) ? packageAssetDir(kind) : null;
  return isCoreLayout(projectRoot) ? path.join(coreDir(projectRoot), kind) : path.join(projectRoot, '.oxe', kind);
}

/** Um arquivo dentro de um asset (ex.: `install/runtime-semantics.json`), pelo mesmo critério. */
function resolveOxeAssetFile(projectRoot, kind, fileName, options = {}) {
  for (const dir of assetCandidates(projectRoot, kind)) {
    const file = path.join(dir, fileName);
    if (fs.existsSync(file)) return file;
  }
  if (!options.forWrite) {
    const pkg = isPackageLayout(projectRoot) && PACKAGE_KINDS.includes(kind) ? path.join(packageAssetDir(kind), fileName) : null;
    return pkg && fs.existsSync(pkg) ? pkg : null;
  }
  return path.join(resolveOxeAssetDir(projectRoot, kind, { forWrite: true }), fileName);
}

/** Destino de install de um asset para o layout pedido (`core` ou `nested`). */
function installAssetDir(projectRoot, kind, layout) {
  return layout === 'core' ? path.join(coreDir(projectRoot), kind) : path.join(projectRoot, '.oxe', kind);
}

function rel(projectRoot, abs) {
  return path.relative(projectRoot, abs).split(path.sep).join('/');
}

/**
 * O que `doctor --migrate-layout` faria: `.oxe/<kind>` → `.oxe/core/<kind>` para cada asset presente.
 * Um destino que já existe é conflito (nada é sobrescrito).
 */
function planLayoutMigration(projectRoot) {
  const moves = [];
  const conflicts = [];
  for (const kind of ASSET_KINDS) {
    const from = path.join(projectRoot, '.oxe', kind);
    if (!fs.existsSync(from)) continue;
    const to = path.join(coreDir(projectRoot), kind);
    const item = { kind, from: rel(projectRoot, from), to: rel(projectRoot, to) };
    if (fs.existsSync(to)) conflicts.push({ ...item, reason: `${item.to} já existe` });
    else moves.push(item);
  }
  const layout = readConfiguredLayout(projectRoot);
  return { moves, conflicts, config_layout: layout, config_update: layout !== 'core' };
}

function moveDir(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
  } catch (err) {
    // Windows (arquivo aberto, antivírus) ou outro volume: copia e só então apaga a origem
    if (!err || !['EXDEV', 'EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
    fs.cpSync(from, to, { recursive: true, errorOnExist: true, force: false });
    fs.rmSync(from, { recursive: true, force: true });
  }
}

function writeLayoutConfig(projectRoot, layout) {
  const cfgPath = path.join(projectRoot, '.oxe', 'config.json');
  let cfg = {};
  if (fs.existsSync(cfgPath)) cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  if (!cfg.install || typeof cfg.install !== 'object' || Array.isArray(cfg.install)) cfg.install = {};
  cfg.install.repo_layout = layout;
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}
`, 'utf8');
}

function writeCoreLayoutConfig(projectRoot) {
  const cfgPath = path.join(projectRoot, '.oxe', 'config.json');
  let cfg = {};
  if (fs.existsSync(cfgPath)) cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  if (!cfg.install || typeof cfg.install !== 'object' || Array.isArray(cfg.install)) cfg.install = {};
  cfg.install.repo_layout = 'core';
  fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
}

/**
 * `oxe-cc doctor --migrate-layout [--apply]`: ensaio por padrão; com `apply`, move os assets estáticos de `.oxe/`
 * para `.oxe/core/` e grava `install.repo_layout: "core"`. Estado do projeto (STATE.md, sessions/, runs/…) não se mexe.
 * Idempotente: depois de migrado, `moves` é vazio.
 * @param {string} projectRoot
 * @param {{ apply?: boolean }} [options]
 */
function migrateLayout(projectRoot, options = {}) {
  const apply = options.apply === true;
  const base = { oxeLayoutMigrationSchema: 1, apply, projectRoot };
  if (!fs.existsSync(path.join(projectRoot, '.oxe'))) {
    return { ...base, ok: false, moves: [], conflicts: [], config_update: false, errors: [`sem .oxe/ em ${projectRoot}`] };
  }
  const plan = planLayoutMigration(projectRoot);
  if (plan.conflicts.length) {
    return { ...base, ok: false, ...plan, errors: plan.conflicts.map((c) => `conflito: ${c.reason} — resolva à mão antes de migrar`) };
  }
  if (!apply) return { ...base, ok: true, ...plan, errors: [] };
  const done = [];
  for (const mv of plan.moves) {
    moveDir(path.join(projectRoot, mv.from), path.join(projectRoot, mv.to));
    done.push(mv);
  }
  if (plan.config_update) writeCoreLayoutConfig(projectRoot);
  return { ...base, ok: true, moves: done, conflicts: [], config_layout: 'core', config_update: plan.config_update, errors: [] };
}

/**
 * 1.23.1: `oxe-cc doctor --migrate-layout --to package [--apply]` — leaves the static assets to the package. Each copy
 * in `.oxe/core/<kind>`, `.oxe/<kind>` or `oxe/<kind>` that is byte-identical to the package file is removed; a
 * file that differs (a customization) or that the package does not have stays, and keeps winning over the package.
 * Writes `install.repo_layout: "package"`. Dry run by default; idempotent.
 */
function sha256(text) {
  return require('crypto').createHash('sha256').update(String(text)).digest('hex');
}

function readAppliedHashes(workflowsDir) {
  try { return JSON.parse(fs.readFileSync(path.join(workflowsDir, '.oxe-applied.json'), 'utf8')) || {}; } catch { return {}; }
}

function migrateToPackage(projectRoot, options = {}) {
  const apply = options.apply === true;
  const base = { oxeLayoutMigrationSchema: 1, to: 'package', apply, projectRoot };
  if (!fs.existsSync(path.join(projectRoot, '.oxe'))) {
    return { ...base, ok: false, removed: [], kept: [], bytes: 0, config_update: false, errors: [`sem .oxe/ em ${projectRoot}`] };
  }
  const removed = [];
  const kept = [];
  let bytes = 0;
  const walk = (dir, out) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, out); else out.push(p);
    }
    return out;
  };
  const roots = [];
  for (const kind of PACKAGE_KINDS) {
    for (const dir of [path.join(coreDir(projectRoot), kind), path.join(projectRoot, '.oxe', kind)]) {
      if (fs.existsSync(dir)) roots.push({ kind, dir });
    }
  }
  for (const { kind, dir } of roots) {
    for (const file of walk(dir, [])) {
      const relInKind = path.relative(dir, file);
      const pkgFile = path.join(packageAssetDir(kind), relInKind);
      let same = false;
      try {
        const a = fs.readFileSync(file);
        const b = fs.readFileSync(pkgFile);
        // a CRLF checkout of the same text is the same file
        // the install rewrites `oxe/workflows/` → `.oxe/workflows/` in what it copies: compare against that form too
        const norm = (t) => t.replace(/\r\n/g, '\n');
        const at = norm(a.toString('utf8'));
        const bt = norm(b.toString('utf8'));
        const rewritten = bt.replace(/(?<![\w./-])oxe\/workflows\//g, '.oxe/workflows/').replace(/(?<![\w./-])oxe\/templates\//g, '.oxe/templates/');
        same = a.equals(b) || at === bt || at === rewritten;
      } catch { same = false; }
      // a copy the install or `customize` wrote (its hash is in .oxe-applied.json) is generated, even when it is from
      // an older release: it goes, and the overlays are applied again below. A hand edit (hash differs) stays.
      if (!same && kind === 'workflows') {
        const applied = readAppliedHashes(dir);
        const key = relInKind.split(path.sep).join('/');
        if (applied[key]) {
          try { same = sha256(fs.readFileSync(file, 'utf8').split('\r\n').join('\n')) === applied[key]; } catch { same = false; }
        }
      }
      if (path.basename(file) === '.oxe-applied.json') same = false;
      const item = rel(projectRoot, file);
      if (same) {
        removed.push(item);
        bytes += fs.statSync(file).size;
        if (apply) fs.unlinkSync(file);
      } else {
        kept.push(item);
      }
    }
    if (apply) {
      // empty directories left behind go too
      const prune = (d) => {
        if (!fs.existsSync(d)) return;
        for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) prune(path.join(d, e.name));
        if (!fs.readdirSync(d).length) fs.rmdirSync(d);
      };
      prune(dir);
    }
  }
  if (apply && fs.existsSync(coreDir(projectRoot)) && !fs.readdirSync(coreDir(projectRoot)).length) fs.rmdirSync(coreDir(projectRoot));
  const configUpdate = readConfiguredLayout(projectRoot) !== 'package';
  if (apply && configUpdate) writeLayoutConfig(projectRoot, 'package');
  // the team/personal overlays (.oxe/custom/) are materialized again over the package base
  let reapplied = null;
  if (apply) { try { reapplied = require('./oxe-customize.cjs').applyAll(projectRoot); } catch { reapplied = null; } }
  return { ...base, ok: true, removed, kept, bytes, config_update: configUpdate, ...(reapplied && reapplied.workflows.length ? { overlays_materialized: reapplied.workflows } : {}), errors: [] };
}

module.exports = {
  ASSET_KINDS,
  REPO_LAYOUTS,
  coreDir,
  readConfiguredLayout,
  isCoreLayout,
  resolveOxeAssetDir,
  resolveOxeAssetFile,
  installAssetDir,
  planLayoutMigration,
  migrateLayout,
  writeCoreLayoutConfig,
  writeLayoutConfig,
  migrateToPackage,
  isPackageLayout,
  packageAssetDir,
  PACKAGE_KINDS,
  PACKAGE_OXE_DIR,
};
