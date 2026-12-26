import type { LanguagePreference, TranslationKey } from '../i18n/types.ts';

export type TabType = 'files' | 'clipboard' | 'chat' | 'tools';
export type AccentPreset = 'blue' | 'indigo' | 'teal' | 'emerald' | 'violet' | 'amber' | 'rose' | 'slate';
export type ThemeMode = 'dark' | 'light' | 'system';
export type SurfaceStyle = 'default' | 'soft' | 'crisp';
export type CornerRadius = 'sharp' | 'default' | 'rounded';
export type FontFamilyPreset = 'sans' | 'system' | 'mono';
export type LayoutWidth = 'normal' | 'wide';
export type FileViewMode = 'table' | 'grid';
export type ChatBubbleStyle = 'soft' | 'outlined';
export type FontScalePreset = 'small' | 'default' | 'large';
export type ChatDensity = 'comfortable' | 'compact';

export type PreferenceDomain = 'appearance' | 'behavior' | 'locale' | 'permissions';
export type PreferenceSection = 'top' | 'general' | 'style' | 'chat';

export interface UiPreferences {
  accentColor: AccentPreset;
  confettiEnabled: boolean;
  soundEnabled: boolean;
  compactStage: boolean;
  language: LanguagePreference;
  desktopNotificationsEnabled: boolean;
  autoClearCompletedTransfers: boolean;
  themeMode?: ThemeMode;
  surfaceStyle?: SurfaceStyle;
  cornerRadius?: CornerRadius;
  fontFamily?: FontFamilyPreset;
  layoutWidth?: LayoutWidth;
  defaultFileView?: FileViewMode;
  chatBubbleStyle?: ChatBubbleStyle;
  showSenderAvatars?: boolean;
  showKeyboardHints?: boolean;
  compactHeader?: boolean;
  fontScale?: FontScalePreset;
  chatDensity?: ChatDensity;
  showChatTimestamps?: boolean;
  reducedMotion?: boolean;
  sendWithCtrlEnter?: boolean;
}

export type UiPreferenceKey = keyof UiPreferences;

export interface PreferenceRegistryEntry<K extends UiPreferenceKey = UiPreferenceKey> {
  readonly domain: PreferenceDomain;
  readonly section: PreferenceSection;
  readonly defaultValue: NonNullable<UiPreferences[K]>;
  readonly labelKey: TranslationKey;
  readonly keywords: string;
}

export type PreferenceRegistry = {
  readonly [K in UiPreferenceKey]-?: PreferenceRegistryEntry<K>;
};

