import fs from 'node:fs';
import path from 'node:path';
import type { AdapterFeatureMapEntry } from '../adapter/contract.ts';

export interface ScannedAppInventory {
  scannedAt: string;
  rootDir: string;
  routes: Array<{
    route: string;
    file: string;
    title: string;
    buttons: string[];
    dataAiIds: string[];
    rolesMentioned: string[];
    tablesReferenced: string[];
    hasExport: boolean;
    hasImport: boolean;
  }>;
  tables: string[];
  features: AdapterFeatureMapEntry[];
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  '.vercel',
  'dist',
  'build',
  'coverage',
  'ai-assistant-kit',
]);

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.sql']);

function walkFiles(dir: string, acc: string[] = []): string[] {
  if (!fs.existsSync(dir)) return acc;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, acc);
    } else if (SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      acc.push(full);
    }
  }
  return acc;
}

function normalizeRouteFromFilePath(rootDir: string, filePath: string): string | null {
  const rel = path.relative(rootDir, filePath).replace(/\\/g, '/');

  // Next.js App Router: app/**/page.{tsx,ts,jsx,js} or src/app/**/page.*
  const nextAppMatch = /^(?:src\/)?app\/(.+\/)?page\.(tsx|ts|jsx|js)$/i.exec(rel);
  if (nextAppMatch) {
    const seg = (nextAppMatch[1] || '')
      .replace(/\([^)]+\)\//g, '') // strip route groups like (dashboard)/
      .replace(/\/+$/, '');
    return seg ? `/${seg}` : '/';
  }

  // Next.js Pages Router: pages/**/*.{tsx,ts,jsx,js} (skip _app, _document, api/)
  const nextPagesMatch = /^(?:src\/)?pages\/(.+)\.(tsx|ts|jsx|js)$/i.exec(rel);
  if (nextPagesMatch) {
    const raw = nextPagesMatch[1]!;
    if (raw.startsWith('_') || raw.startsWith('api/')) return null;
    const cleaned = raw.replace(/\/?index$/i, '');
    return cleaned ? `/${cleaned}` : '/';
  }

  return null;
}

function titleCaseFromRoute(route: string, fileName: string): string {
  if (route === '/') return 'Dashboard / Home';
  const last = route
    .split('/')
    .filter(Boolean)
    .pop();
  const base = (last || fileName)
    .replace(/\[([^\]]+)\]/g, '$1')
    .replace(/[-_]+/g, ' ')
    .trim();
  return base.replace(/\b\w/g, (c) => c.toUpperCase()) || 'Screen';
}

function extractMatches(source: string, regex: RegExp, limit = 16): string[] {
  const found = new Set<string>();
  let m: RegExpExecArray | null;
  const copy = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
  while ((m = copy.exec(source)) !== null) {
    const val = (m[1] || m[2] || '').replace(/\s+/g, ' ').trim();
    if (val && val.length >= 2 && val.length <= 80 && !/[<>{}$]/.test(val)) {
      found.add(val);
    }
    if (found.size >= limit) break;
  }
  return Array.from(found);
}

function extractInlineReactRouterRoutes(source: string): string[] {
  const routes = new Set<string>();
  const rx = /<(?:Route|NavLink|Link)\b[^>]*?\b(?:path|to)=["']([^"'#?]+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(source)) !== null) {
    const r = m[1]!.trim();
    if (r.startsWith('/')) routes.add(r);
  }
  return Array.from(routes);
}

function inferRolesFromRouteAndSource(route: string, content: string): string[] {
  const roles = new Set<string>();
  const combined = `${route}\n${content}`;
  if (/super[_-]?admin/i.test(combined)) roles.add('SUPER_ADMIN');
  if (/\bADMIN\b|\/admin\b/i.test(combined)) roles.add('ADMIN');
  if (/\b(?:MANAGER|SCOPED_MANAGER|SECTOR)\b/i.test(combined)) roles.add('MANAGER');
  if (/\b(?:USER|MEMBER|END_USER|STUDENT|CUSTOMER)\b/i.test(combined)) roles.add('USER');
  if (roles.size === 0) {
    roles.add(route.includes('/admin') ? 'ADMIN' : 'Authenticated Users');
  }
  return Array.from(roles);
}

