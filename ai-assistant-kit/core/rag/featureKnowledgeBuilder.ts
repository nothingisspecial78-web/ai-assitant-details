import type {
  AdapterFeatureMapEntry,
  AssistantKitAdapter,
} from '../../adapter/contract.ts';
import type { ChunkVisibility, KnowledgeDoc } from '../index.ts';

function inferVisibilityFromRoles(roles?: string[]): ChunkVisibility {
  if (!roles || roles.length === 0) return 'all';
  const upper = roles.map((r) => r.trim().toUpperCase());
  if (upper.some((r) => r === 'PUBLIC' || r === '*')) return 'public';
  if (upper.some((r) => r === 'USER' || r === 'MEMBER' || r === 'END_USER' || r === 'STUDENT')) {
    return 'user';
  }
  if (upper.some((r) => r === 'ADMIN' || r === 'MANAGER' || r === 'SCOPED_MANAGER')) {
    return 'admin';
  }
  if (upper.some((r) => r === 'SUPER_ADMIN')) {
    return 'super_admin';
  }
  return 'all';
}

function buildPageFeatureMarkdown(appName: string, page: AssistantKitAdapter['pages'][number]): string {
  const title = page.title || page.pageName || page.route;
  const where = page.whereLocated || `Open route \`${page.route}\` in the ${appName} navigation menu.`;
  const who = page.roles && page.roles.length > 0 ? page.roles.join(', ') : 'Authorized signed-in users (per role permissions)';
  const actionsList = (page.actions || []).map((a) => `- **${a.label}**: ${a.prompt}`);
  const howList =
    page.howToUse && page.howToUse.length > 0
      ? page.howToUse.map((s, i) => `${i + 1}. ${s}`)
      : actionsList.length > 0
        ? [`Navigate to \`${page.route}\` and use the available screen controls or Ask AI Assistant.`]
        : [`Open \`${page.route}\` and interact with the page form or actions.`];
  const altList =
    page.alternativeMethods && page.alternativeMethods.length > 0
      ? page.alternativeMethods.map((m) => `- ${m}`)
      : [
          `- Click **Guide** in the AI Assistant panel to launch an interactive 3D step-by-step walkthrough to \`${page.route}\`.`,
          `- Ask the AI Assistant directly in chat to query or export data from **${title}**.`,
        ];

  return [
    `# Feature Page: ${title} (${page.route})`,
    '',
    `## What It Is & Purpose`,
    page.description || `${title} section inside ${appName}.`,
    '',
    `## Where It Is Located`,
    `- **Route Path**: \`${page.route}\``,
    `- **Location**: ${where}`,
    ...(page.guideAnchorIds && page.guideAnchorIds.length > 0
      ? [`- **UI Anchors**: \`${page.guideAnchorIds.join('`, `')}\``]
      : []),
    '',
    `## Who Can Use It`,
    who,
    '',
    `## How To Use It`,
    ...howList,
    ...(actionsList.length > 0 ? ['', '## Key Actions On This Screen', ...actionsList] : []),
    '',
    `## Alternative Methods`,
    ...altList,
    ...(page.relatedEntities && page.relatedEntities.length > 0
      ? ['', `## Related Data Entities`, page.relatedEntities.join(', ')]
      : []),
  ].join('\n');
}

function buildScannedFeatureMarkdown(appName: string, feat: AdapterFeatureMapEntry): string {
  return [
    `# App Feature: ${feat.title}`,
    '',
    `## What It Does`,
    feat.what,
    '',
    `## Where It Is Located`,
    `- **Location**: ${feat.where}`,
    ...(feat.route ? [`- **Route**: \`${feat.route}\``] : []),
    ...(feat.dataAiIds && feat.dataAiIds.length > 0
      ? [`- **Interactive Elements**: \`${feat.dataAiIds.slice(0, 8).join('`, `')}\``]
      : []),
    '',
    `## Who Can Use It`,
    feat.who.length > 0 ? feat.who.join(', ') : 'Signed-in users permitted by their role',
    '',
    `## How To Use It`,
    ...(feat.howToUse.length > 0
      ? feat.howToUse.map((step, i) => `${i + 1}. ${step}`)
      : [`1. Navigate to ${feat.route || feat.where} and follow the interactive controls.`]),
    '',
    `## Alternative Methods`,
    ...(feat.alternativeMethods && feat.alternativeMethods.length > 0
      ? feat.alternativeMethods.map((m) => `- ${m}`)
      : [
          '- Ask the AI Assistant in chat to inspect or export the related data directly.',
          '- Use Guide Mode to highlight and walk through every click on screen.',
        ]),
    ...(feat.relatedEntities && feat.relatedEntities.length > 0
      ? ['', `## Linked Data`, feat.relatedEntities.join(', ')]
      : []),
  ].join('\n');
}

