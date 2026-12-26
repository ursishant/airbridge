import React, { useRef, useState } from 'react';
import { m } from 'framer-motion';
import {
  Bell,
  Check,
  Clock,
  CornerDownLeft,
  FolderKanban,
  Globe,
  Keyboard,
  LayoutGrid,
  Maximize2,
  MessageSquare,
  Minimize2,
  Palette,
  PanelTop,
  RotateCcw,
  Search,
  Sparkles,
  Square,
  SunMoon,
  Trash2,
  Type,
  UserCircle2,
  Vibrate,
  Wind,
  X,
  ALargeSmall,
  Contrast,
} from 'lucide-react';
import { useTranslation, LOCALE_METADATA, getLocaleMetadata } from '../i18n';
import { useTabList } from '../hooks/useTabList';
import { useFocusTransition } from '../hooks/useFocusTransition';
import { SlidingIndicator } from './SlidingIndicator';
import { requestDesktopNotificationPermission } from '../utils/desktopNotifications';
import type { ShowToastOptions, ToastInfo } from '../hooks/useWebSocket';
import {
  ACCENT_PRESETS,
  DEFAULT_APPEARANCE_PREFS,
  PREFERENCE_REGISTRY,
  filterPreferences,
  getPreferenceKeysBySection,
  snapshotPreferencesByDomain,
  type AccentPreset,
  type AppearancePreferences,
  type ChatBubbleStyle,
  type ChatDensity,
  type CornerRadius,
  type FileViewMode,
  type FontFamilyPreset,
  type FontScalePreset,
  type LayoutWidth,
  type PreferenceSection,
  type SurfaceStyle,
  type ThemeMode,
  type UiPreferenceKey,
  type UiPreferences,
} from '../utils/uiPreferences';

export interface HeaderCustomizeTabProps {
  idPrefix: string;
  isDark: boolean;
  uiPrefs: UiPreferences;
  onUpdateUiPrefs: (patch: Partial<UiPreferences>) => void;
  onToggleTheme: () => void;
  onShowToast?: (message: string, type?: ToastInfo['type'], options?: ShowToastOptions) => void;
  islandCard: string;
  islandMuted: string;
  islandText: string;
  islandPillActive: string;
  islandSoftBg: string;
  islandHoverBg: string;
  islandBorder: string;
  tabPanelProps: React.HTMLAttributes<HTMLDivElement>;
}

type CustomizeSection = 'general' | 'style' | 'chat';

const CUSTOMIZE_SECTIONS: readonly CustomizeSection[] = ['general', 'style', 'chat'];

interface SegmentOption<T extends string> {
  value: T;
  label: string;
}

