import React, { useState } from 'react';
import { ChevronDown, ChevronRight, Filter, Folder, Ban, Check } from 'lucide-react';
import { formatByteCount } from '../utils/formatDuration';
import type { HeavyDirectorySegment } from '../utils/folderUpload';
import type {
  DetectedHeavyDirectory,
  SubfolderChecklistGroup,
} from '../utils/folderExclusion';
import { useTranslation } from '../i18n';

export interface FolderExclusionPanelProps {
  heavyPresets: DetectedHeavyDirectory[];
  subfolderGroups: SubfolderChecklistGroup[];
  excludedCount: number;
  excludedBytes: number;
  onTogglePreset: (segment: HeavyDirectorySegment) => void;
  onToggleSubfolder: (group: SubfolderChecklistGroup) => void;
  compact?: boolean;
}

const MAX_VISIBLE_SUBFOLDERS = 12;

export const FolderExclusionPanel: React.FC<FolderExclusionPanelProps> = ({
  heavyPresets,
  subfolderGroups,
  excludedCount,
  excludedBytes,
  onTogglePreset,
  onToggleSubfolder,
  compact = false,
}) => {
  const { t, locale } = useTranslation();
  const [subfoldersExpanded, setSubfoldersExpanded] = useState(
    () => heavyPresets.length > 0 && subfolderGroups.length <= 8,
  );
  const [showAllSubfolders, setShowAllSubfolders] = useState(false);

  if (heavyPresets.length === 0 && subfolderGroups.length === 0) {
    return null;
  }

  const includedSubfolderCount = subfolderGroups.filter((g) => !g.isExcluded).length;
  const visibleSubfolders = showAllSubfolders
    ? subfolderGroups
    : subfolderGroups.slice(0, MAX_VISIBLE_SUBFOLDERS);
  const hiddenSubfolderCount = subfolderGroups.length - visibleSubfolders.length;

  const savingsLabel =
    excludedCount > 0
      ? excludedCount === 1
        ? t('folderExclusion.savingsOne', { size: formatByteCount(excludedBytes) })
        : t('folderExclusion.savingsMany', {
            count: excludedCount.toLocaleString(locale),
            size: formatByteCount(excludedBytes),
          })
      : t('folderExclusion.noneExcluded');

  return (
    <div
      className={`${compact ? 'p-2.5 mb-2.5' : 'p-3 mt-3 mb-2'} rounded-xl space-y-2.5`}
      style={{
        background: 'var(--surface-alt)',
        border: '1px solid var(--border)',
      }}
      data-testid="folder-exclusion-panel"
    >
      {/* Preset exclusion bar */}
      {heavyPresets.length > 0 && (
        <div className="space-y-2" data-testid="folder-exclusion-presets">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0">
              <Filter className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
              <span className="text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>
                {t('folderExclusion.title')}
              </span>
            </div>
            <span
              className="text-[11px] font-medium tabular-nums"
              style={{
                color: excludedCount > 0 ? 'var(--status-warning-text)' : 'var(--text-secondary)',
              }}
              data-testid="folder-exclusion-savings"
            >
              {savingsLabel}
            </span>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {heavyPresets.map((preset) => {
              const countStr = preset.fileCount.toLocaleString(locale);
              const sizeStr = formatByteCount(preset.totalBytes);
              const chipAria = t(
                preset.isExcluded
                  ? 'folderExclusion.presetChipIncludeAria'
                  : 'folderExclusion.presetChipExcludeAria',
                {
                  name: `${preset.segment}/`,
                  count: countStr,
                  size: sizeStr,
                },
              );
              return (
                <button
                  key={preset.segment}
                  type="button"
                  aria-pressed={preset.isExcluded}
                  title={chipAria}
                  onClick={() => onTogglePreset(preset.segment)}
                  data-testid={`exclude-preset-${preset.segment}`}
                  className="apple-press min-h-[28px] px-2.5 py-1 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 border transition-colors"
                  style={
                    preset.isExcluded
                      ? {
                          background: 'rgba(245, 158, 11, 0.12)',
                          borderColor: 'rgba(245, 158, 11, 0.45)',
                          color: 'var(--status-warning-text)',
                        }
                      : {
                          background: 'var(--surface)',
                          borderColor: 'var(--border)',
                          color: 'var(--text-primary)',
                        }
                  }
                >
                  {preset.isExcluded ? (
                    <Ban className="w-3 h-3 shrink-0" aria-hidden="true" />
                  ) : (
                    <Check className="w-3 h-3 shrink-0" style={{ color: 'var(--success)' }} aria-hidden="true" />
                  )}
                  <span className={`font-mono ${preset.isExcluded ? 'line-through' : ''}`}>
                    {preset.segment}/
                  </span>
                  <span className="text-[11px] tabular-nums">
                    · {countStr} · {sizeStr}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Top-level subfolder checklist */}
      {subfolderGroups.length > 0 && (
        <div
          className={heavyPresets.length > 0 ? 'pt-2 border-t' : ''}
          style={heavyPresets.length > 0 ? { borderColor: 'var(--border)' } : undefined}
          data-testid="folder-exclusion-subfolders"
        >
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setSubfoldersExpanded((prev) => !prev)}
              aria-expanded={subfoldersExpanded}
              className="min-h-[28px] inline-flex items-center gap-1.5 text-xs font-semibold rounded-md px-1 -ms-1 transition-colors hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
              style={{ color: 'var(--text-primary)' }}
              data-testid="folder-exclusion-subfolders-toggle"
            >
              {subfoldersExpanded ? (
                <ChevronDown className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-tertiary)' }} aria-hidden="true" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 shrink-0 rtl:rotate-180" style={{ color: 'var(--text-tertiary)' }} aria-hidden="true" />
              )}
              <span>
                {t('folderExclusion.subfoldersToggle', {
                  included: includedSubfolderCount.toLocaleString(locale),
                  total: subfolderGroups.length.toLocaleString(locale),
                })}
              </span>
            </button>

            {heavyPresets.length === 0 && excludedCount > 0 && (
              <span
                className="text-[11px] font-medium tabular-nums"
                style={{ color: 'var(--status-warning-text)' }}
                data-testid="folder-exclusion-savings"
              >
                {savingsLabel}
              </span>
            )}
          </div>

          {subfoldersExpanded && (
            <ul className="mt-1.5 space-y-1 max-h-[140px] overflow-y-auto pe-1">
              {visibleSubfolders.map((group) => {
                const countStr = group.fileCount.toLocaleString(locale);
                const sizeStr = formatByteCount(group.totalBytes);
                return (
                  <li key={group.key}>
                    <label
                      className="min-h-[28px] px-2 py-1 rounded-lg flex items-center justify-between gap-2 cursor-pointer transition-colors hover:bg-black/[0.03] dark:hover:bg-white/[0.04]"
                      style={{
                        background: group.isExcluded ? 'transparent' : 'var(--surface)',
                        border: '1px solid var(--border)',
                      }}
                      data-testid={`subfolder-row-${group.label.replace(/\/$/, '')}`}
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <input
                          type="checkbox"
                          checked={!group.isExcluded}
                          onChange={() => onToggleSubfolder(group)}
                          className="w-3.5 h-3.5 rounded accent-current shrink-0 cursor-pointer"
                          style={{ accentColor: 'var(--accent)' }}
                        />
                        <Folder
                          className="w-3.5 h-3.5 shrink-0"
                          style={{ color: group.heavyPreset ? 'var(--status-warning-text)' : 'var(--accent)' }}
                          aria-hidden="true"
                        />
                        <span
                          className={`text-xs font-mono font-medium truncate ${group.isExcluded ? 'line-through' : ''}`}
                          style={{ color: group.isExcluded ? 'var(--text-secondary)' : 'var(--text-primary)' }}
                        >
                          {group.label}
                        </span>
                        {group.heavyPreset && (
                          <span
                            className="text-[10px] font-semibold px-1.5 py-0.5 rounded-md shrink-0"
                            style={{
                              background: 'rgba(245, 158, 11, 0.14)',
                              color: 'var(--status-warning-text)',
                            }}
                          >
                            {t('folderExclusion.heavyBadge')}
                          </span>
                        )}
                      </span>
                      <span
                        className="text-[11px] tabular-nums shrink-0"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {countStr} · {sizeStr}
                      </span>
                    </label>
                  </li>
                );
              })}
              {hiddenSubfolderCount > 0 && (
                <li className="pt-0.5">
                  <button
                    type="button"
                    onClick={() => setShowAllSubfolders(true)}
                    className="min-h-[26px] text-xs font-medium px-2 py-0.5 rounded-md hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                    style={{ color: 'var(--accent)' }}
                  >
                    {t('stagingQueue.showMore', {
                      count: hiddenSubfolderCount,
                      remaining: hiddenSubfolderCount.toLocaleString(locale),
                    })}
                  </button>
                </li>
              )}
            </ul>
          )}
        </div>
      )}
    </div>
  );
};
