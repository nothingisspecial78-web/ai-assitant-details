import React, { useEffect, useMemo, useState } from 'react';
import { Command } from 'cmdk';
import { ArrowUpRight, Compass, Search, X } from 'lucide-react';
import type { PageCatalogEntry } from '../../index.ts';
import { normalizeRoutePath } from '../../index.ts';

export interface PagePaletteDialogProps {
  open: boolean;
  pages: PageCatalogEntry[];
  currentRoute: string;
  onOpenChange: (open: boolean) => void;
  onSelectPage: (page: PageCatalogEntry) => void;
}

/**
 * Accessible quick page switcher powered by `cmdk` (`Command.Dialog`),
 * scoped strictly to the logged-in user's permitted pages.
 */
export function PagePaletteDialog({
  open,
  pages,
  currentRoute,
  onOpenChange,
  onSelectPage,
}: PagePaletteDialogProps) {
  const [search, setSearch] = useState('');

  useEffect(() => {
    if (!open) setSearch('');
  }, [open]);

  const currentNorm = normalizeRoutePath(currentRoute).toLowerCase();

  const groupedPages = useMemo(() => {
    const groups = new Map<string, PageCatalogEntry[]>();
    for (const p of pages) {
      const cat = (p.category || 'Pages').trim() || 'Pages';
      const arr = groups.get(cat) || [];
      arr.push(p);
      groups.set(cat, arr);
    }
    return Array.from(groups.entries());
  }, [pages]);

  return (
    <Command.Dialog
      open={open}
      onOpenChange={onOpenChange}
      label="Navigate to page"
      loop
      className="aia-cmdk-dialog"
      overlayClassName="aia-cmdk-overlay"
      contentClassName="aia-cmdk-content"
    >
      <div className="aia-cmdk-shell" data-testid="page-palette-dialog">
        <div className="aia-cmdk-input-row">
          <Search size={15} className="aia-cmdk-search-icon" />
          <Command.Input
            value={search}
            onValueChange={setSearch}
            placeholder="Type a page name or route to open…"
            className="aia-cmdk-input"
            autoFocus
          />
          <button
            type="button"
            aria-label="Close page switcher"
            onClick={() => onOpenChange(false)}
            className="aia-cmdk-close"
          >
            <X size={14} />
          </button>
        </div>

        <Command.List className="aia-cmdk-list">
          <Command.Empty className="aia-cmdk-empty">
            No matching pages found for your role.
          </Command.Empty>

          {groupedPages.map(([category, groupItems]) => (
            <Command.Group key={category} heading={category} className="aia-cmdk-group">
              {groupItems.map((page) => {
                const isCur = normalizeRoutePath(page.route).toLowerCase() === currentNorm;
                return (
                  <Command.Item
                    key={page.route}
                    value={`${page.label} ${page.route} ${page.description || ''} ${(page.keywords || []).join(' ')}`}
                    keywords={[page.route, ...(page.keywords || [])]}
                    onSelect={() => {
                      onSelectPage(page);
                      onOpenChange(false);
                    }}
                    className="aia-cmdk-item"
                  >
                    <div className="aia-cmdk-item-left">
                      <Compass size={14} className="aia-cmdk-item-icon" />
                      <div className="aia-cmdk-item-text">
                        <div className="aia-cmdk-item-title">
                          <span>{page.label}</span>
                          {isCur && <span className="aia-cmdk-current-badge">Current</span>}
                        </div>
                        <div className="aia-cmdk-item-meta">
                          {page.description ? `${page.route} — ${page.description}` : page.route}
                        </div>
                      </div>
                    </div>
                    <ArrowUpRight size={14} className="aia-cmdk-item-arrow" />
                  </Command.Item>
                );
              })}
            </Command.Group>
          ))}
        </Command.List>
      </div>
    </Command.Dialog>
  );
}