function SettingRow({
  icon,
  label,
  badge,
  borderClass,
  textClass,
  mutedClass,
  children,
}: {
  icon: React.ReactNode;
  label: string;
  badge?: string;
  borderClass: string;
  textClass: string;
  mutedClass: string;
  children: React.ReactNode;
}) {
  return (
    <div className={`flex items-center justify-between gap-2.5 py-2 px-3 border-b last:border-b-0 ${borderClass}`}>
      <div className="flex items-center gap-2 min-w-0">
        <span className={`shrink-0 opacity-75 ${mutedClass}`} aria-hidden="true">
          {icon}
        </span>
        <span className={`text-[12px] font-medium truncate ${textClass}`}>{label}</span>
        {badge && (
          <span
            className={`hidden sm:inline-flex items-center px-1.5 py-0.5 rounded-full text-[9px] font-mono uppercase tracking-wide shrink-0 border ${borderClass} ${mutedClass}`}
          >
            {badge}
          </span>
        )}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function SegmentedRadio<T extends string>({
  name,
  legend,
  value,
  options,
  onChange,
  isDark,
  islandMuted,
  islandSoftBg,
  islandBorder,
  measureKey,
}: {
  name: string;
  legend: string;
  value: T;
  options: Array<SegmentOption<T>>;
  onChange: (next: T) => void;
  isDark: boolean;
  islandMuted: string;
  islandSoftBg: string;
  islandBorder: string;
  measureKey: string;
}) {
  return (
    <fieldset
      className={`relative inline-flex items-center gap-0.5 p-0.5 rounded-full border m-0 min-w-0 ${islandSoftBg} ${islandBorder}`}
    >
      <legend className="sr-only">{legend}</legend>
      <SlidingIndicator
        activeKey={value}
        measureKey={measureKey}
        className="rounded-full bg-[var(--accent)]"
        stiffness={540}
        damping={38}
      />
      {options.map((opt) => {
        const active = value === opt.value;
        return (
          <label
            key={opt.value}
            data-sliding-active={active ? 'true' : undefined}
            className={`relative z-10 cursor-pointer apple-press inline-flex items-center px-2 py-0.5 rounded-full text-[11px] whitespace-nowrap transition-colors has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--focus-ring)] has-[:focus-visible]:outline-offset-2 ${
              active
                ? 'text-[var(--accent-on)] font-semibold'
                : `${islandMuted} ${isDark ? 'hover:text-white' : 'hover:text-[#111827]'} font-medium`
            }`}
          >
            <input
              type="radio"
              className="sr-only"
              name={name}
              value={opt.value}
              checked={active}
              onChange={() => onChange(opt.value)}
            />
            <span className="relative z-10">{opt.label}</span>
          </label>
        );
      })}
    </fieldset>
  );
}

function SwitchRow({
  icon,
  label,
  badge,
  checked,
  onToggle,
  isDark,
  dir,
  borderClass,
  textClass,
  statusLabel,
  mutedClass,
}: {
  icon: React.ReactNode;
  label: string;
  badge?: string;
  checked: boolean;
  onToggle: () => void;
  isDark: boolean;
  dir: 'ltr' | 'rtl';
  borderClass: string;
  textClass: string;
  statusLabel?: string;
  mutedClass: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={onToggle}
      className={`apple-press ab-focus-inset w-full flex items-center justify-between gap-2.5 py-2 px-3 border-b last:border-b-0 text-start transition-colors ${
        isDark ? 'hover:bg-white/[0.035]' : 'hover:bg-black/[0.025]'
      } ${borderClass}`}
    >
      <span className="flex items-center gap-2 min-w-0">
        <span className={`shrink-0 opacity-75 ${mutedClass}`} aria-hidden="true">
          {icon}
        </span>
        <span className={`text-[12px] font-medium truncate ${textClass}`}>{label}</span>
        {badge && (
          <span
            className={`hidden sm:inline-flex items-center px-1.5 py-0.5 rounded-full text-[9px] font-mono uppercase tracking-wide shrink-0 border ${borderClass} ${mutedClass}`}
          >
            {badge}
          </span>
        )}
      </span>
      <span className="inline-flex items-center gap-2 shrink-0">
        {statusLabel && <span className={`text-[10px] font-mono ${mutedClass}`}>{statusLabel}</span>}
        <span
          className={`w-7 h-4 rounded-full p-0.5 flex items-center transition-colors ${
            checked ? '' : isDark ? 'bg-[#71717A]' : 'bg-[#6B7280]'
          }`}
          style={checked ? { background: 'var(--accent)' } : undefined}
          aria-hidden="true"
        >
          <m.span
            initial={false}
            animate={{ x: checked ? (dir === 'rtl' ? -12 : 12) : 0 }}
            transition={{ type: 'spring', stiffness: 560, damping: 32 }}
            className="w-3 h-3 rounded-full block"
            style={{ background: checked ? 'var(--accent-on)' : '#FFFFFF' }}
          />
        </span>
      </span>
    </button>
  );
}

export const HeaderCustomizeTab: React.FC<HeaderCustomizeTabProps> = ({
  idPrefix,
  isDark,
  uiPrefs,
  onUpdateUiPrefs,
  onShowToast,
  islandCard,
  islandMuted,
  islandText,
  islandSoftBg,
  islandHoverBg,
  islandBorder,
  tabPanelProps,
}) => {
  const { t, locale, dir } = useTranslation();
  const activeLocaleMeta = getLocaleMetadata(locale);
  const [section, setSection] = useState<CustomizeSection>('general');
  const [query, setQuery] = useState('');
  const [undoSnapshot, setUndoSnapshot] = useState<AppearancePreferences | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const { scheduleFocus } = useFocusTransition();

  const handleClearSearch = () => {
    setQuery('');
    scheduleFocus(() => searchInputRef.current);
  };

  const applyPreferencePatch = (patch: Partial<UiPreferences>) => {
    setUndoSnapshot(null);
    onUpdateUiPrefs(patch);
  };

  const restoreAppearanceSnapshot = (snapshot: AppearancePreferences) => {
    onUpdateUiPrefs(snapshot);
    setUndoSnapshot(null);
  };

  const handleResetAppearance = () => {
    const snapshot = snapshotPreferencesByDomain(uiPrefs, 'appearance', {
      themeMode: uiPrefs.themeMode ?? (isDark ? 'dark' : 'light'),
    });
    setUndoSnapshot(snapshot);
    onUpdateUiPrefs(DEFAULT_APPEARANCE_PREFS);
    onShowToast?.(t('header.resetAppearanceDone'), 'info', {
      actionLabel: t('common.undo'),
      onAction: () => restoreAppearanceSnapshot(snapshot),
      durationMs: 6000,
    });
  };

  const { getTabListProps, getTabProps, getTabPanelProps } = useTabList<CustomizeSection>({
    tabs: CUSTOMIZE_SECTIONS,
    activeTab: section,
    onChange: setSection,
    labelKey: 'header.displayAndChat',
    panelMode: 'shared',
  });

  const segMeasureKey = `${locale}-${dir}-${section}-${query ? 's' : 't'}`;
  const sharedSegProps = { isDark, islandMuted, islandSoftBg, islandBorder, measureKey: segMeasureKey };
  const chatBubbleStyle = uiPrefs.chatBubbleStyle ?? PREFERENCE_REGISTRY.chatBubbleStyle.defaultValue;
  const chatDensity = uiPrefs.chatDensity ?? PREFERENCE_REGISTRY.chatDensity.defaultValue;
  const showChatTimestamps = uiPrefs.showChatTimestamps ?? PREFERENCE_REGISTRY.showChatTimestamps.defaultValue;
  const showSenderAvatars = uiPrefs.showSenderAvatars ?? PREFERENCE_REGISTRY.showSenderAvatars.defaultValue;
  const isOutlinedPreview = chatBubbleStyle === 'outlined';
  const isCompactPreview = chatDensity === 'compact';
  const activeAccentLabel = t(`accent.${uiPrefs.accentColor || 'blue'}`);

  const sectionMeta: Record<CustomizeSection, { label: string; desc: string; icon: React.ReactNode }> = {
    general: {
      label: t('header.customTabGeneral'),
      desc: t('header.customDescLayout'),
      icon: <LayoutGrid className="w-3 h-3 shrink-0" aria-hidden="true" />,
    },
    style: {
      label: t('header.customTabStyle'),
      desc: t('header.customDescAppearance'),
      icon: <Palette className="w-3 h-3 shrink-0" aria-hidden="true" />,
    },
    chat: {
      label: t('header.customTabChat'),
      desc: t('header.customDescChat'),
      icon: <MessageSquare className="w-3 h-3 shrink-0" aria-hidden="true" />,
    },
  };

  const trimmedQuery = query.trim().toLowerCase();
  const isSearching = trimmedQuery.length > 0;

  const sectionLabelFor = (sec: PreferenceSection): string =>
    sec === 'top' ? t('header.tab.customize') : sectionMeta[sec].label;

  const badgeFor = (sec: PreferenceSection) => (isSearching ? sectionLabelFor(sec) : undefined);

  const renderAccentCard = (asSearchRow: boolean) => {
    const badge = asSearchRow ? badgeFor('top') : undefined;
    return (
      <div
        key="accentColor"
        className={
          asSearchRow
            ? `px-3 py-2 flex items-center justify-between gap-3 border-b last:border-b-0 ${islandBorder}`
            : `rounded-xl border px-3 py-2 flex items-center justify-between gap-3 ${islandCard}`
        }
      >
        <div className="flex items-center gap-2 min-w-0">
          {asSearchRow && (
            <span className={`shrink-0 opacity-75 ${islandMuted}`} aria-hidden="true">
              <Palette className="w-3.5 h-3.5" />
            </span>
          )}
          <span
            id={`${idPrefix}-accent-color-label`}
            className={`${asSearchRow ? 'text-[12px]' : 'text-[11px]'} font-medium shrink-0 ${islandText}`}
          >
            {t('header.accentColor')}
          </span>
          {badge && (
            <span
              className={`hidden sm:inline-flex items-center px-1.5 py-0.5 rounded-full text-[9px] font-mono uppercase tracking-wide shrink-0 border ${islandBorder} ${islandMuted}`}
            >
              {badge}
            </span>
          )}
          <span className={`text-[10px] font-mono truncate hidden sm:inline ${islandMuted}`}>
            {activeAccentLabel}
          </span>
        </div>
        <div
          role="group"
          aria-labelledby={`${idPrefix}-accent-color-label`}
          className="flex flex-wrap items-center justify-end gap-2"
        >
          {(Object.keys(ACCENT_PRESETS) as AccentPreset[]).map((key) => {
            const preset = ACCENT_PRESETS[key];
            const active = uiPrefs.accentColor === key;
            const accentLabel = t(`accent.${key}`);
            return (
              <m.button
                key={key}
                type="button"
                whileTap={{ scale: 0.88 }}
                onClick={() => applyPreferencePatch({ accentColor: key })}
                className="relative w-6 h-6 rounded-full flex items-center justify-center"
                style={{ background: isDark ? preset.darkHex : preset.hex }}
                title={accentLabel}
                aria-label={accentLabel}
                aria-pressed={active}
              >
                {active && (
                  <m.span
                    initial={{ scale: 0.72, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    className={`absolute -inset-0.5 rounded-full border-2 pointer-events-none ${
                      isDark ? 'border-white' : 'border-[#111827]'
                    }`}
                    transition={{ type: 'spring', stiffness: 520, damping: 32 }}
                  />
                )}
                {active && (
                  <Check
                    className="w-3 h-3 relative z-10"
                    style={{ color: isDark ? '#0B0B0E' : '#FFFFFF' }}
                    aria-hidden="true"
                  />
                )}
              </m.button>
            );
          })}
        </div>
      </div>
    );
  };

  const renderLanguageCard = (asSearchRow: boolean) => {
    const badge = asSearchRow ? badgeFor('top') : undefined;
    return (
      <div
        key="language"
        className={
          asSearchRow
            ? `px-3 py-2 space-y-1.5 border-b last:border-b-0 ${islandBorder}`
            : `rounded-xl border px-3 py-2 space-y-1.5 ${islandCard}`
        }
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className={`${asSearchRow ? 'text-[12px]' : 'text-[11px]'} font-medium flex items-center gap-1.5 ${islandText}`}>
              <Globe className={`${asSearchRow ? 'w-3.5 h-3.5' : 'w-3 h-3'} shrink-0 opacity-75`} aria-hidden="true" />
              <span>{t('header.language')}</span>
            </span>
            {badge && (
              <span
                className={`hidden sm:inline-flex items-center px-1.5 py-0.5 rounded-full text-[9px] font-mono uppercase tracking-wide shrink-0 border ${islandBorder} ${islandMuted}`}
              >
                {badge}
              </span>
            )}
          </div>
          <span className={`text-[10px] font-mono truncate ${islandMuted}`}>
            {uiPrefs.language === 'auto'
              ? `${t('header.languageAuto')} · ${activeLocaleMeta.nativeName}`
              : activeLocaleMeta.nativeName}
          </span>
        </div>
        <fieldset className="relative flex flex-wrap items-center gap-1 border-0 p-0 m-0 min-w-0">
          <legend className="sr-only">{t('header.language')}</legend>
          <SlidingIndicator
            activeKey={uiPrefs.language}
            measureKey={`${locale}-${dir}-${asSearchRow ? 's' : 't'}`}
            className="rounded-full bg-[var(--accent)]"
            stiffness={520}
            damping={36}
          />
          <label
            data-sliding-active={uiPrefs.language === 'auto' ? 'true' : undefined}
            className={`relative z-10 cursor-pointer apple-press inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium border transition-colors has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--focus-ring)] has-[:focus-visible]:outline-offset-2 ${
              uiPrefs.language === 'auto'
                ? 'border-transparent text-[var(--accent-on)] font-semibold'
                : `${islandSoftBg} ${islandHoverBg} ${islandBorder} ${islandText}`
            }`}
          >
            <input
              type="radio"
              className="sr-only peer"
              name={`${idPrefix}-language`}
              value="auto"
              checked={uiPrefs.language === 'auto'}
              onChange={() => applyPreferencePatch({ language: 'auto' })}
            />
            <span className="relative z-10">{t('header.languageAuto')}</span>
          </label>
          {LOCALE_METADATA.map((item) => {
            const active = uiPrefs.language === item.code;
            return (
              <label
                key={item.code}
                data-sliding-active={active ? 'true' : undefined}
                className={`relative z-10 cursor-pointer apple-press inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium border transition-colors has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--focus-ring)] has-[:focus-visible]:outline-offset-2 ${
                  active
                    ? 'border-transparent text-[var(--accent-on)] font-semibold'
                    : `${islandSoftBg} ${islandHoverBg} ${islandBorder} ${islandText}`
                }`}
              >
                <input
                  type="radio"
                  className="sr-only peer"
                  name={`${idPrefix}-language`}
                  value={item.code}
                  checked={active}
                  onChange={() => applyPreferencePatch({ language: item.code })}
                />
                <span lang={item.code} dir={item.dir} className="relative z-10 inline-flex items-center gap-1">
                  <span>{item.nativeName}</span>
                  {item.dir === 'rtl' && (
                    <span
                      lang={locale}
                      dir={dir}
                      className={`text-[9px] font-mono uppercase px-1 rounded ${
                        active
                          ? 'bg-black/15 text-[var(--accent-on)]'
                          : isDark
                          ? 'bg-white/10 text-zinc-300'
                          : 'bg-black/[0.08] text-gray-700'
                      }`}
                    >
                      {t('header.languageRtlBadge')}
                    </span>
                  )}
                </span>
              </label>
            );
          })}
        </fieldset>
      </div>
    );
  };

  const preferenceRenderers: Record<UiPreferenceKey, () => React.ReactNode> = {
    accentColor: () => renderAccentCard(true),
    language: () => renderLanguageCard(true),
    compactStage: () => (
      <SettingRow
        key="compactStage"
        icon={<Minimize2 className="w-3.5 h-3.5" />}
        label={t(PREFERENCE_REGISTRY.compactStage.labelKey)}
        badge={badgeFor(PREFERENCE_REGISTRY.compactStage.section)}
        borderClass={islandBorder}
        textClass={islandText}
        mutedClass={islandMuted}
      >
        <SegmentedRadio<'compact' | 'spacious'>
          name={`${idPrefix}-drop-zone`}
          legend={t(PREFERENCE_REGISTRY.compactStage.labelKey)}
          value={uiPrefs.compactStage ? 'compact' : 'spacious'}
          options={[
            { value: 'spacious', label: t('header.dropZoneSpacious') },
            { value: 'compact', label: t('header.dropZoneCompact') },
          ]}
          onChange={(v) => applyPreferencePatch({ compactStage: v === 'compact' })}
          {...sharedSegProps}
        />
      </SettingRow>
    ),
    defaultFileView: () => (
      <SettingRow
        key="defaultFileView"
        icon={<FolderKanban className="w-3.5 h-3.5" />}
        label={t(PREFERENCE_REGISTRY.defaultFileView.labelKey)}
        badge={badgeFor(PREFERENCE_REGISTRY.defaultFileView.section)}
        borderClass={islandBorder}
        textClass={islandText}
        mutedClass={islandMuted}
      >
        <SegmentedRadio<FileViewMode>
          name={`${idPrefix}-default-file-view`}
          legend={t(PREFERENCE_REGISTRY.defaultFileView.labelKey)}
          value={uiPrefs.defaultFileView || PREFERENCE_REGISTRY.defaultFileView.defaultValue}
          options={[
            { value: 'table', label: t('header.vaultViewList') },
            { value: 'grid', label: t('header.vaultViewGrid') },
          ]}
          onChange={(val) => applyPreferencePatch({ defaultFileView: val })}
          {...sharedSegProps}
        />
      </SettingRow>
    ),
    layoutWidth: () => (
      <SettingRow
        key="layoutWidth"
        icon={<Maximize2 className="w-3.5 h-3.5" />}
        label={t(PREFERENCE_REGISTRY.layoutWidth.labelKey)}
        badge={badgeFor(PREFERENCE_REGISTRY.layoutWidth.section)}
        borderClass={islandBorder}
        textClass={islandText}
        mutedClass={islandMuted}
      >
        <SegmentedRadio<LayoutWidth>
          name={`${idPrefix}-layout-width`}
          legend={t(PREFERENCE_REGISTRY.layoutWidth.labelKey)}
          value={uiPrefs.layoutWidth || PREFERENCE_REGISTRY.layoutWidth.defaultValue}
          options={[
            { value: 'normal', label: t('header.layoutNormal') },
            { value: 'wide', label: t('header.layoutWide') },
          ]}
          onChange={(val) => applyPreferencePatch({ layoutWidth: val })}
          {...sharedSegProps}
        />
      </SettingRow>
    ),
    autoClearCompletedTransfers: () => (
      <SwitchRow
        key="autoClearCompletedTransfers"
        icon={<Trash2 className="w-3.5 h-3.5" />}
        label={t('header.autoClearTray')}
        badge={badgeFor(PREFERENCE_REGISTRY.autoClearCompletedTransfers.section)}
        checked={uiPrefs.autoClearCompletedTransfers}
        onToggle={() => applyPreferencePatch({ autoClearCompletedTransfers: !uiPrefs.autoClearCompletedTransfers })}
        isDark={isDark}
        dir={dir}
        borderClass={islandBorder}
        textClass={islandText}
        mutedClass={islandMuted}
      />
    ),
    confettiEnabled: () => (
      <SwitchRow
        key="confettiEnabled"
        icon={<Sparkles className="w-3.5 h-3.5" />}
        label={t(PREFERENCE_REGISTRY.confettiEnabled.labelKey)}
        badge={badgeFor(PREFERENCE_REGISTRY.confettiEnabled.section)}
        checked={uiPrefs.confettiEnabled}
        onToggle={() => applyPreferencePatch({ confettiEnabled: !uiPrefs.confettiEnabled })}
        isDark={isDark}
        dir={dir}
        borderClass={islandBorder}
        textClass={islandText}
        mutedClass={islandMuted}
      />
    ),
    soundEnabled: () => (
      <SwitchRow
        key="soundEnabled"
        icon={<Vibrate className="w-3.5 h-3.5" />}
        label={t(PREFERENCE_REGISTRY.soundEnabled.labelKey)}
        badge={badgeFor(PREFERENCE_REGISTRY.soundEnabled.section)}
        checked={uiPrefs.soundEnabled}
        onToggle={() => applyPreferencePatch({ soundEnabled: !uiPrefs.soundEnabled })}
        isDark={isDark}
        dir={dir}
        borderClass={islandBorder}
        textClass={islandText}
        mutedClass={islandMuted}
      />
    ),
    desktopNotificationsEnabled: () => (
      <SwitchRow
        key="desktopNotificationsEnabled"
        icon={<Bell className="w-3.5 h-3.5" />}
        label={t('header.desktopAlerts')}
        badge={badgeFor(PREFERENCE_REGISTRY.desktopNotificationsEnabled.section)}
        checked={uiPrefs.desktopNotificationsEnabled}
        statusLabel={uiPrefs.desktopNotificationsEnabled ? t('common.on') : t('common.off')}
        onToggle={async () => {
          if (uiPrefs.desktopNotificationsEnabled) {
            applyPreferencePatch({ desktopNotificationsEnabled: false });
            return;
          }
          const permission = await requestDesktopNotificationPermission();
          if (permission === 'granted') {
            applyPreferencePatch({ desktopNotificationsEnabled: true });
          } else if (permission === 'denied') {
            applyPreferencePatch({ desktopNotificationsEnabled: false });
            onShowToast?.(t('header.desktopAlertsBlocked'), 'warning');
          } else if (permission === 'unsupported') {
            applyPreferencePatch({ desktopNotificationsEnabled: false });
            onShowToast?.(t('header.desktopAlertsUnsupported'), 'warning');
          } else {
            applyPreferencePatch({ desktopNotificationsEnabled: false });
            onShowToast?.(t('header.desktopAlertsDenied'), 'info');
          }
        }}
        isDark={isDark}
        dir={dir}
        borderClass={islandBorder}
        textClass={islandText}
        mutedClass={islandMuted}
      />
    ),
    themeMode: () => (
      <SettingRow
        key="themeMode"
        icon={<SunMoon className="w-3.5 h-3.5" />}
        label={t(PREFERENCE_REGISTRY.themeMode.labelKey)}
        badge={badgeFor(PREFERENCE_REGISTRY.themeMode.section)}
        borderClass={islandBorder}
        textClass={islandText}
        mutedClass={islandMuted}
      >
        <SegmentedRadio<ThemeMode>
          name={`${idPrefix}-theme-mode`}
          legend={t('header.themeMode')}
          value={uiPrefs.themeMode || (isDark ? 'dark' : 'light')}
          options={[
            { value: 'light', label: t('header.themeLight') },
            { value: 'dark', label: t('header.themeDark') },
            { value: 'system', label: t('header.themeModeSystem') },
          ]}
          onChange={(val) => applyPreferencePatch({ themeMode: val })}
          {...sharedSegProps}
        />
      </SettingRow>
    ),
    surfaceStyle: () => (
      <SettingRow
        key="surfaceStyle"
        icon={<Contrast className="w-3.5 h-3.5" />}
        label={t(PREFERENCE_REGISTRY.surfaceStyle.labelKey)}
        badge={badgeFor(PREFERENCE_REGISTRY.surfaceStyle.section)}
        borderClass={islandBorder}
        textClass={islandText}
        mutedClass={islandMuted}
      >
        <SegmentedRadio<SurfaceStyle>
          name={`${idPrefix}-surface-style`}
          legend={t(PREFERENCE_REGISTRY.surfaceStyle.labelKey)}
          value={uiPrefs.surfaceStyle || PREFERENCE_REGISTRY.surfaceStyle.defaultValue}
          options={[
            { value: 'default', label: t('header.surfaceDefault') },
            { value: 'soft', label: t('header.surfaceSoft') },
            { value: 'crisp', label: t('header.surfaceCrisp') },
          ]}
          onChange={(val) => applyPreferencePatch({ surfaceStyle: val })}
          {...sharedSegProps}
        />
      </SettingRow>
    ),
    cornerRadius: () => (
      <SettingRow
        key="cornerRadius"
        icon={<Square className="w-3.5 h-3.5" />}
        label={t(PREFERENCE_REGISTRY.cornerRadius.labelKey)}
        badge={badgeFor(PREFERENCE_REGISTRY.cornerRadius.section)}
        borderClass={islandBorder}
        textClass={islandText}
        mutedClass={islandMuted}
      >
        <SegmentedRadio<CornerRadius>
          name={`${idPrefix}-corner-radius`}
          legend={t(PREFERENCE_REGISTRY.cornerRadius.labelKey)}
          value={uiPrefs.cornerRadius || PREFERENCE_REGISTRY.cornerRadius.defaultValue}
          options={[
            { value: 'sharp', label: t('header.radiusSharp') },
            { value: 'default', label: t('header.radiusDefault') },
            { value: 'rounded', label: t('header.radiusRounded') },
          ]}
          onChange={(val) => applyPreferencePatch({ cornerRadius: val })}
          {...sharedSegProps}
        />
      </SettingRow>
    ),
    fontFamily: () => (
      <SettingRow
        key="fontFamily"
        icon={<Type className="w-3.5 h-3.5" />}
        label={t(PREFERENCE_REGISTRY.fontFamily.labelKey)}
        badge={badgeFor(PREFERENCE_REGISTRY.fontFamily.section)}
        borderClass={islandBorder}
        textClass={islandText}
        mutedClass={islandMuted}
      >
        <SegmentedRadio<FontFamilyPreset>
          name={`${idPrefix}-font-family`}
          legend={t(PREFERENCE_REGISTRY.fontFamily.labelKey)}
          value={uiPrefs.fontFamily || PREFERENCE_REGISTRY.fontFamily.defaultValue}
          options={[
            { value: 'sans', label: t('header.fontSatoshi') },
            { value: 'system', label: t('header.fontSystem') },
            { value: 'mono', label: t('header.fontMono') },
          ]}
          onChange={(val) => applyPreferencePatch({ fontFamily: val })}
          {...sharedSegProps}
        />
      </SettingRow>
    ),
    fontScale: () => (
      <SettingRow
        key="fontScale"
        icon={<ALargeSmall className="w-3.5 h-3.5" />}
        label={t(PREFERENCE_REGISTRY.fontScale.labelKey)}
        badge={badgeFor(PREFERENCE_REGISTRY.fontScale.section)}
        borderClass={islandBorder}
        textClass={islandText}
        mutedClass={islandMuted}
      >
        <SegmentedRadio<FontScalePreset>
          name={`${idPrefix}-font-scale`}
          legend={t(PREFERENCE_REGISTRY.fontScale.labelKey)}
          value={uiPrefs.fontScale || PREFERENCE_REGISTRY.fontScale.defaultValue}
          options={[
            { value: 'small', label: t('header.textSizeSmall') },
            { value: 'default', label: t('header.textSizeDefault') },
            { value: 'large', label: t('header.textSizeLarge') },
          ]}
          onChange={(val) => applyPreferencePatch({ fontScale: val })}
          {...sharedSegProps}
        />
      </SettingRow>
    ),
    reducedMotion: () => (
      <SwitchRow
        key="reducedMotion"
        icon={<Wind className="w-3.5 h-3.5" />}
        label={t(PREFERENCE_REGISTRY.reducedMotion.labelKey)}
        badge={badgeFor(PREFERENCE_REGISTRY.reducedMotion.section)}
        checked={Boolean(uiPrefs.reducedMotion)}
        onToggle={() => applyPreferencePatch({ reducedMotion: !uiPrefs.reducedMotion })}
        isDark={isDark}
        dir={dir}
        borderClass={islandBorder}
        textClass={islandText}
        mutedClass={islandMuted}
      />
    ),
    showKeyboardHints: () => (
      <SwitchRow
        key="showKeyboardHints"
        icon={<Keyboard className="w-3.5 h-3.5" />}
        label={t(PREFERENCE_REGISTRY.showKeyboardHints.labelKey)}
        badge={badgeFor(PREFERENCE_REGISTRY.showKeyboardHints.section)}
        checked={uiPrefs.showKeyboardHints !== false}
        onToggle={() => applyPreferencePatch({ showKeyboardHints: !(uiPrefs.showKeyboardHints !== false) })}
        isDark={isDark}
        dir={dir}
        borderClass={islandBorder}
        textClass={islandText}
        mutedClass={islandMuted}
      />
    ),
    compactHeader: () => (
      <SwitchRow
        key="compactHeader"
        icon={<PanelTop className="w-3.5 h-3.5" />}
        label={t(PREFERENCE_REGISTRY.compactHeader.labelKey)}
        badge={badgeFor(PREFERENCE_REGISTRY.compactHeader.section)}
        checked={Boolean(uiPrefs.compactHeader)}
        onToggle={() => applyPreferencePatch({ compactHeader: !uiPrefs.compactHeader })}
        isDark={isDark}
        dir={dir}
        borderClass={islandBorder}
        textClass={islandText}
        mutedClass={islandMuted}
      />
    ),
    chatBubbleStyle: () => (
      <SettingRow
        key="chatBubbleStyle"
        icon={<MessageSquare className="w-3.5 h-3.5" />}
        label={t(PREFERENCE_REGISTRY.chatBubbleStyle.labelKey)}
        badge={badgeFor(PREFERENCE_REGISTRY.chatBubbleStyle.section)}
        borderClass={islandBorder}
        textClass={islandText}
        mutedClass={islandMuted}
      >
        <SegmentedRadio<ChatBubbleStyle>
          name={`${idPrefix}-chat-bubbles`}
          legend={t(PREFERENCE_REGISTRY.chatBubbleStyle.labelKey)}
          value={chatBubbleStyle}
          options={[
            { value: 'soft', label: t('header.chatBubbleSoft') },
            { value: 'outlined', label: t('header.chatBubbleOutlined') },
          ]}
          onChange={(val) => applyPreferencePatch({ chatBubbleStyle: val })}
          {...sharedSegProps}
        />
      </SettingRow>
    ),
    chatDensity: () => (
      <SettingRow
        key="chatDensity"
        icon={<Minimize2 className="w-3.5 h-3.5" />}
        label={t(PREFERENCE_REGISTRY.chatDensity.labelKey)}
        badge={badgeFor(PREFERENCE_REGISTRY.chatDensity.section)}
        borderClass={islandBorder}
        textClass={islandText}
        mutedClass={islandMuted}
      >
        <SegmentedRadio<ChatDensity>
          name={`${idPrefix}-chat-density`}
          legend={t(PREFERENCE_REGISTRY.chatDensity.labelKey)}
          value={chatDensity}
          options={[
            { value: 'comfortable', label: t('header.chatDensityComfortable') },
            { value: 'compact', label: t('header.chatDensityCompact') },
          ]}
          onChange={(val) => applyPreferencePatch({ chatDensity: val })}
          {...sharedSegProps}
        />
      </SettingRow>
    ),
    sendWithCtrlEnter: () => (
      <SettingRow
        key="sendWithCtrlEnter"
        icon={<CornerDownLeft className="w-3.5 h-3.5" />}
        label={t(PREFERENCE_REGISTRY.sendWithCtrlEnter.labelKey)}
        badge={badgeFor(PREFERENCE_REGISTRY.sendWithCtrlEnter.section)}
        borderClass={islandBorder}
        textClass={islandText}
        mutedClass={islandMuted}
      >
        <SegmentedRadio<'enter' | 'mod'>
          name={`${idPrefix}-send-shortcut`}
          legend={t(PREFERENCE_REGISTRY.sendWithCtrlEnter.labelKey)}
          value={uiPrefs.sendWithCtrlEnter ? 'mod' : 'enter'}
          options={[
            { value: 'enter', label: t('header.sendShortcutEnter') },
            { value: 'mod', label: t('header.sendShortcutModEnter') },
          ]}
          onChange={(v) => applyPreferencePatch({ sendWithCtrlEnter: v === 'mod' })}
          {...sharedSegProps}
        />
      </SettingRow>
    ),
    showChatTimestamps: () => (
      <SwitchRow
        key="showChatTimestamps"
        icon={<Clock className="w-3.5 h-3.5" />}
        label={t(PREFERENCE_REGISTRY.showChatTimestamps.labelKey)}
        badge={badgeFor(PREFERENCE_REGISTRY.showChatTimestamps.section)}
        checked={showChatTimestamps}
        onToggle={() => applyPreferencePatch({ showChatTimestamps: !showChatTimestamps })}
        isDark={isDark}
        dir={dir}
        borderClass={islandBorder}
        textClass={islandText}
        mutedClass={islandMuted}
      />
    ),
    showSenderAvatars: () => (
      <SwitchRow
        key="showSenderAvatars"
        icon={<UserCircle2 className="w-3.5 h-3.5" />}
        label={t(PREFERENCE_REGISTRY.showSenderAvatars.labelKey)}
        badge={badgeFor(PREFERENCE_REGISTRY.showSenderAvatars.section)}
        checked={showSenderAvatars}
        onToggle={() => applyPreferencePatch({ showSenderAvatars: !showSenderAvatars })}
        isDark={isDark}
        dir={dir}
        borderClass={islandBorder}
        textClass={islandText}
        mutedClass={islandMuted}
      />
    ),
  };

  const filteredPreferenceKeys = isSearching
    ? filterPreferences(query, (labelKey) => t(labelKey), sectionLabelFor)
    : [];

  const activeSectionKeys = getPreferenceKeysBySection(section);

  return (
    <m.div
      {...(tabPanelProps as Record<string, unknown>)}
      key="island-tab-customize"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.14, ease: 'easeOut' }}
      className="space-y-2"
    >
      {/* Top-pinned Accent Color (must remain directly before Language fieldset when not searching) */}
      {!isSearching && (
        <>
          {renderAccentCard(false)}
          {renderLanguageCard(false)}
        </>
      )}

      {/* Live Search Box + Clear */}
      <div className="relative flex items-center">
        <Search
          className={`w-3.5 h-3.5 absolute start-3 pointer-events-none ${islandMuted}`}
          aria-hidden="true"
        />
        <input
          ref={searchInputRef}
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('header.searchSettings')}
          aria-label={t('header.searchSettings')}
          className={`w-full h-8 ps-8 pe-8 rounded-xl border text-[12px] transition-colors focus-visible:border-[var(--focus-ring)] ${
            isDark
              ? 'bg-white/[0.04] border-[#7E7E8A] text-white placeholder-zinc-400'
              : 'bg-black/[0.025] border-[#6B7280] text-[#111827] placeholder-[#59606D]'
          }`}
        />
        {query && (
          <button
            type="button"
            onClick={handleClearSearch}
            aria-label={t('header.clearSearch')}
            className={`apple-press ab-target-min absolute end-1 w-6 h-6 rounded-lg flex items-center justify-center ${islandHoverBg} ${islandMuted}`}
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
        data-testid="customize-search-status"
      >
        {isSearching
          ? filteredPreferenceKeys.length > 0
            ? t('fileTransfer.itemsCount', { count: filteredPreferenceKeys.length })
            : t('header.noSettingsFound')
          : ''}
      </div>

      {/* Clear Section Switcher + Reset */}
      {!isSearching && (
        <div className="flex items-center justify-between gap-2">
          <div
            {...getTabListProps()}
            className={`relative inline-flex items-center gap-0.5 p-0.5 rounded-full border ${islandSoftBg} ${islandBorder}`}
          >
            <SlidingIndicator
              activeKey={section}
              measureKey={`${locale}-${dir}`}
              className="rounded-full bg-[var(--accent)]"
              stiffness={520}
              damping={36}
            />
            {CUSTOMIZE_SECTIONS.map((key) => {
              const active = section === key;
              return (
                <button
                  key={key}
                  {...getTabProps(key)}
                  data-sliding-active={active ? 'true' : undefined}
                  className={`apple-press ab-focus-inset relative z-10 inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1 rounded-full text-[11px] transition-colors ${
                    active ? 'text-[var(--accent-on)] font-semibold' : `${islandMuted} font-medium`
                  }`}
                >
                  {sectionMeta[key].icon}
                  <span>{sectionMeta[key].label}</span>
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={handleResetAppearance}
            className={`apple-press ab-target-min inline-flex items-center gap-1 px-2 py-1 rounded-full text-[11px] font-medium transition-colors ${islandHoverBg} ${islandMuted}`}
            title={t('header.resetAppearance')}
          >
            <RotateCcw className="w-3 h-3 shrink-0" aria-hidden="true" />
            <span className="hidden sm:inline">{t('header.resetAppearance')}</span>
          </button>
        </div>
      )}

      {/* Non-blocking inline recovery banner after appearance reset */}
      {!isSearching && undoSnapshot && (
        <div
          data-testid="reset-appearance-undo-banner"
          className={`rounded-xl border px-3 py-2 flex items-center justify-between gap-2.5 ${islandCard}`}
        >
          <span className={`text-[11px] leading-snug ${islandMuted}`}>
            {t('header.resetAppearanceScopeNote')}
          </span>
          <button
            type="button"
            onClick={() => restoreAppearanceSnapshot(undoSnapshot)}
            className={`apple-press ab-target-min shrink-0 px-2 py-0.5 rounded-lg text-[11px] font-semibold transition-colors ${islandHoverBg}`}
            style={{ color: 'var(--accent)' }}
          >
            {t('common.undo')}
          </button>
        </div>
      )}

      {/* Active Section Card or Live Search Results */}
      {isSearching ? (
        <m.div
          key="customize-search-results"
          initial={{ opacity: 0, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.14, ease: 'easeOut' }}
          className={`rounded-xl border overflow-hidden ${islandCard}`}
        >
          {filteredPreferenceKeys.length > 0 ? (
            filteredPreferenceKeys.map((key) => preferenceRenderers[key]())
          ) : (
            <div className="py-6 px-4 text-center space-y-2">
              <p className={`text-[12px] font-medium ${islandMuted}`}>
                {t('header.noSettingsFound')}
              </p>
              <button
                type="button"
                onClick={handleClearSearch}
                className="apple-press ab-btn ab-btn-primary h-7 px-3 text-[11px]"
              >
                {t('header.clearSearch')}
              </button>
            </div>
          )}
        </m.div>
      ) : (
        <m.div
          {...getTabPanelProps()}
          key={`customize-section-${section}`}
          initial={{ opacity: 0, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.14, ease: 'easeOut' }}
          className={`rounded-xl border overflow-hidden ${islandCard}`}
        >
          {/* Compact section hint so users immediately know what lives here */}
          <div className={`px-3 py-1.5 border-b flex items-center justify-between gap-2 ${islandBorder}`}>
            <span className={`text-[11px] truncate ${islandMuted}`}>
              {sectionMeta[section].desc}
            </span>
            <span className={`text-[10px] font-mono shrink-0 ${islandMuted}`}>
              {activeSectionKeys.length}
            </span>
          </div>

          {section === 'style' ? (
            <div role="group" aria-label={t('header.appearanceStyle')}>
              {activeSectionKeys.map((key) => preferenceRenderers[key]())}
            </div>
          ) : section === 'chat' ? (
            <>
              <div
                data-testid="chat-live-preview"
                data-bubble-style={chatBubbleStyle}
                data-density={chatDensity}
                data-timestamps={String(showChatTimestamps)}
                data-avatars={String(showSenderAvatars)}
                className={`px-3 py-2 flex items-center justify-between gap-3 border-b ${islandBorder}`}
                aria-hidden="true"
              >
                <span className={`text-[11px] font-medium shrink-0 ${islandMuted}`}>
                  {t('header.livePreview')}
                </span>
                <div
                  className={`flex-1 max-w-[230px] rounded-xl border ${islandSoftBg} ${islandBorder} ${
                    isCompactPreview ? 'px-2 py-1.5 space-y-1' : 'px-2.5 py-2 space-y-1.5'
                  }`}
                >
                  <div className="flex items-center gap-1.5">
                    {showSenderAvatars && (
                      <span
                        data-testid="chat-preview-avatar"
                        className={`shrink-0 rounded-full inline-flex items-center justify-center font-semibold ${
                          isCompactPreview ? 'w-4 h-4 text-[9px]' : 'w-5 h-5 text-[10px]'
                        }`}
                        style={{
                          background: 'var(--accent-soft)',
                          color: 'var(--accent)',
                          border: '1px solid var(--border)',
                        }}
                      >
                        A
                      </span>
                    )}
                    <span
                      data-testid="chat-preview-bubble-incoming"
                      className={`inline-flex items-baseline gap-1.5 rounded-2xl rounded-es-sm ${
                        isCompactPreview ? 'px-2 py-0.5 text-[10px]' : 'px-2.5 py-1 text-[11px]'
                      }`}
                      style={{
                        background: isOutlinedPreview ? 'transparent' : 'var(--surface)',
                        border: `1px solid ${isOutlinedPreview ? 'var(--border-hover)' : 'var(--border)'}`,
                        color: 'var(--text-primary)',
                      }}
                    >
                      <span>{t('chat.starterHello')}</span>
                      {showChatTimestamps && (
                        <span data-testid="chat-preview-timestamp" className={`text-[9px] font-mono ${islandMuted}`}>
                          10:42
                        </span>
                      )}
                    </span>
                  </div>
                  <div className="flex items-center justify-end">
                    <span
                      data-testid="chat-preview-bubble-outgoing"
                      className={`inline-flex items-baseline gap-1.5 rounded-2xl rounded-ee-sm ${
                        isCompactPreview ? 'px-2 py-0.5 text-[10px]' : 'px-2.5 py-1 text-[11px]'
                      }`}
                      style={{
                        background: isOutlinedPreview ? 'transparent' : 'var(--surface-alt)',
                        border: '1px solid var(--border-hover)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      <span>OK</span>
                      {showChatTimestamps && (
                        <span data-testid="chat-preview-timestamp" className={`text-[9px] font-mono ${islandMuted}`}>
                          10:43
                        </span>
                      )}
                    </span>
                  </div>
                </div>
              </div>
              {activeSectionKeys.map((key) => preferenceRenderers[key]())}
            </>
          ) : (
            activeSectionKeys.map((key) => preferenceRenderers[key]())
          )}
        </m.div>
      )}
    </m.div>
  );
};
