// The per-repo configuration contract.
//
// The engines are generic; everything that knows about a particular application
// lives in that application's `gates.config.mjs`. The split is where the original
// scripts already drew it — the top of each file was constants, the rest was logic.
//
// FOUR KINDS OF COLLECTION, VALIDATED DIFFERENTLY. The v1 contract required a reason
// on every list entry, and reading `check-max-rows.mjs` showed that is too blunt:
// `largeTables` has ~90 entries, and forcing a reason on each would produce ninety
// copies of "grows with the customer's catalogue" — worse than one group comment.
// What actually matters is whether an entry switches checking OFF or ON.
//
//   exclusion  switches checking OFF for a name      reason REQUIRED, printed on failure
//   inclusion  switches checking ON for a name       names only; comment in the file
//   allowlist  a narrow exception with a stated test rationale REQUIRED
//   ratchet    known debt, worked down over time     path -> count; drops are reported
//
// An exclusion or an allowlist suppresses a finding, so it has to justify itself in
// one line that gets printed when the gate fires. An inclusion adds coverage, and
// nobody needs permission to check more.
//
// The file is `.mjs` rather than JSON deliberately: baselines and inclusion lists
// need comments, and the house standard for a ratchet is "a documented allowlist that
// carries its rationale, not just its entries".

import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { existsSync } from "node:fs";

export const CONFIG_FILENAME = "gates.config.mjs";

class ConfigError extends Error {}

/** Generic defaults. Anything here can be overridden per repo; most never needs to be. */
export const DEFAULTS = {
  // ---- shared across checks -------------------------------------------------
  searchDirs: ["app", "lib", "components"],
  migrationsDir: "supabase/migrations",
  supabaseConfig: "supabase/config.toml",
  tenantColumn: "tenant_id",
  skipDirs: ["node_modules", ".next", ".turbo", "dist", "build", ".git"],
  extensions: [".ts", ".tsx", ".mts"],

  // ---- tenancy --------------------------------------------------------------
  tenancy: {
    tenantless: {}, // exclusion: no tenant column exists, so no predicate is possible
    notTenantData: {}, // exclusion: not tenant data at all — platform, auth, storage
    tenantPredicates: [
      'eq("tenant_id"',
      "eq('tenant_id'",
      "eq(`tenant_id`",
      '.tenant_id"', // a filter through a joined table
      "tenant_id.eq.", // inside an .or(...) string
      'in("tenant_id"',
    ],
    extraTenantPredicates: [], // e.g. an RLS-enforced client helper
    rpcTenantArg: /\b(?:p_)?tenant(?:_id)?\s*:/,
    exemptMarker: "tenant-scoping-exempt",
  },

  // ---- module boundaries ----------------------------------------------------
  boundaries: {
    // Module territory by path prefix. A directory prefix ends in "/"; a single
    // file does not. `critical` changes no rule — the boundary is symmetric — but
    // it is reported, so a violation involving one reads as what it is.
    modules: [], // [{ id, label, critical, owns: [prefix, …] }]
    platformOverrides: {}, // exclusion: path -> why it is genuinely shared
    mountPoints: {}, // exclusion: path -> why it may import module code
    exemptMarker: "module-boundary-exempt",
    // Import alias for the app root, e.g. "@/" -> "apps/web/".
    aliases: {},
  },

  // ---- shared schema --------------------------------------------------------
  schema: {
    sharedSchemas: ["core", "hub"],
    // Migrations older than this are not re-litigated. Retrofitting markers onto
    // history is archaeology, and the ones that mattered are already paid for.
    // Raise it only to declare a new baseline deliberately, never to get a red
    // build green.
    baseline: null, // e.g. "20260814000000"
    marker: "shared-schema-change:",
    minReason: 20,
  },

  // ---- design tokens --------------------------------------------------------
  design: {
    // Every Tailwind colour family. Greys are included on purpose: where the
    // brand's neutrals are tinted tokens, `slate` is just as wrong as `amber`.
    families: [
      "red", "orange", "amber", "yellow", "lime", "green", "emerald", "teal",
      "cyan", "sky", "blue", "indigo", "violet", "purple", "fuchsia", "pink",
      "rose", "slate", "gray", "zinc", "neutral", "stone",
    ],
    utilities: [
      "text", "bg", "border", "ring", "fill", "stroke", "divide", "outline",
      "decoration", "shadow", "accent", "caret", "from", "to", "via",
    ],
    baseline: {}, // ratchet: path -> count of deliberate non-status colours
  },

  // ---- platform telemetry guard ---------------------------------------------
  platform: {
    telemetrySchema: "hub",
    telemetryPrefixes: [], // inclusion: a name beginning with one of these is telemetry
    guard: "requireSuperadmin",
    backgroundReaders: {}, // exclusion: path -> the authentication it carries instead
  },

  // ---- max rows -------------------------------------------------------------
  maxRows: {
    // Reads already paged by a helper are exempt; the names are config because
    // different repos name their helper differently (selectAll, fetchAll, pageAll).
    pagedHelpers: ["selectAll"],
    // The ceiling, for repos with no local supabase config file. Requires
    // ceilingReason stating how the value was VERIFIED against the hosted project —
    // a declared ceiling is a claim, and claims carry evidence here.
    ceiling: null,
    ceilingReason: null,
    largeTables: [], // inclusion: can outgrow the ceiling for ONE tenant
    platformTables: [], // inclusion: grows with the NUMBER of tenants
    boundedMarkers: [
      "head: true",
      "head:true",
      ".single(",
      ".maybeSingle(",
      ".range(",
      ".limit(",
      ".csv(",
    ],
    writeMarkers: [".update(", ".delete(", ".insert(", ".upsert("],
    // Filters that do NOT bound a read: the whole workspace, or a subset that is
    // still unbounded. `count:` without `head` still returns rows and is not here.
    nonBoundingFilters: ["tenant_id", "connection_id", "status", "state", "is_active"],
    extraNonBoundingFilters: [],
    pagedRpcs: {}, // allowlist: set-returning + array-taking, but self-bounding
    baselines: {
      over: {},
      unbounded: {},
      at: {},
      rpc: {},
      unordered: {},
      platform: {},
      grouped: {},
    },
  },
};

