import type { ExportFormat } from '../schemas.ts';

export {
  clearConversationDatasetMemory as clearExportContextMemory,
  getConversationDataset as getLastExportContext,
} from '../engine/datasetState.ts';

export function normalizeExportFormat(raw?: string | null): {
  format: ExportFormat | null;
  unsupportedRequested?: string;
  closestSuggestion?: ExportFormat;
} {
  if (!raw || !raw.trim()) return { format: null };
  const clean = raw.trim().toLowerCase().replace(/^\./, '');

  if (/^(xlsx?|excel|spreadsheet|sheet|sheets)$/.test(clean)) return { format: 'xlsx' };
  if (/^pdf$/.test(clean)) return { format: 'pdf' };
  if (/^csv$/.test(clean)) return { format: 'csv' };
  if (/^(docx?|word|ms\s*word)$/.test(clean)) return { format: 'docx' };
  if (/^json$/.test(clean)) return { format: 'json' };
  if (/^(txt|text|plain\s*text)$/.test(clean)) return { format: 'txt' };

  if (/^(numbers|ods|tsv)$/.test(clean)) {
    return { format: null, unsupportedRequested: raw.trim(), closestSuggestion: 'xlsx' };
  }
  if (/^(pages|odt|rtf)$/.test(clean)) {
    return { format: null, unsupportedRequested: raw.trim(), closestSuggestion: 'docx' };
  }
  if (/^(xml|yaml|yml)$/.test(clean)) {
    return { format: null, unsupportedRequested: raw.trim(), closestSuggestion: 'json' };
  }
  return { format: null, unsupportedRequested: raw.trim(), closestSuggestion: 'xlsx' };
}

export function buildExportSlug(title: string, format: ExportFormat): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const datePart = new Date().toISOString().slice(0, 10);
  return `${slug || 'export'}-${datePart}.${format}`;
}
