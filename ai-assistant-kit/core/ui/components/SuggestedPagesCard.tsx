import React from 'react';
import { ArrowUpRight, Check, Compass, Navigation, Search } from 'lucide-react';
import type { SuggestedPageItem } from '../../index.ts';

export interface SuggestedPagesCardProps {
  status: 'navigate' | 'ambiguous' | 'already_here' | 'not_found' | 'forbidden' | 'history_back';
  question?: string;
  pages: SuggestedPageItem[];
  selectedRoute?: string;
  onSelectPage: (page: SuggestedPageItem) => void;
  onGuidePage?: (page: SuggestedPageItem) => void;
  onOpenPalette?: () => void;
}

export function SuggestedPagesCard({
  status,
  question,
  pages,
  selectedRoute,
  onSelectPage,
  onGuidePage,
  onOpenPalette,
}: SuggestedPagesCardProps) {
  if (!pages || pages.length === 0) return null;

  const badgeLabel =
    status === 'navigate'
      ? 'Opened page'
      : status === 'already_here'
        ? 'Current page'
        : status === 'ambiguous'
          ? 'Which page?'
          : status === 'forbidden'
            ? 'Available pages'
            : status === 'history_back'
              ? 'Navigation'
              : 'Suggested pages';

  return (
    <div
      data-testid="suggested-pages-card"
      role="group"
      aria-label={question || badgeLabel}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: '6px',
        marginTop: '6px',
        width: '94%',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          paddingInline: '2px',
        }}
      >
        <span
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '5px',
            fontSize: '11px',
            fontWeight: 600,
            color: 'var(--aia-primary)',
          }}
        >
          <Compass size={12} />
          <span>{badgeLabel}</span>
        </span>
        {onOpenPalette && (
          <button
            type="button"
            data-ai-id="assistant-browse-all-pages-btn"
            onClick={onOpenPalette}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '4px',
              padding: '2px 7px',
              borderRadius: '8px',
              border: '1px solid var(--aia-hairline)',
              background: 'var(--aia-inset)',
              color: 'var(--aia-text-muted)',
              fontSize: '11px',
              fontWeight: 500,
              cursor: 'pointer',
            }}
          >
            <Search size={11} />
            <span>Browse all pages</span>
          </button>
        )}
      </div>

      {pages.map((page, idx) => {
        const isSelected = Boolean(selectedRoute && selectedRoute === page.route);
        const isCurrent = Boolean(page.isCurrent || isSelected);
        return (
          <div
            key={`${page.id}-${idx}`}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              width: '100%',
            }}
          >
            <button
              type="button"
              data-testid={`suggested-page-option-${page.id}`}
              data-ai-id={`assistant-suggested-page-${page.id}`}
              onClick={() => onSelectPage(page)}
              style={{
                flex: 1,
                minWidth: 0,
                textAlign: 'left',
                padding: '9px 12px',
                borderRadius: '14px',
                border: isCurrent
                  ? '1px solid var(--aia-primary)'
                  : '1px solid var(--aia-hairline)',
                background: isCurrent
                  ? 'color-mix(in oklab, var(--aia-primary) 10%, var(--aia-surface))'
                  : 'var(--aia-surface)',
                color: 'var(--aia-text)',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                <span
                  style={{
                    width: '20px',
                    height: '20px',
                    borderRadius: '7px',
                    background: isCurrent
                      ? 'var(--aia-primary)'
                      : 'color-mix(in oklab, var(--aia-primary) 12%, var(--aia-inset))',
                    color: isCurrent ? '#ffffff' : 'var(--aia-primary)',
                    fontSize: '11px',
                    fontWeight: 700,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                  }}
                >
                  {isCurrent ? <Check size={12} /> : idx + 1}
                </span>
                <div style={{ minWidth: 0 }}>
                  <div
                    style={{
                      fontSize: '12.5px',
                      fontWeight: 600,
                      lineHeight: 1.3,
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px',
                      flexWrap: 'wrap',
                    }}
                  >
                    <span>{page.label}</span>
                    {isCurrent && (
                      <span
                        style={{
                          fontSize: '10px',
                          fontWeight: 700,
                          padding: '1px 6px',
                          borderRadius: '9999px',
                          background: 'color-mix(in oklab, var(--aia-primary) 16%, transparent)',
                          color: 'var(--aia-primary)',
                        }}
                      >
                        Current
                      </span>
                    )}
                  </div>
                  <div
                    style={{
                      fontSize: '11px',
                      color: 'var(--aia-text-muted)',
                      fontFamily: 'var(--aia-font-mono)',
                      marginTop: '1px',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {page.description ? `${page.route} — ${page.description}` : page.route}
                  </div>
                </div>
              </div>
              <ArrowUpRight size={14} style={{ color: 'var(--aia-primary)', flexShrink: 0 }} />
            </button>

            {onGuidePage && (
              <button
                type="button"
                title={`Guide me inside ${page.label}`}
                aria-label={`Guide me inside ${page.label}`}
                data-ai-id={`assistant-guide-page-${page.id}`}
                onClick={() => onGuidePage(page)}
                style={{
                  padding: '9px 10px',
                  borderRadius: '14px',
                  border: '1px solid var(--aia-hairline)',
                  background: 'var(--aia-surface)',
                  color: 'var(--aia-primary)',
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <Navigation size={13} />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