/** exclusion / allowlist — name -> reason, and the reason is required. */
function asReasoned(field, value) {
  if (value == null) return {};
  if (value instanceof Map) value = Object.fromEntries(value);
  if (Array.isArray(value) || value instanceof Set) {
    throw new ConfigError(
      `${field} must be an object of name -> reason, not a list. It suppresses a ` +
        `finding, so it has to justify itself in one line — and that line is what ` +
        `gets printed when the gate fires.`,
    );
  }
  if (typeof value !== "object") {
    throw new ConfigError(`${field} must be an object of name -> reason`);
  }
  const bad = Object.entries(value)
    .filter(([, reason]) => typeof reason !== "string" || reason.trim() === "")
    .map(([name]) => name);
  if (bad.length) {
    throw new ConfigError(`${field} entries need a non-empty reason: ${bad.join(", ")}`);
  }
  return value;
}

/** inclusion — a set of names. Adds coverage, so no reason is required. */
function asNames(field, value) {
  if (value == null) return new Set();
  if (value instanceof Set) return value;
  if (!Array.isArray(value)) {
    throw new ConfigError(`${field} must be a list of names (it adds coverage, not exceptions)`);
  }
  const bad = value.filter((n) => typeof n !== "string" || n.trim() === "");
  if (bad.length) throw new ConfigError(`${field} contains a non-string or empty entry`);
  return new Set(value);
}

/** ratchet — path -> count of known findings. A count above it fails. */
function asRatchet(field, value) {
  if (value == null) return new Map();
  const entries = value instanceof Map ? [...value] : Object.entries(value);
  for (const [path, count] of entries) {
    if (!Number.isInteger(count) || count < 0) {
      throw new ConfigError(
        `${field}["${path}"] must be a non-negative integer count, got ${JSON.stringify(count)}`,
      );
    }
  }
  return new Map(entries);
}

/** Merge a repo's config over the defaults, validating as we go. */
/**
 * The search directories for one check.
 *
 * Global by default, overridable per check — because they genuinely differ. The
 * tenancy and row-ceiling checks look at `app`, `lib` and `packages`; the boundary
 * and telemetry-guard checks also need `components`, since a component can read
 * cross-tenant data just as a route can. Forcing one list would either under-scan
 * two checks or over-scan two others.
 */
export function searchDirsFor(cfg, check) {
  return cfg[check]?.searchDirs ?? cfg.searchDirs;
}