export interface BuiltKnowledgeDoc {
  id: string;
  source: string;
  title: string;
  content: string;
  visibility: ChunkVisibility;
}

/**
 * Builds comprehensive, visibility-tagged knowledge documents from the application adapter,
 * guide flows, entities, import/export definitions, and scanned codebase feature inventory.
 * Covers WHAT every feature does, WHERE it is located, WHO can use it, HOW to use it, and ALTERNATIVE methods.
 */
export function buildComprehensiveAppKnowledgeDocs(
  adapter: AssistantKitAdapter,
  extraDocs: KnowledgeDoc[] = []
): BuiltKnowledgeDoc[] {
  const docs: BuiltKnowledgeDoc[] = [];
  const appName = adapter.app.name || adapter.app.id || 'Application';

  // 1. Master App Overview + Role Capabilities Matrix
  const roleLines = (adapter.roles || []).map(
    (r) =>
      `- **${r.label}** (\`${r.id || r.name || r.label}\`): ${r.scopeDescription}` +
      `${r.canExport ? ' | Export enabled' : ''}${r.canImport ? ' | Bulk import enabled' : ''}`
  );
  const pageIndexLines = (adapter.pages || []).map(
    (p) => `- **${p.pageName || p.title || p.route}** (\`${p.route}\`): ${p.description || 'Screen workflow'}`
  );

  docs.push({
    id: 'app-overview-master',
    source: 'app-overview-master',
    title: `${appName} Complete Overview, Roles & Locations`,
    visibility: 'all',
    content: [
      `# ${appName} — Complete Assistant Knowledge Base`,
      '',
      adapter.app.shortDescription || adapter.scopeGuard?.appTopicDescription || '',
      '',
      '## Role Hierarchy & Personalization Rules',
      ...roleLines,
      '',
      '## Application Routes & Where Features Live',
      ...pageIndexLines,
      '',
      '## Alternative Ways to Work Using the AI Assistant',
      '- **Direct Q&A & Live Lookup**: Ask factual questions ("Who is ...", counts, summaries) to query live permitted database records.',
      '- **Interactive 3D Guide Mode**: Click Guide or ask "How do I..." / "Where is..." to get step-by-step screen highlights and navigation.',
      '- **Chat Export & Bulk Spreadsheet Import**: Request Excel/CSV/PDF/Word exports or drag-and-drop spreadsheets into the chat composer.',
    ].join('\n'),
  });

  // 2. Per-Page Detailed Feature Cards (What / Where / Who / How / Alternatives)
  for (const page of adapter.pages || []) {
    const slug = (page.pageId || page.route || 'page').replace(/[^a-z0-9]+/gi, '-').toLowerCase();
    docs.push({
      id: `page:${slug}`,
      source: `page:${page.route}`,
      title: `${page.title || page.pageName || page.route}`,
      visibility: inferVisibilityFromRoles(page.roles),
      content: buildPageFeatureMarkdown(appName, page),
    });
  }

  // 3. Per-Entity Capabilities & Access Rules
  for (const entity of adapter.entities || []) {
    const fieldsSummary = (entity.fields || [])
      .map((f) => `${f.label || f.key} (\`${f.key}\`)`)
      .slice(0, 18)
      .join(', ');
    const allowedRolePairs = Object.entries(entity.visibilityRules || {})
      .filter(([, rule]) => rule !== 'none')
      .map(([role, rule]) => `${role} (${rule})`);

    docs.push({
      id: `entity:${entity.name}`,
      source: `entity:${entity.name}`,
      title: `Data Entity: ${entity.pluralLabel || entity.label}`,
      visibility: allowedRolePairs.some((p) => /USER|END_USER|MEMBER|PUBLIC/i.test(p))
        ? 'user'
        : allowedRolePairs.some((p) => /ADMIN|MANAGER/i.test(p))
          ? 'admin'
          : 'super_admin',
      content: [
        `# Data Model: ${entity.pluralLabel || entity.label} (\`${entity.name}\`)`,
        '',
        `- **Collection**: \`${entity.collection}\``,
        `- **Searchable Fields**: ${entity.searchableFields.join(', ') || entity.idField}`,
        `- **Available Columns**: ${fieldsSummary || 'Configured dynamically'}`,
        `- **Permitted Roles & Scope**: ${allowedRolePairs.join(', ') || 'Role-restricted'}`,
        '',
        '## How to Query or Export This Data',
        `- Ask in chat: "Show ${entity.pluralLabel || entity.label}" or look up a specific ID/name.`,
        `- Ask to export: "Export ${entity.pluralLabel || entity.label} to Excel/CSV/PDF".`,
      ].join('\n'),
    });
  }

  // 4. Interactive Guide Flows (How-To & Exact Locations)
  for (const flow of adapter.guideFlows || []) {
    const stepsText = (flow.steps || []).map(
      (s, i) => `${i + 1}. On \`${s.route}\` -> **${s.instructionEn}** (target \`${s.selector}\`)`
    );
    docs.push({
      id: `guide:${flow.id}`,
      source: `guide:${flow.id}`,
      title: `Walkthrough Guide: ${flow.title}`,
      visibility: inferVisibilityFromRoles(flow.roles),
      content: [
        `# How To: ${flow.title}`,
        `- **Who Can Use**: ${flow.roles.join(', ') || 'Authorized users'}`,
        `- **Trigger Phrases**: ${flow.triggerPhrases.join(', ')}`,
        '',
        '## Step-by-Step UI Location & Actions',
        ...stepsText,
        '',
        '## Alternative Method',
        `- Switch to **Guide Mode** or ask "Guide me to ${flow.title.toLowerCase()}" so the 3D cursor navigates and highlights each control automatically.`,
      ].join('\n'),
    });
  }

  // 5. Export & Import Definitions
  for (const exp of adapter.exportDefinitions || []) {
    const formatsList = Array.isArray(exp.formats) && exp.formats.length > 0
      ? exp.formats.join(', ').toUpperCase()
      : 'XLSX, CSV, PDF';
    docs.push({
      id: `export:${exp.id}`,
      source: `export:${exp.id}`,
      title: `Export Feature: ${exp.title}`,
      visibility: inferVisibilityFromRoles(exp.allowedRoles),
      content: [
        `# Export: ${exp.title}`,
        `- **Supported Formats**: ${formatsList}`,
        `- **Entity**: \`${exp.entity}\``,
        `- **Columns**: ${(exp.columns || []).map((c) => c.label).join(', ')}`,
        `- **How to Use**: Query ${exp.entity} in chat and say "Export as Excel/CSV/PDF", or use the Export button on the relevant screen.`,
      ].join('\n'),
    });
  }

  for (const imp of adapter.importTemplates || []) {
    const impId = imp.templateId || imp.id || imp.name || 'spreadsheet';
    docs.push({
      id: `import:${impId}`,
      source: `import:${impId}`,
      title: `Bulk Import: ${imp.name || imp.label || 'Spreadsheet'}`,
      visibility: inferVisibilityFromRoles(imp.allowedRoles),
      content: [
        `# Spreadsheet Bulk Import: ${imp.name || imp.label}`,
        imp.description || '',
        `- **Required Columns**: ${imp.columns.filter((c) => c.required).map((c) => c.label).join(', ') || 'Optional'}`,
        `- **How to Use**: Drag and drop an .xlsx or .csv file into the chat composer to validate columns and preview before importing.`,
      ].join('\n'),
    });
  }

  // 6. Codebase Feature Scanner Entries (when supplied by scanner)
  for (const feat of adapter.featureMap || []) {
    docs.push({
      id: `feature:${feat.id}`,
      source: `feature:${feat.route || feat.id}`,
      title: feat.title,
      visibility: inferVisibilityFromRoles(feat.who),
      content: buildScannedFeatureMarkdown(appName, feat),
    });
  }

  // 7. Existing manual adapter knowledge docs & extra schema/scanned docs
  for (let i = 0; i < [...(adapter.knowledge || []), ...extraDocs].length; i += 1) {
    const doc = [...(adapter.knowledge || []), ...extraDocs][i]!;
    docs.push({
      id: doc.id || `doc-${i}`,
      source: doc.source || doc.id || `doc-${i}`,
      title: doc.title,
      content: doc.content || '',
      visibility: doc.visibility || 'all',
    });
  }

  return docs;
}