export const PREFERENCE_REGISTRY = {
  accentColor: {
    domain: 'appearance',
    section: 'top',
    defaultValue: 'blue',
    labelKey: 'header.accentColor',
    keywords: 'accent color theme swatch palette primary blue indigo teal emerald violet amber rose slate graphite',
  },
  language: {
    domain: 'locale',
    section: 'top',
    defaultValue: 'auto',
    labelKey: 'header.language',
    keywords: 'language locale translate rtl english spanish french german chinese japanese hindi arabic auto',
  },
  compactStage: {
    domain: 'behavior',
    section: 'general',
    defaultValue: false,
    labelKey: 'header.dropZone',
    keywords: 'drop zone upload stage compact spacious size area height',
  },
  defaultFileView: {
    domain: 'behavior',
    section: 'general',
    defaultValue: 'table',
    labelKey: 'header.defaultVaultView',
    keywords: 'vault files default view list table grid cards layout',
  },
  layoutWidth: {
    domain: 'appearance',
    section: 'general',
    defaultValue: 'normal',
    labelKey: 'header.layoutWidth',
    keywords: 'layout width wide normal container screen size full',
  },
  autoClearCompletedTransfers: {
    domain: 'behavior',
    section: 'general',
    defaultValue: false,
    labelKey: 'header.autoClearTray',
    keywords: 'auto clear tray completed transfers history clean',
  },
  confettiEnabled: {
    domain: 'behavior',
    section: 'general',
    defaultValue: true,
    labelKey: 'header.confetti',
    keywords: 'confetti celebration animation party transfer done',
  },
  soundEnabled: {
    domain: 'behavior',
    section: 'general',
    defaultValue: true,
    labelKey: 'header.alertVibration',
    keywords: 'sound alert vibration haptic feedback audio chime bell',
  },
  desktopNotificationsEnabled: {
    domain: 'permissions',
    section: 'general',
    defaultValue: false,
    labelKey: 'header.desktopAlerts',
    keywords: 'desktop alerts notifications popup browser os permission',
  },
  themeMode: {
    domain: 'appearance',
    section: 'style',
    defaultValue: 'dark',
    labelKey: 'header.theme',
    keywords: 'theme light dark system auto color mode appearance',
  },
  surfaceStyle: {
    domain: 'appearance',
    section: 'style',
    defaultValue: 'default',
    labelKey: 'header.surfaceStyle',
    keywords: 'surface contrast oled crisp soft default background black',
  },
  cornerRadius: {
    domain: 'appearance',
    section: 'style',
    defaultValue: 'default',
    labelKey: 'header.cornerRadius',
    keywords: 'corner radius sharp default rounded pill border box',
  },
  fontFamily: {
    domain: 'appearance',
    section: 'style',
    defaultValue: 'sans',
    labelKey: 'header.fontStyle',
    keywords: 'font family satoshi system mono monospace typography typeface',
  },
  fontScale: {
    domain: 'appearance',
    section: 'style',
    defaultValue: 'default',
    labelKey: 'header.textSize',
    keywords: 'text size font scale small default large zoom readable',
  },
  reducedMotion: {
    domain: 'appearance',
    section: 'style',
    defaultValue: false,
    labelKey: 'header.reduceMotion',
    keywords: 'reduce motion animation speed accessibility disable calm',
  },
  showKeyboardHints: {
    domain: 'appearance',
    section: 'style',
    defaultValue: true,
    labelKey: 'header.shortcutHints',
    keywords: 'shortcut keyboard hints keybind cmd k palette',
  },
  compactHeader: {
    domain: 'appearance',
    section: 'style',
    defaultValue: false,
    labelKey: 'header.compactHeader',
    keywords: 'compact header nav bar icons only slim top',
  },
  chatBubbleStyle: {
    domain: 'appearance',
    section: 'chat',
    defaultValue: 'soft',
    labelKey: 'header.chatBubbleStyle',
    keywords: 'chat bubbles soft outlined border style message look',
  },
  chatDensity: {
    domain: 'appearance',
    section: 'chat',
    defaultValue: 'comfortable',
    labelKey: 'header.chatDensity',
    keywords: 'chat density spacing comfortable compact tight room',
  },
  sendWithCtrlEnter: {
    domain: 'behavior',
    section: 'chat',
    defaultValue: false,
    labelKey: 'header.sendShortcut',
    keywords: 'send key shortcut enter ctrl cmd newline message',
  },
  showChatTimestamps: {
    domain: 'appearance',
    section: 'chat',
    defaultValue: true,
    labelKey: 'header.chatTimestamps',
    keywords: 'chat timestamps time clock date message',
  },
  showSenderAvatars: {
    domain: 'appearance',
    section: 'chat',
    defaultValue: true,
    labelKey: 'header.chatAvatars',
    keywords: 'chat avatars icon sender profile photo peer',
  },
} as const satisfies PreferenceRegistry;

export type PreferenceKeyByDomain<D extends PreferenceDomain> = {
  [K in UiPreferenceKey]: (typeof PREFERENCE_REGISTRY)[K]['domain'] extends D ? K : never;
}[UiPreferenceKey];

export type DomainPreferences<D extends PreferenceDomain> = {
  [K in PreferenceKeyByDomain<D>]-?: NonNullable<UiPreferences[K]>;
};

export type AppearancePreferences = DomainPreferences<'appearance'>;

export const PREFERENCE_KEYS: readonly UiPreferenceKey[] = /*#__PURE__*/ (
  Object.keys(PREFERENCE_REGISTRY) as UiPreferenceKey[]
);

export function getPreferenceKeysByDomain<D extends PreferenceDomain>(
  domain: D
): Array<PreferenceKeyByDomain<D>> {
  return PREFERENCE_KEYS.filter(
    (key): key is PreferenceKeyByDomain<D> => PREFERENCE_REGISTRY[key].domain === domain
  );
}

export function getPreferenceKeysBySection(section: PreferenceSection): UiPreferenceKey[] {
  return PREFERENCE_KEYS.filter((key) => PREFERENCE_REGISTRY[key].section === section);
}

