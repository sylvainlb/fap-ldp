// store.js — ext/shacl: read-only access to the real sources of truth + compiled-contract cache.
//   - packages: app.app_packages (slug, version, state, model_fragment, fragment_hash)
//   - published scope: dsp.asset_mapping (published flag per container) — spec §2
//   - core model: config model.json (FAP_LDP_CONFIG or config.modelPath)
// Compilation is lazy (F3.1): first read compiles, cache indexed by fragment_hash; the boot
// node only prewarms. Revocation (pg_notify fap_revoked) clears the cache (C2).
// Hot core-model patch (E11 POST /admin/model): the cache is keyed by rawHash, so a rewritten
// model.json misses the cache anyway — reloadCore() additionally purges the stale core:* entries
// (memory + explicit invalidation). Triggered in-process by the mi-admin node and cross-process
// by pg_notify('fap_core_model') (shacl-boot). GET /shapes then serves the new contract with no
// restart.
const fs = require('fs');
const crypto = require('crypto');
const { compile } = require('./compiler');

function createStore({ pool, modelPath }) {
  const cache = new Map(); // fragment_hash → { turtle, jsonld, hash, shapes }

  function canonicalHash(obj) {
    // deterministic JSON (sorted keys) → sha256, used for the core model.json hash
    const s = JSON.stringify(sortDeep(obj));
    return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
  }
  function sortDeep(v) {
    if (Array.isArray(v)) return v.map(sortDeep);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.keys(v).sort().map(k => [k, sortDeep(v[k])]));
    }
    return v;
  }

  async function publishedMaps() {
    // dsp.asset_mapping: container_uri '/apps/<slug>/<table>/' (packages) or core containers
    const r = await pool.query(
      'SELECT container_uri, table_schema, table_name, published FROM dsp.asset_mapping');
    const core = new Set();
    const pkgs = new Map(); // slug → Set(logical table)
    for (const row of r.rows) {
      if (!row.published) continue;
      const m = String(row.container_uri || '').match(/^\/apps\/([^/]+)\/([^/]+)\/?$/);
      if (m) {
        if (!pkgs.has(m[1])) pkgs.set(m[1], new Set());
        pkgs.get(m[1]).add(m[2]);
      } else if (row.table_schema === 'app' && !String(row.container_uri || '').startsWith('/apps/')) {
        core.add(row.table_name);
      }
    }
    return { core, pkgs };
  }

  async function loadPackage(slug) {
    const r = await pool.query(
      `SELECT slug, version, state, model_fragment, fragment_hash FROM app.app_packages WHERE slug = $1`,
      [slug]);
    return r.rows[0] || null;
  }

  async function listPackages() {
    const r = await pool.query(
      `SELECT slug, version, state, fragment_hash, model_fragment FROM app.app_packages ORDER BY installed_at`);
    return r.rows;
  }

  function loadCoreModel() {
    const raw = fs.readFileSync(modelPath, 'utf8');
    return { model: JSON.parse(raw), rawHash: crypto.createHash('sha256').update(raw, 'utf8').digest('hex') };
  }

  function compileCached(fragment, baseIri, slug, published, hashKey) {
    if (cache.has(hashKey)) return cache.get(hashKey);
    const out = compile({ fragment, baseIri, slug, published });
    cache.set(hashKey, out);
    return out;
  }

  // kind: 'core' | slug of a package. Returns null when no contract is exposed
  // (unknown/revoked package, or no published table — F3.3/F3.4).
  async function contract(kind, baseIri) {
    const pub = await publishedMaps();
    if (kind === 'core') {
      const { model, rawHash } = loadCoreModel();
      return compileCached(model, baseIri, null, pub.core.size ? pub.core : null, 'core:' + rawHash);
    }
    const pkg = await loadPackage(kind);
    if (!pkg || pkg.state === 'revoked') return null;
    const published = pub.pkgs.get(kind) || new Set();
    return compileCached(pkg.model_fragment, baseIri, kind, published, `pkg:${kind}:${pkg.fragment_hash}`);
  }

  async function fragmentOf(kind) {
    if (kind === 'core') {
      const { model, rawHash } = loadCoreModel();
      return { kind: 'core', model, fragmentHash: rawHash };
    }
    const pkg = await loadPackage(kind);
    if (!pkg) return null;
    return {
      kind: 'package', slug: pkg.slug, version: pkg.version, state: pkg.state,
      fragmentHash: pkg.fragment_hash, model: pkg.model_fragment,
      supersedes: pkg.model_fragment && pkg.model_fragment.supersedes || null
    };
  }

  async function index(baseIri, claims) {
    const pub = await publishedMaps();
    const core = loadCoreModel();
    const sources = [indexEntry({
      kind: 'core', slug: null, version: null, state: 'installed',
      fragmentHash: core.rawHash, supersedes: null, hasContract: pub.core.size > 0,
      tables: tablesFromFragment(core.model, null, baseIri, pub.core, 'core:' + core.rawHash + ':reg')
    }, baseIri)];
    for (const p of await listPackages()) {
      const hasContract = p.state !== 'revoked' && (pub.pkgs.get(p.slug) || new Set()).size > 0;
      sources.push(indexEntry({
        kind: 'package', slug: p.slug, version: p.version, state: p.state,
        fragmentHash: p.fragment_hash, supersedes: (p.model_fragment && p.model_fragment.supersedes) || null,
        hasContract,
        tables: p.state === 'revoked' ? [] : tablesFromFragment(p.model_fragment, p.slug, baseIri, pub.pkgs.get(p.slug) || new Set(), `pkg:${p.slug}:${p.fragment_hash}:reg`)
      }, baseIri));
    }
    // rev 4.32 (api v1.4): per-caller rights on each table's container — mapped as COPIES so the
    // fragment cache stays caller-agnostic (rights are never cached)
    if (claims) {
      const byKey = await computeRights(sources, baseIri, claims);
      for (const s of sources) {
        s.tables = s.tables.map((t) => ({ ...t, rights: byKey.get(containerKey(s, t, baseIri)) || { read: false, write: false } }));
      }
    }
    return { sources };
  }

  function containerKey(s, t, baseIri) {
    return s.kind === 'core' ? `${baseIri}${t.table}/` : `${baseIri}apps/${s.slug}/${t.table}/`;
  }

  // rev 4.32 — rights: { read, write } computed FOR THE CALLER via auth.can in the request
  // context (session settings app.base_iri/app.webid/app.role, same pattern as the core PDP).
  // Container IRI by convention: core /<table>/, package /apps/<slug>/<table>/. Two booleans
  // only: no ACL detail, no credential — the authorization decision stays 100% server-side
  // (the client never reads .acl).
  async function computeRights(sources, baseIri, claims) {
    const containers = [];
    for (const s of sources) for (const t of s.tables) containers.push(containerKey(s, t, baseIri));
    const byKey = new Map();
    if (!containers.length) return byKey;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.base_iri', $1, true)", [baseIri]);
      const webid = claims.webid || claims.did;
      if (webid) await client.query("SELECT set_config('app.webid', $1, true)", [webid]);
      if (claims.role) await client.query("SELECT set_config('app.role', $1, true)", [claims.role]);
      const r = await client.query(
        `SELECT u.iri, auth.can(u.iri, 'read') AS read, auth.can(u.iri, 'write') AS write
         FROM unnest($1::text[]) AS u(iri)`,
        [containers]);
      await client.query('COMMIT');
      for (const row of r.rows) byKey.set(row.iri, { read: !!row.read, write: !!row.write });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    return byKey;
  }

  // Object registry (workstream 3 rev 8): ALL tables of the model — published or not —
  // each with its published flag: 1 shape = 1 object = 1 entry. The published contract
  // (contract()) keeps only published tables (R1.4/F3.3); the registry lists everything.
  function tablesFromFragment(fragment, slug, baseIri, publishedSet, cacheKey) {
    if (cache.has(cacheKey)) return cache.get(cacheKey);
    // compile WITHOUT the published filter → all shapes
    const full = compile({ fragment, baseIri, slug, published: null });
    const toMap = (labels, fallback) => {
      const m = {};
      for (const l of labels ?? []) m[l.lang ?? 'en'] = l.value;
      if (!Object.keys(m).length) m.en = (typeof fallback === 'object' ? fallback?.en : fallback) ?? '';
      return m;
    };
    const tables = full.shapes.map((sh) => {
      const phys = sh.iri.split('/ns/app/').pop()?.replace(/#.*$/, '') ?? sh.iri;
      const logical = slug ? phys.replace(`store_${slug}_`, '') : phys;
      return {
        table: logical,
        phys,                                        // R1.2: physical PG name
        label: toMap(sh.labels, sh.name),            // localized map { en, fr? }
        published: publishedSet.has(logical),
        internal: !!(fragment.tables?.[logical]?.internal), // rev 4.5: system table of the server itself
        count: sh.properties.length,                 // number of contract fields
        fields: sh.properties.map((p) => toMap(p.labels, p.name)), // localized field labels
      };
    });
    cache.set(cacheKey, tables);
    return tables;
  }

  async function registryOf(kind, baseIri) {
    const pub = await publishedMaps();
    if (kind === 'core') {
      const { model, rawHash } = loadCoreModel();
      return tablesFromFragment(model, null, baseIri, pub.core, 'core:' + rawHash + ':reg');
    }
    const pkg = await loadPackage(kind);
    if (!pkg || pkg.state === 'revoked') return null;
    return tablesFromFragment(pkg.model_fragment, kind, baseIri, pub.pkgs.get(kind) || new Set(), `pkg:${kind}:${pkg.fragment_hash}:reg`);
  }

  // Single shape of an object: GET /shapes/<table> (core) / /apps/<slug>/shapes/<table> —
  // workstream 3 rev 8: the shape in JSON-LD with reg:published embedded (null → 404).
  async function shapeOf(kind, table, baseIri) {
    const reg = await registryOf(kind, baseIri);
    const hit = reg?.find((t) => t.table === table || t.phys === table);
    if (!hit) return null;
    const fragment = kind === 'core' ? loadCoreModel().model : (await loadPackage(kind)).model_fragment;
    const full = compile({ fragment, baseIri, slug: kind === 'core' ? null : kind, published: null });
    const shape = full.shapes.find((sh) => sh.iri.endsWith(`/ns/app/${hit.phys}#Shape`));
    if (!shape) return null;
    const node = full.jsonld['@graph'].find((n) => n['@id'] === shape.iri);
    return node ? { ...node, 'reg:published': hit.published } : null;
  }

  // Hot-reload of the CORE model only (POST /admin/model): drop every core:* cache entry.
  // Package entries (pkg:*) are untouched. Returns the number of invalidated entries.
  function reloadCore() {
    let n = 0;
    for (const k of [...cache.keys()]) {
      if (k.startsWith('core:')) { cache.delete(k); n++; }
    }
    return n;
  }

  return {
    contract, fragmentOf, index, registryOf, shapeOf, publishedMaps, loadPackage, listPackages,
    clearCache: () => cache.clear(),
    reloadCore,
    cacheSize: () => cache.size
  };
}

// Pure index entry — workstream 3 (app-ui-editor/src/editor.js) reads `sources[]` with
// `contract` (URL) and `package` ('/apps/<slug>/meta'); F3.6 fields (contractUri, state,
// fragmentHash, supersedes…) are kept alongside for the model editor.
function indexEntry(s, baseIri) {
  const isCore = s.kind === 'core';
  const contract = s.hasContract ? (isCore ? `${baseIri}shapes` : `${baseIri}apps/${s.slug}/shapes`) : null;
  return {
    kind: s.kind,
    slug: s.slug,
    version: s.version,
    state: s.state,
    contract,                                   // workstream 3 primary field
    package: isCore ? null : `/apps/${s.slug}/meta`, // workstream 3 fallback derivation
    contractUri: contract,
    fragmentUri: isCore ? `${baseIri}fragment` : `${baseIri}apps/${s.slug}/fragment`,
    fragmentHash: s.fragmentHash,
    supersedes: s.supersedes,
    published: s.hasContract,
    tables: s.tables ?? []                      // workstream 3 rev 8: object registry (all tables + published flag)
  };
}

module.exports = { createStore, indexEntry };
