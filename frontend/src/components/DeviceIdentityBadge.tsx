import React from 'react';
import { DeviceOsIcon } from './DeviceOsIcon';
import { useTranslation } from '../i18n';

export interface DeviceIdentityBadgeProps {
  /** Primary display name of the device */
  name: string;
  /** Optional OS string used to render the hardware glyph */
  os?: string;
  /** Optional 4-character uppercase collision tag (without leading #) */
  collisionTag?: string;
  /** Optional test ID for the collision pill (defaults to "peer-collision-tag") */
  collisionTagTestId?: string;
  /** Whether the device is online / active (affects icon and name emphasis) */
  isOnline?: boolean;
  /** Show the OS icon container */
  showIcon?: boolean;
  /** Icon container style: 'box' (row/card), 'compact' (list item), or 'inline' (picker) */
  iconVariant?: 'box' | 'compact' | 'inline';
  /** Optional online/offline status dot on the icon box */
  showStatusDot?: boolean;
  /** Ring color behind the status dot so it blends into its parent surface */
  statusDotRingColor?: string;
  /** Optional secondary text rendered below the name row */
  subtitle?: React.ReactNode;
  /** Optional monospace styling for subtitle (e.g. IP address) */
  subtitleMono?: boolean;
  /** Optional extra inline badges rendered after the collision tag */
  badges?: React.ReactNode;
  /** Optional custom class for the name text */
  nameClassName?: string;
  /** Optional custom class for the root container */
  className?: string;
}

/**
 * Shared device identity badge rendering a consistent OS icon, display name,
 * and deterministic #XXXX collision pill across Room Directory, Connected Devices,
 * Host Approval Drawer, and Remote Tools target pickers.
 */
export const DeviceIdentityBadge: React.FC<DeviceIdentityBadgeProps> = ({
  name,
  os,
  collisionTag,
  collisionTagTestId = 'peer-collision-tag',
  isOnline = true,
  showIcon = true,
  iconVariant = 'compact',
  showStatusDot = false,
  statusDotRingColor,
  subtitle,
  subtitleMono = false,
  badges,
  nameClassName,
  className = '',
}) => {
  const { t } = useTranslation();

  const renderIcon = () => {
    if (!showIcon) return null;

    if (iconVariant === 'inline') {
      return (
        <span
          className="inline-flex items-center justify-center shrink-0"
          style={{ color: isOnline ? 'var(--accent)' : 'var(--text-tertiary)' }}
          aria-hidden="true"
        >
          <DeviceOsIcon os={os || name} className="w-3.5 h-3.5" active={isOnline} />
        </span>
      );
    }

    if (iconVariant === 'box') {
      return (
        <div
          className="relative shrink-0 w-9 h-9 rounded-lg flex items-center justify-center"
          style={{
            background: isOnline ? 'var(--accent-soft)' : 'var(--surface-alt)',
            border: '1px solid var(--border)',
            color: isOnline ? 'var(--accent)' : 'var(--text-tertiary)',
          }}
        >
          <DeviceOsIcon os={os || name} className="w-4 h-4" active={isOnline} />
          {showStatusDot && (
            <span
              aria-hidden="true"
              className={`absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full ring-2 ${
                isOnline ? 'bg-emerald-500' : 'bg-zinc-500'
              }`}
              style={
                statusDotRingColor
                  ? { ['--tw-ring-color' as string]: statusDotRingColor }
                  : undefined
              }
            />
          )}
        </div>
      );
    }

    return (
      <div
        className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0"
        style={{
          background: 'var(--surface)',
          border: '1px solid var(--border)',
          color: isOnline ? 'var(--accent)' : 'var(--text-tertiary)',
        }}
      >
        <DeviceOsIcon os={os || name} className="w-4 h-4" active={isOnline} />
      </div>
    );
  };

  const NameTag = iconVariant === 'inline' ? 'span' : 'p';
  const SubtitleTag = iconVariant === 'inline' ? 'span' : 'p';

  return (
    <div
      className={`flex items-center ${
        iconVariant === 'inline' ? 'gap-2' : iconVariant === 'box' ? 'gap-3' : 'gap-2.5'
      } min-w-0 ${className}`.trim()}
    >
      {renderIcon()}
      <div className="min-w-0 flex-1 text-start">
        <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
          <NameTag
            className={
              nameClassName ||
              'text-xs font-semibold truncate'
            }
            style={{
              color: isOnline ? 'var(--text-primary)' : 'var(--text-secondary)',
            }}
          >
            {name}
          </NameTag>
          {collisionTag && (
            <span
              data-testid={collisionTagTestId}
              className="inline-flex items-center px-1.5 py-0.5 rounded font-mono text-[10px] font-semibold shrink-0"
              style={{
                background: 'var(--surface)',
                color: 'var(--text-secondary)',
                border: '1px solid var(--border)',
              }}
              title={t('roomDirectory.duplicateNameTagTitle', { tag: collisionTag })}
            >
              #{collisionTag}
            </span>
          )}
          {badges}
        </div>
        {subtitle && (
          <SubtitleTag
            className={`text-[11px] truncate mt-0.5 ${subtitleMono ? 'font-mono' : ''}`}
            style={{ color: 'var(--text-secondary)' }}
          >
            {subtitle}
          </SubtitleTag>
        )}
      </div>
    </div>
  );
};