/**
 * Scans any React, Next.js, Vite, Express, or Supabase application codebase to automatically
 * build a structured feature inventory (`what`, `where`, `who`, `howToUse`, `alternativeMethods`)
 * and database table list for the AI Assistant Kit RAG index.
 */
export function scanHostAppCodebase(rootDir: string): ScannedAppInventory {
  const resolvedRoot = path.resolve(rootDir);
  const files = walkFiles(resolvedRoot);

  const tableSet = new Set<string>();
  const routesMap = new Map<string, ScannedAppInventory['routes'][number]>();

  for (const file of files) {
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const rel = path.relative(resolvedRoot, file).replace(/\\/g, '/');

    // Collect Supabase / SQL tables
    for (const tbl of extractMatches(text, /\.from\(\s*['"]([a-zA-Z0-9_]+)['"]\s*\)/g, 30)) {
      tableSet.add(tbl);
    }
    if (file.endsWith('.sql')) {
      for (const tbl of extractMatches(text, /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?["`]?([a-zA-Z0-9_]+)["`]?/gi, 30)) {
        if (!tbl.startsWith('assistant_')) tableSet.add(tbl);
      }
    }

    const explicitRoute = normalizeRouteFromFilePath(resolvedRoot, file);
    const routerRoutes = extractInlineReactRouterRoutes(text);

    const routeKey = explicitRoute;
    if (routeKey) {
      const headings = extractMatches(text, /<h[1-3][^>]*>([^<]{2,60})<\/h[1-3]>/gi, 4);
      const buttons = extractMatches(text, /<(?:button|Button)[^>]*>([^<]{2,45})<\/(?:button|Button)>/gi, 12);
      const dataAiIds = extractMatches(text, /data-(?:ai|guide)-id=["']([^"']+)["']/gi, 20);
      const tablesReferenced = extractMatches(text, /\.from\(\s*['"]([a-zA-Z0-9_]+)['"]\s*\)/g, 15);
      const hasExport = /\b(export|download|xlsx|csv|pdf)\b/i.test(text);
      const hasImport = /\b(import|upload|parseSheet|dropzone|spreadsheet)\b/i.test(text);
      const rolesMentioned = inferRolesFromRouteAndSource(routeKey, text);

      routesMap.set(routeKey, {
        route: routeKey,
        file: rel,
        title: headings[0] || titleCaseFromRoute(routeKey, path.basename(file, path.extname(file))),
        buttons,
        dataAiIds,
        rolesMentioned,
        tablesReferenced,
        hasExport,
        hasImport,
      });
    } else if (routerRoutes.length > 0) {
      for (const r of routerRoutes) {
        if (!routesMap.has(r)) {
          routesMap.set(r, {
            route: r,
            file: rel,
            title: titleCaseFromRoute(r, r),
            buttons: [],
            dataAiIds: [],
            rolesMentioned: inferRolesFromRouteAndSource(r, text),
            tablesReferenced: [],
            hasExport: false,
            hasImport: false,
          });
        }
      }
    }
  }

  const routes = Array.from(routesMap.values()).sort((a, b) => a.route.localeCompare(b.route));
  const tables = Array.from(tableSet).sort();

  const features: AdapterFeatureMapEntry[] = routes.map((r) => {
    const id =
      r.route === '/'
        ? 'home'
        : r.route
            .replace(/[^a-z0-9]+/gi, '-')
            .replace(/^-+|-+$/g, '')
            .toLowerCase();

    const actionHints = r.buttons.slice(0, 5);
    const whatParts = [`${r.title} screen (${r.route})`];
    if (actionHints.length > 0) {
      whatParts.push(`supports actions: ${actionHints.join(', ')}`);
    }
    if (r.hasExport) whatParts.push('supports data export');
    if (r.hasImport) whatParts.push('supports spreadsheet import');

    const altMethods: string[] = [
      `Ask AI Assistant in chat about ${r.title.toLowerCase()} or use Guide Mode for a step-by-step walkthrough.`,
    ];
    if (r.hasExport) {
      altMethods.push('Generate downloadable Excel, CSV, PDF, or Word reports directly in the chat panel.');
    }
    if (r.hasImport) {
      altMethods.push('Drag and drop Excel/CSV files directly into the AI Assistant composer.');
    }

    return {
      id,
      title: r.title,
      what: whatParts.join('; '),
      where: `Navigate to route \`${r.route}\` (source: \`${r.file}\`)`,
      route: r.route,
      who: r.rolesMentioned,
      howToUse:
        actionHints.length > 0
          ? [`Open ${r.route}.`, ...actionHints.map((b) => `Click or interact with "${b}".`)]
          : [`Open ${r.route} from the app navigation menu to view and manage ${r.title.toLowerCase()}.`],
      alternativeMethods: altMethods,
      relatedEntities: r.tablesReferenced,
      dataAiIds: r.dataAiIds,
    };
  });

  return {
    scannedAt: new Date().toISOString(),
    rootDir: resolvedRoot,
    routes,
    tables,
    features,
  };
}

/** Formats scanned application features & database tables into readable Markdown documentation. */
export function formatScannedInventoryMarkdown(inventory: ScannedAppInventory): string {
  const lines: string[] = [
    '# Scanned Web Application Features & Architecture Map',
    '',
    `Scanned directory: \`${inventory.rootDir}\` (${inventory.routes.length} routes, ${inventory.tables.length} tables)`,
    '',
    '## Database Tables Referenced in Code',
    inventory.tables.length > 0 ? inventory.tables.map((t) => `- \`${t}\``).join('\n') : '- None detected statically',
    '',
    '## Application Features by Location',
  ];

  for (const feat of inventory.features) {
    lines.push(
      '',
      `### ${feat.title} (\`${feat.route || feat.id}\`)`,
      `- **What:** ${feat.what}`,
      `- **Where:** ${feat.where}`,
      `- **Who:** ${feat.who.join(', ')}`,
      `- **How:** ${feat.howToUse.join(' ')}`,
      ...(feat.alternativeMethods && feat.alternativeMethods.length > 0
        ? [`- **Alternatives:** ${feat.alternativeMethods.join(' ')}`]
        : []),
      ...(feat.relatedEntities && feat.relatedEntities.length > 0
        ? [`- **Related Tables:** ${feat.relatedEntities.join(', ')}`]
        : [])
    );
  }
  return lines.join('\n');
}

// CLI execution entrypoint: `node --experimental-strip-types ai-assistant-kit/scanner/codebaseFeatureScanner.ts --root .`
const isDirectRun =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  process.argv[1].replace(/\\/g, '/').endsWith('scanner/codebaseFeatureScanner.ts');

if (isDirectRun) {
  const args = process.argv.slice(2);
  const rootIdx = args.indexOf('--root');
  const outIdx = args.indexOf('--out');
  const mdIdx = args.indexOf('--md');

  const rootDir = rootIdx >= 0 && args[rootIdx + 1] ? args[rootIdx + 1]! : process.cwd();
  const outPath =
    outIdx >= 0 && args[outIdx + 1]
      ? path.resolve(args[outIdx + 1]!)
      : path.join(path.resolve(rootDir), 'assistant.feature-map.json');
  const mdPath =
    mdIdx >= 0 && args[mdIdx + 1]
      ? path.resolve(args[mdIdx + 1]!)
      : path.join(path.resolve(rootDir), 'ASSISTANT_APP_FEATURES.md');

  const result = scanHostAppCodebase(rootDir);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8');
  fs.writeFileSync(mdPath, formatScannedInventoryMarkdown(result), 'utf8');
  console.log(
    JSON.stringify({
      ok: true,
      routesCount: result.routes.length,
      tablesCount: result.tables.length,
      featuresCount: result.features.length,
      featureMapPath: outPath,
      markdownPath: mdPath,
    })
  );
}