export function getDefaultsByDomain<D extends PreferenceDomain>(domain: D): DomainPreferences<D> {
  const result: Partial<UiPreferences> = {};
  for (const key of getPreferenceKeysByDomain(domain)) {
    (result as Record<UiPreferenceKey, unknown>)[key] = PREFERENCE_REGISTRY[key].defaultValue;
  }
  return result as DomainPreferences<D>;
}

export function snapshotPreferencesByDomain<D extends PreferenceDomain>(
  prefs: UiPreferences,
  domain: D,
  overrides?: Partial<UiPreferences>
): DomainPreferences<D> {
  const snapshot: Partial<UiPreferences> = {};
  for (const key of getPreferenceKeysByDomain(domain)) {
    const overrideValue = overrides?.[key];
    const currentValue = overrideValue !== undefined ? overrideValue : prefs[key];
    (snapshot as Record<UiPreferenceKey, unknown>)[key] =
      currentValue !== undefined ? currentValue : PREFERENCE_REGISTRY[key].defaultValue;
  }
  return snapshot as DomainPreferences<D>;
}

export function filterPreferences(
  query: string,
  resolveLabel: (labelKey: TranslationKey) => string,
  resolveSectionLabel: (section: PreferenceSection) => string
): UiPreferenceKey[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [];
  return PREFERENCE_KEYS.filter((key) => {
    const entry = PREFERENCE_REGISTRY[key];
    const haystack = `${resolveLabel(entry.labelKey)} ${entry.keywords} ${resolveSectionLabel(entry.section)}`.toLowerCase();
    return haystack.includes(trimmed);
  });
}

export const FONT_SCALE_VALUES: Record<FontScalePreset, string> = {
  small: '93.75%',
  default: '',
  large: '106.25%',
};

export const DEFAULT_APPEARANCE_PREFS: AppearancePreferences = /*#__PURE__*/ getDefaultsByDomain('appearance');

export const ACCENT_PRESETS: Record<
  AccentPreset,
  { label: string; hex: string; hoverHex: string; darkHex: string; darkHoverHex: string; soft: string }
> = {
  blue: {
    label: 'Sky Blue',
    hex: '#1D4ED8',
    hoverHex: '#1E40AF',
    darkHex: '#60A5FA',
    darkHoverHex: '#93C5FD',
    soft: 'rgba(59, 130, 246, 0.12)',
  },
  indigo: {
    label: 'Indigo',
    hex: '#4338CA',
    hoverHex: '#3730A3',
    darkHex: '#818CF8',
    darkHoverHex: '#A5B4FC',
    soft: 'rgba(99, 102, 241, 0.12)',
  },
  teal: {
    label: 'Teal',
    hex: '#0F766E',
    hoverHex: '#115E59',
    darkHex: '#2DD4BF',
    darkHoverHex: '#5EEAD4',
    soft: 'rgba(20, 184, 166, 0.12)',
  },
  emerald: {
    label: 'Emerald',
    hex: '#047857',
    hoverHex: '#065F46',
    darkHex: '#34D399',
    darkHoverHex: '#6EE7B7',
    soft: 'rgba(16, 185, 129, 0.12)',
  },
  violet: {
    label: 'Violet',
    hex: '#6D28D9',
    hoverHex: '#5B21B6',
    darkHex: '#A78BFA',
    darkHoverHex: '#C4B5FD',
    soft: 'rgba(139, 92, 246, 0.12)',
  },
  amber: {
    label: 'Amber',
    hex: '#92400E',
    hoverHex: '#78350F',
    darkHex: '#FBBF24',
    darkHoverHex: '#FCD34D',
    soft: 'rgba(245, 158, 11, 0.12)',
  },
  rose: {
    label: 'Rose',
    hex: '#BE123C',
    hoverHex: '#9F1239',
    darkHex: '#FB7185',
    darkHoverHex: '#FDA4AF',
    soft: 'rgba(244, 63, 94, 0.12)',
  },
  slate: {
    label: 'Graphite',
    hex: '#3F3F46',
    hoverHex: '#27272A',
    darkHex: '#D4D4D8',
    darkHoverHex: '#E4E4E7',
    soft: 'rgba(113, 113, 122, 0.12)',
  },
};