export function normalise(raw = {}) {
  const cfg = {
    ...DEFAULTS,
    ...raw,
    tenancy: { ...DEFAULTS.tenancy, ...(raw.tenancy ?? {}) },
    platform: { ...DEFAULTS.platform, ...(raw.platform ?? {}) },
    boundaries: { ...DEFAULTS.boundaries, ...(raw.boundaries ?? {}) },
    schema: { ...DEFAULTS.schema, ...(raw.schema ?? {}) },
    design: { ...DEFAULTS.design, ...(raw.design ?? {}) },
    maxRows: {
      ...DEFAULTS.maxRows,
      ...(raw.maxRows ?? {}),
      baselines: { ...DEFAULTS.maxRows.baselines, ...(raw.maxRows?.baselines ?? {}) },
    },
  };

  if (!Array.isArray(cfg.searchDirs) || cfg.searchDirs.length === 0) {
    throw new ConfigError("searchDirs must be a non-empty list of paths");
  }

  // -- tenancy ---------------------------------------------------------------
  const t = cfg.tenancy;
  t.tenantless = asReasoned("tenancy.tenantless", raw.tenancy?.tenantless);
  t.notTenantData = asReasoned("tenancy.notTenantData", raw.tenancy?.notTenantData);
  t.tenantPredicates = [
    ...(raw.tenancy?.tenantPredicates ?? DEFAULTS.tenancy.tenantPredicates),
    ...(raw.tenancy?.extraTenantPredicates ?? []),
  ];
  // The tenant column is interpolated into the predicate tokens, so a repo that
  // renames it must supply its own tokens — silently checking for the wrong column
  // would be a false pass on every query.
  if (cfg.tenantColumn !== DEFAULTS.tenantColumn && !raw.tenancy?.tenantPredicates) {
    throw new ConfigError(
      `tenantColumn is "${cfg.tenantColumn}" but tenancy.tenantPredicates was not ` +
        `overridden. The default tokens look for "${DEFAULTS.tenantColumn}" and would ` +
        `pass everything.`,
    );
  }

  // -- module boundaries -----------------------------------------------------
  const b = cfg.boundaries;
  b.platformOverrides = asReasoned("boundaries.platformOverrides", raw.boundaries?.platformOverrides);
  b.mountPoints = asReasoned("boundaries.mountPoints", raw.boundaries?.mountPoints);
  for (const mod of b.modules) {
    if (!mod.id || !Array.isArray(mod.owns) || mod.owns.length === 0) {
      throw new ConfigError(
        `boundaries.modules entries need an id and a non-empty owns list; got ${JSON.stringify(mod)}`,
      );
    }
  }

  // -- design tokens ---------------------------------------------------------
  cfg.design.baseline = asRatchet("design.baseline", raw.design?.baseline);

  // -- platform telemetry guard ----------------------------------------------
  const p = cfg.platform;
  p.telemetryPrefixes = asNames("platform.telemetryPrefixes", raw.platform?.telemetryPrefixes);
  p.backgroundReaders = asReasoned("platform.backgroundReaders", raw.platform?.backgroundReaders);

  // -- max rows --------------------------------------------------------------
  const m = cfg.maxRows;
  m.largeTables = asNames("maxRows.largeTables", raw.maxRows?.largeTables);
  m.platformTables = asNames("maxRows.platformTables", raw.maxRows?.platformTables);
  m.pagedRpcs = asReasoned("maxRows.pagedRpcs", raw.maxRows?.pagedRpcs);
  m.nonBoundingFilters = new Set([
    ...(raw.maxRows?.nonBoundingFilters ?? DEFAULTS.maxRows.nonBoundingFilters),
    ...(raw.maxRows?.extraNonBoundingFilters ?? []),
  ]);
  for (const kind of Object.keys(DEFAULTS.maxRows.baselines)) {
    m.baselines[kind] = asRatchet(`maxRows.baselines.${kind}`, m.baselines[kind]);
  }
  m.pagedHelpers = raw.maxRows?.pagedHelpers ?? DEFAULTS.maxRows.pagedHelpers;
  if (!Array.isArray(m.pagedHelpers) || m.pagedHelpers.some((h) => typeof h !== "string" || !h.trim())) {
    throw new ConfigError("maxRows.pagedHelpers must be a list of helper names");
  }
  if (m.ceiling !== null && m.ceiling !== undefined) {
    if (!Number.isInteger(m.ceiling) || m.ceiling <= 0) {
      throw new ConfigError("maxRows.ceiling must be a positive integer");
    }
    if (typeof m.ceilingReason !== "string" || m.ceilingReason.trim().length < 20) {
      throw new ConfigError(
        "maxRows.ceiling needs a ceilingReason saying how the value was VERIFIED " +
          "against the hosted project — a declared ceiling is a claim, and claims " +
          "carry evidence here",
      );
    }
  }

  return cfg;
}

/**
 * Load `gates.config.mjs` from the repo root.
 *
 * A missing config is an error, not an empty default. A repo that installed this
 * package and never configured it would otherwise run every check against the wrong
 * search directories and report a clean tree.
 */
export async function loadConfig(root) {
  const path = join(root, CONFIG_FILENAME);
  if (!existsSync(path)) {
    throw new ConfigError(
      `no ${CONFIG_FILENAME} at ${root}. Copy the one from the scaffold — running ` +
        `with defaults would check directories that may not exist and report clean.`,
    );
  }
  const mod = await import(pathToFileURL(path).href);
  return normalise(mod.default ?? mod.config ?? {});
}

export { ConfigError };
