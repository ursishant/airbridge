import React, { useState, useId, useCallback, useEffect } from 'react';
import { m, AnimatePresence, useReducedMotion } from 'framer-motion';
import {
  X,
  Smartphone,
  Laptop,
  Cable,
  Download,
  Plane,
  Radio,
  Check,
  ExternalLink,
} from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { SlidingIndicator } from './SlidingIndicator';
import { useTabList } from '../hooks/useTabList';
import { useTranslation, type TranslationKey } from '../i18n';
import {
  DESKTOP_OS_OPTIONS,
  MOBILE_OS_OPTIONS,
  countCompletedSteps,
  getDesktopStepKeys,
  getHotspotStepKeys,
  getMobilePwaStepKeys,
  getUsbStepKeys,
  isStandaloneDisplayMode,
  loadOnTheGoState,
  resetStepKeys,
  saveOnTheGoState,
  type DesktopOs,
  type MobileOs,
  type OnTheGoPersistedState,
} from '../utils/onTheGoState';

export type OnTheGoTab = 'install' | 'hotspot' | 'usb';
const ON_THE_GO_TABS: readonly OnTheGoTab[] = ['install', 'hotspot', 'usb'];
const RELEASES_LATEST_URL = 'https://github.com/ursishant/airbridge/releases/latest';
const EASE_OUT_EXPO: [number, number, number, number] = [0.22, 1, 0.36, 1];

const DESKTOP_LABELS: Record<DesktopOs, string> = {
  macos: 'macOS',
  windows: 'Windows',
  linux: 'Linux',
};

const DESKTOP_DEVICE_LABELS: Record<DesktopOs, string> = {
  macos: 'Mac',
  windows: 'Windows PC',
  linux: 'Linux PC',
};

const MOBILE_LABELS: Record<MobileOs, string> = {
  android: 'Android',
  ios: 'iOS',
};

const DESKTOP_HEADING_KEYS: Record<DesktopOs, TranslationKey> = {
  macos: 'onTheGo.desktopHeadingMacos',
  windows: 'onTheGo.desktopHeadingWindows',
  linux: 'onTheGo.desktopHeadingLinux',
};

const DESKTOP_STEP1_KEYS: Record<DesktopOs, TranslationKey> = {
  macos: 'onTheGo.desktopMacosStep1',
  windows: 'onTheGo.desktopWindowsStep1',
  linux: 'onTheGo.desktopLinuxStep1',
};

const DESKTOP_STEP2_KEYS: Record<DesktopOs, TranslationKey> = {
  macos: 'onTheGo.desktopMacosStep2',
  windows: 'onTheGo.desktopWindowsStep2',
  linux: 'onTheGo.desktopLinuxStep2',
};

const USB_ANDROID_STEP3_KEYS: Record<DesktopOs, TranslationKey> = {
  macos: 'onTheGo.usbAndroidStep3Macos',
  windows: 'onTheGo.usbAndroidStep3Windows',
  linux: 'onTheGo.usbAndroidStep3Linux',
};

const USB_IOS_STEP3_KEYS: Record<DesktopOs, TranslationKey> = {
  macos: 'onTheGo.usbIosStep3Macos',
  windows: 'onTheGo.usbIosStep3Windows',
  linux: 'onTheGo.usbIosStep3Linux',
};

interface OnTheGoModalProps {
  isOpen: boolean;
  onClose: () => void;
  deferredPrompt: any;
  onInstallPwa: () => void;
  initialTab?: OnTheGoTab;
}

interface CheckableStepProps {
  stepKey: string;
  number: number;
  checked: boolean;
  onToggle: (key: string) => void;
  accentClass: string;
  shouldReduceMotion: boolean;
  children: React.ReactNode;
}

const CheckableStep: React.FC<CheckableStepProps> = ({
  stepKey,
  number,
  checked,
  onToggle,
  accentClass,
  shouldReduceMotion,
  children,
}) => (
  <button
    type="button"
    onClick={() => onToggle(stepKey)}
    aria-pressed={checked}
    className="group w-full min-h-[28px] text-start flex items-start gap-2.5 px-2 py-1.5 -mx-2 rounded-lg transition-colors duration-150 hover:bg-black/[0.03] dark:hover:bg-white/[0.05] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3] focus-visible:ring-offset-1 focus-visible:ring-offset-white dark:focus-visible:ring-offset-[#181A22]"
  >
    <span
      className={`mt-[1px] w-4 h-4 rounded-full shrink-0 flex items-center justify-center text-[10px] font-bold transition-colors duration-200 ${
        checked
          ? accentClass
          : 'bg-black/[0.06] dark:bg-white/[0.1] text-[#0F1115] dark:text-[#F3F4F6] group-hover:bg-black/[0.12] dark:group-hover:bg-white/[0.16]'
      }`}
    >
      <AnimatePresence mode="wait" initial={false}>
        {checked ? (
          <m.span
            key="check"
            initial={shouldReduceMotion ? { opacity: 0 } : { opacity: 0, scale: 0.4, rotate: -20 }}
            animate={shouldReduceMotion ? { opacity: 1 } : { opacity: 1, scale: 1, rotate: 0 }}
            exit={{ opacity: 0, scale: 0.6 }}
            transition={{ type: 'spring', stiffness: 520, damping: 28 }}
            className="inline-flex"
          >
            <Check className="w-2.5 h-2.5 stroke-[3]" aria-hidden="true" />
          </m.span>
        ) : (
          <m.span
            key="num"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.12 }}
          >
            {number}
          </m.span>
        )}
      </AnimatePresence>
    </span>
    <span
      className={`flex-1 leading-relaxed transition-opacity duration-200 ${
        checked ? 'opacity-65 line-through' : 'opacity-100'
      }`}
    >
      {children}
    </span>
  </button>
);

interface PlatformSelectorProps<T extends string> {
  options: readonly T[];
  labels: Record<T, string>;
  value: T;
  onChange: (next: T) => void;
  ariaLabel: string;
}

function PlatformSelector<T extends string>({
  options,
  labels,
  value,
  onChange,
  ariaLabel,
}: PlatformSelectorProps<T>) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className="inline-flex items-center p-0.5 rounded-full bg-black/[0.06] dark:bg-white/[0.08] border border-black/[0.06] dark:border-white/[0.1]"
    >
      {options.map((option) => {
        const active = value === option;
        return (
          <button
            key={option}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(option)}
            className={`min-h-[26px] px-2.5 py-0.5 rounded-full text-[11px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3] ${
              active
                ? 'bg-white dark:bg-[#272B36] text-[#0F1115] dark:text-[#F3F4F6] shadow-sm'
                : 'text-[#374151] dark:text-[#CBD5E1] hover:text-[#0F1115] dark:hover:text-white'
            }`}
          >
            {labels[option]}
          </button>
        );
      })}
    </div>
  );
}

interface CardProgressRowProps {
  completed: number;
  total: number;
  progressLabel: string;
  resetLabel: string;
  resetAriaLabel: string;
  onReset: () => void;
}

const CardProgressRow: React.FC<CardProgressRowProps> = ({
  completed,
  total,
  progressLabel,
  resetLabel,
  resetAriaLabel,
  onReset,
}) => {
  if (completed <= 0 || total <= 0) return null;
  return (
    <div className="inline-flex items-center gap-1 text-[11px] text-ab-textSecondary">
      <span>{progressLabel}</span>
      <span aria-hidden="true">·</span>
      <button
        type="button"
        onClick={onReset}
        aria-label={resetAriaLabel}
        className="inline-flex items-center min-h-[24px] px-1 rounded underline underline-offset-2 text-ab-textSecondary hover:text-[#0F1115] dark:hover:text-white transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
      >
        {resetLabel}
      </button>
    </div>
  );
};

const TAB_ICON_META: Record<
  OnTheGoTab,
  {
    bgClass: string;
    iconClass: string;
    haloClass: string;
    enter: { x?: number; y?: number; rotate?: number; scale?: number };
  }
> = {
  install: {
    bgClass: 'bg-[#0071E3]/15',
    iconClass: 'text-[#0071E3] dark:text-[#38BDF8]',
    haloClass: 'bg-[#0071E3]/20 dark:bg-[#38BDF8]/20',
    enter: { x: -6, y: 6, rotate: -10, scale: 0.84 },
  },
  hotspot: {
    bgClass: 'bg-[#10B981]/15',
    iconClass: 'text-ab-statusSuccess',
    haloClass: 'bg-[#10B981]/25',
    enter: { scale: 0.78 },
  },
  usb: {
    bgClass: 'bg-[#7C3AED]/15 dark:bg-[#8B5CF6]/20',
    iconClass: 'text-ab-accentPurple',
    haloClass: 'bg-[#8B5CF6]/20',
    enter: { y: 6, scale: 0.84 },
  },
};

const panelVariants = {
  initial: ({ dir, reduced }: { dir: number; reduced: boolean }) =>
    reduced ? { opacity: 0 } : { opacity: 0, x: dir * 18, scale: 0.99 },
  animate: {
    opacity: 1,
    x: 0,
    scale: 1,
  },
  exit: ({ dir, reduced }: { dir: number; reduced: boolean }) =>
    reduced ? { opacity: 0 } : { opacity: 0, x: dir * -14, scale: 0.99 },
};

export const OnTheGoModal: React.FC<OnTheGoModalProps> = ({
  isOpen,
  onClose,
  deferredPrompt,
  onInstallPwa,
  initialTab = 'install',
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  const shouldReduceMotion = Boolean(useReducedMotion());

  const [tabState, setTabState] = useState<{ tab: OnTheGoTab; dir: number }>({
    tab: initialTab,
    dir: 1,
  });
  const [prevSync, setPrevSync] = useState<{ isOpen: boolean; initialTab: OnTheGoTab }>({
    isOpen,
    initialTab,
  });

  if (prevSync.isOpen !== isOpen || (isOpen && prevSync.initialTab !== initialTab)) {
    setPrevSync({ isOpen, initialTab });
    if (isOpen) {
      setTabState((prev) => {
        if (prev.tab === initialTab) return prev;
        const prevIdx = ON_THE_GO_TABS.indexOf(prev.tab);
        const nextIdx = ON_THE_GO_TABS.indexOf(initialTab);
        return {
          tab: initialTab,
          dir: nextIdx >= prevIdx ? 1 : -1,
        };
      });
    }
  }

  const [persistedState, setPersistedState] = useState<OnTheGoPersistedState>(() =>
    loadOnTheGoState()
  );
  const [isAppInstalled, setIsAppInstalled] = useState<boolean>(() => isStandaloneDisplayMode());

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleAppInstalled = () => {
      setIsAppInstalled(true);
    };
    window.addEventListener('appinstalled', handleAppInstalled);
    return () => window.removeEventListener('appinstalled', handleAppInstalled);
  }, []);

  const updatePersistedState = useCallback(
    (updater: (prev: OnTheGoPersistedState) => OnTheGoPersistedState) => {
      setPersistedState((prev) => {
        const next = updater(prev);
        saveOnTheGoState(next);
        return next;
      });
    },
    []
  );

  const { desktopOs, mobileOs, checkedSteps } = persistedState;
  const activeSubTab = tabState.tab;
  const direction = tabState.dir;

  const handleTabChange = useCallback((nextTab: OnTheGoTab) => {
    setTabState((prev) => {
      if (prev.tab === nextTab) return prev;
      const prevIdx = ON_THE_GO_TABS.indexOf(prev.tab);
      const nextIdx = ON_THE_GO_TABS.indexOf(nextTab);
      return {
        tab: nextTab,
        dir: nextIdx >= prevIdx ? 1 : -1,
      };
    });
  }, []);

  const setDesktopOs = useCallback(
    (nextOs: DesktopOs) => {
      updatePersistedState((prev) =>
        prev.desktopOs === nextOs ? prev : { ...prev, desktopOs: nextOs }
      );
    },
    [updatePersistedState]
  );

  const setMobileOs = useCallback(
    (nextOs: MobileOs) => {
      updatePersistedState((prev) =>
        prev.mobileOs === nextOs ? prev : { ...prev, mobileOs: nextOs }
      );
    },
    [updatePersistedState]
  );

  const toggleStep = useCallback(
    (key: string) => {
      updatePersistedState((prev) => ({
        ...prev,
        checkedSteps: {
          ...prev.checkedSteps,
          [key]: !prev.checkedSteps[key],
        },
      }));
    },
    [updatePersistedState]
  );

  const resetSection = useCallback(
    (stepKeys: readonly string[]) => {
      updatePersistedState((prev) => ({
        ...prev,
        checkedSteps: resetStepKeys(prev.checkedSteps, stepKeys),
      }));
    },
    [updatePersistedState]
  );

  const {
    getTabListProps: getSubTabListProps,
    getTabProps: getSubTabProps,
    getTabPanelProps: getSubTabPanelProps,
  } = useTabList<OnTheGoTab>({
    tabs: ON_THE_GO_TABS,
    activeTab: activeSubTab,
    onChange: handleTabChange,
    label: t('onTheGo.connectionModesAria'),
    panelMode: 'per-tab',
  });

  const headerMeta = TAB_ICON_META[activeSubTab];
  const cardHover = shouldReduceMotion ? undefined : { y: -2 };
  const cardTransition = { duration: 0.22, ease: EASE_OUT_EXPO };

  const mobilePwaKeys = getMobilePwaStepKeys(mobileOs);
  const mobilePwaDone = countCompletedSteps(checkedSteps, mobilePwaKeys);

  const desktopStepKeys = getDesktopStepKeys(desktopOs);
  const desktopDone = countCompletedSteps(checkedSteps, desktopStepKeys);
  const isDesktopComplete = desktopDone === desktopStepKeys.length;

  const hotspotStepKeys = getHotspotStepKeys(mobileOs, desktopOs);
  const hotspotDone = countCompletedSteps(checkedSteps, hotspotStepKeys);

  const usbStepKeys = getUsbStepKeys(mobileOs, desktopOs);
  const usbDone = countCompletedSteps(checkedSteps, usbStepKeys);

  const desktopDeviceLabel = DESKTOP_DEVICE_LABELS[desktopOs];
  const mobileDeviceLabel = MOBILE_LABELS[mobileOs];

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={onClose}
      role="dialog"
      ariaLabelledBy={titleId}
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-x-hidden overflow-y-auto"
      className="max-w-xl p-6 sm:p-7 max-h-[90vh] overflow-y-auto transition-colors"
      panelInitial={{ opacity: 0, scale: 0.96, filter: 'blur(4px)', y: 6 }}
      panelAnimate={{ opacity: 1, scale: 1, filter: 'blur(0px)', y: 0 }}
      panelExit={{ opacity: 0, scale: 0.97, filter: 'blur(3px)', y: 4 }}
    >
      {/* Close Button */}
      <button
        type="button"
        onClick={onClose}
        className="group apple-press absolute top-4 end-4 w-8 h-8 rounded-full bg-black/[0.05] dark:bg-white/[0.08] hover:bg-black/[0.1] dark:hover:bg-white/[0.14] text-ab-textSecondary flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
        aria-label={t('common.close')}
      >
        <X className="w-4 h-4 transition-transform duration-200 group-hover:rotate-90" aria-hidden="true" />
      </button>

      {/* Modal Header */}
      <div className="text-center mb-6">
        <div className="relative inline-flex items-center justify-center mb-2">
          {!shouldReduceMotion && activeSubTab === 'hotspot' && (
            <m.span
              aria-hidden="true"
              className={`absolute inset-0 rounded-2xl ${headerMeta.haloClass}`}
              initial={{ scale: 0.9, opacity: 0.55 }}
              animate={{ scale: 1.38, opacity: 0 }}
              transition={{ duration: 1.4, repeat: Infinity, ease: 'easeOut' }}
            />
          )}
          <div
            className={`relative inline-flex p-3 rounded-2xl ${headerMeta.bgClass} ${headerMeta.iconClass} shadow-sm transition-colors duration-300`}
          >
            <AnimatePresence mode="wait" initial={false}>
              <m.span
                key={activeSubTab}
                initial={shouldReduceMotion ? { opacity: 0 } : { opacity: 0, ...headerMeta.enter }}
                animate={{ opacity: 1, x: 0, y: 0, rotate: 0, scale: 1 }}
                exit={shouldReduceMotion ? { opacity: 0 } : { opacity: 0, scale: 0.85 }}
                transition={
                  shouldReduceMotion
                    ? { duration: 0.12 }
                    : { type: 'spring', stiffness: 460, damping: 28 }
                }
                className="inline-flex"
              >
                {activeSubTab === 'install' && <Plane className="w-6 h-6" aria-hidden="true" />}
                {activeSubTab === 'hotspot' && <Radio className="w-6 h-6" aria-hidden="true" />}
                {activeSubTab === 'usb' && <Cable className="w-6 h-6" aria-hidden="true" />}
              </m.span>
            </AnimatePresence>
          </div>
        </div>
        <h2
          id={titleId}
          className="font-display text-xl font-extrabold tracking-tight text-[#0F1115] dark:text-[#F3F4F6]"
        >
          {t('onTheGo.title')}
        </h2>
        <p className="text-xs text-ab-textSecondary mt-1">{t('onTheGo.subtitle')}</p>
      </div>

      {/* Segmented Control with Spring Sliding Pill */}
      <div
        {...getSubTabListProps()}
        className="relative grid grid-cols-3 gap-1 bg-[#EEF1F5] dark:bg-[#141821] p-1 rounded-xl mb-6 text-xs font-medium border border-[#E2E8F0] dark:border-white/[0.08]"
      >
        <SlidingIndicator
          activeKey={activeSubTab}
          className="rounded-lg bg-[#111827] dark:bg-[#F8FAFC] shadow-sm"
          stiffness={500}
          damping={36}
        />

        {ON_THE_GO_TABS.map((tabId) => {
          const isActive = activeSubTab === tabId;
          return (
            <button
              key={tabId}
              {...getSubTabProps(tabId)}
              data-sliding-active={isActive ? 'true' : undefined}
              className={`apple-press relative z-10 py-2 px-3 rounded-lg transition-colors duration-200 flex items-center justify-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3] focus-visible:ring-offset-1 focus-visible:ring-offset-[#EEF1F5] dark:focus-visible:ring-offset-[#141821] ${
                isActive
                  ? 'text-white dark:text-[#0B0D11] font-semibold'
                  : 'text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-white'
              }`}
            >
              {tabId === 'install' && (
                <Download
                  className={`w-3.5 h-3.5 transition-transform duration-200 ${
                    isActive ? 'translate-y-[0.5px]' : ''
                  }`}
                  aria-hidden="true"
                />
              )}
              {tabId === 'hotspot' && (
                <Radio
                  className={`w-3.5 h-3.5 transition-transform duration-200 ${
                    isActive ? 'scale-110' : ''
                  }`}
                  aria-hidden="true"
                />
              )}
              {tabId === 'usb' && (
                <Cable
                  className={`w-3.5 h-3.5 transition-transform duration-200 ${
                    isActive ? 'scale-110' : ''
                  }`}
                  aria-hidden="true"
                />
              )}
              <span className="font-display">
                {tabId === 'install'
                  ? t('onTheGo.installTab')
                  : tabId === 'hotspot'
                    ? t('onTheGo.hotspotTab')
                    : t('onTheGo.usbTab')}
              </span>
            </button>
          );
        })}
      </div>

      {/* Sub Tab Views */}
      <div className="relative overflow-hidden">
        <AnimatePresence mode="wait" custom={{ dir: direction, reduced: shouldReduceMotion }}>
          {activeSubTab === 'install' && (
            <m.div
              {...getSubTabPanelProps('install')}
              key="install-view"
              custom={{ dir: direction, reduced: shouldReduceMotion }}
              variants={panelVariants}
              initial="initial"
              animate="animate"
              exit="exit"
              transition={{ duration: shouldReduceMotion ? 0.1 : 0.22, ease: EASE_OUT_EXPO }}
              className="space-y-4"
            >
              {/* Mobile Web App (PWA) Card */}
              <m.div
                initial={shouldReduceMotion ? false : { opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                whileHover={cardHover}
                transition={{ ...cardTransition, delay: shouldReduceMotion ? 0 : 0.02 }}
                className="p-4 rounded-2xl bg-black/[0.02] dark:bg-white/[0.03] border border-black/[0.05] dark:border-white/[0.06] hover:border-[#10B981]/30 dark:hover:border-[#10B981]/35 transition-colors space-y-3"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex items-start gap-2.5 min-w-0">
                    <div className="p-2 rounded-xl bg-[#10B981]/15 text-ab-statusSuccess shrink-0">
                      <Smartphone className="w-5 h-5" aria-hidden="true" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h4 className="font-display text-sm font-bold text-[#0F1115] dark:text-[#F3F4F6]">
                          {t('onTheGo.mobileCardTitle')}
                        </h4>
                        <PlatformSelector
                          options={MOBILE_OS_OPTIONS}
                          labels={MOBILE_LABELS}
                          value={mobileOs}
                          onChange={setMobileOs}
                          ariaLabel={t('onTheGo.mobileOsSelectorAria')}
                        />
                      </div>
                      <p className="text-xs text-ab-textSecondary mt-0.5">
                        {t('onTheGo.mobileCardSubtitle')}
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-col items-end gap-1 shrink-0">
                    {isAppInstalled ? (
                      <span className="inline-flex items-center gap-1 text-[11px] font-semibold px-2.5 py-0.5 rounded-full ab-badge-success">
                        <Check className="w-3 h-3" aria-hidden="true" />
                        {t('onTheGo.statusInstalled')}
                      </span>
                    ) : deferredPrompt ? (
                      <button
                        type="button"
                        onClick={onInstallPwa}
                        className="apple-press flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-semibold ab-btn-success shadow-sm transition-colors"
                      >
                        <Download className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>{t('onTheGo.installButton')}</span>
                      </button>
                    ) : (
                      <span className="inline-flex items-center text-[11px] font-semibold px-2.5 py-0.5 rounded-full bg-black/[0.06] dark:bg-white/[0.1] text-[#374151] dark:text-[#E5E7EB] border border-black/[0.08] dark:border-white/[0.12]">
                        {t('onTheGo.statusManualSetup')}
                      </span>
                    )}
                    <CardProgressRow
                      completed={mobilePwaDone}
                      total={mobilePwaKeys.length}
                      progressLabel={t('onTheGo.progressCount', {
                        completed: mobilePwaDone,
                        total: mobilePwaKeys.length,
                      })}
                      resetLabel={t('onTheGo.reset')}
                      resetAriaLabel={t('onTheGo.resetProgressAria')}
                      onReset={() => resetSection(mobilePwaKeys)}
                    />
                  </div>
                </div>

                <div className="text-xs text-[#0F1115] dark:text-[#F3F4F6] space-y-0.5 bg-white dark:bg-[#181A22] p-3.5 rounded-xl border border-black/[0.05] dark:border-white/[0.06] shadow-sm">
                  <p className="font-semibold text-ab-statusSuccess mb-1">
                    {mobileOs === 'android'
                      ? t('onTheGo.androidInstallHeading')
                      : t('onTheGo.iosInstallHeading')}
                  </p>
                  <CheckableStep
                    stepKey={mobilePwaKeys[0]}
                    number={1}
                    checked={Boolean(checkedSteps[mobilePwaKeys[0]])}
                    onToggle={toggleStep}
                    accentClass="bg-[#10B981] text-white"
                    shouldReduceMotion={shouldReduceMotion}
                  >
                    {mobileOs === 'android'
                      ? t('onTheGo.androidStep1')
                      : t('onTheGo.iosStep1')}
                  </CheckableStep>
                  <CheckableStep
                    stepKey={mobilePwaKeys[1]}
                    number={2}
                    checked={Boolean(checkedSteps[mobilePwaKeys[1]])}
                    onToggle={toggleStep}
                    accentClass="bg-[#10B981] text-white"
                    shouldReduceMotion={shouldReduceMotion}
                  >
                    {mobileOs === 'android'
                      ? t('onTheGo.androidStep2')
                      : t('onTheGo.iosStep2')}
                  </CheckableStep>
                  <CheckableStep
                    stepKey={mobilePwaKeys[2]}
                    number={3}
                    checked={Boolean(checkedSteps[mobilePwaKeys[2]])}
                    onToggle={toggleStep}
                    accentClass="bg-[#10B981] text-white"
                    shouldReduceMotion={shouldReduceMotion}
                  >
                    {mobileOs === 'android'
                      ? t('onTheGo.androidStep3')
                      : t('onTheGo.iosStep3')}
                  </CheckableStep>
                  <p className="text-ab-textSecondary text-[11px] pt-1.5">
                    {mobileOs === 'android'
                      ? t('onTheGo.androidNote')
                      : t('onTheGo.iosNote')}
                  </p>
                </div>
              </m.div>

              {/* Desktop App Card */}
              <m.div
                initial={shouldReduceMotion ? false : { opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                whileHover={cardHover}
                transition={{ ...cardTransition, delay: shouldReduceMotion ? 0 : 0.08 }}
                className="p-4 rounded-2xl bg-black/[0.02] dark:bg-white/[0.03] border border-black/[0.05] dark:border-white/[0.06] hover:border-[#0071E3]/30 dark:hover:border-[#38BDF8]/35 transition-colors space-y-3"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex items-start gap-2.5 min-w-0">
                    <div className="p-2 rounded-xl bg-[#0071E3]/15 dark:bg-[#38BDF8]/15 text-ab-accent shrink-0">
                      <Laptop className="w-5 h-5" aria-hidden="true" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h4 className="font-display text-sm font-bold text-[#0F1115] dark:text-[#F3F4F6]">
                          {t('onTheGo.desktopCardTitle')}
                        </h4>
                        <PlatformSelector
                          options={DESKTOP_OS_OPTIONS}
                          labels={DESKTOP_LABELS}
                          value={desktopOs}
                          onChange={setDesktopOs}
                          ariaLabel={t('onTheGo.desktopOsSelectorAria')}
                        />
                      </div>
                      <p className="text-xs text-ab-textSecondary mt-0.5">
                        {t('onTheGo.desktopCardSubtitle')}
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-col items-end gap-1 shrink-0">
                    {isDesktopComplete ? (
                      <span className="inline-flex items-center gap-1 text-[11px] font-semibold px-2.5 py-0.5 rounded-full ab-badge-success">
                        <Check className="w-3 h-3" aria-hidden="true" />
                        {t('onTheGo.statusSetupComplete')}
                      </span>
                    ) : (
                      <span className="inline-flex items-center text-[11px] font-semibold px-2.5 py-0.5 rounded-full bg-[#0071E3]/10 dark:bg-[#38BDF8]/15 text-[#005BB5] dark:text-[#7DD3FC] border border-[#0071E3]/20 dark:border-[#38BDF8]/25">
                        {t('onTheGo.statusStandaloneBinary')}
                      </span>
                    )}
                    <CardProgressRow
                      completed={desktopDone}
                      total={desktopStepKeys.length}
                      progressLabel={t('onTheGo.progressCount', {
                        completed: desktopDone,
                        total: desktopStepKeys.length,
                      })}
                      resetLabel={t('onTheGo.reset')}
                      resetAriaLabel={t('onTheGo.resetProgressAria')}
                      onReset={() => resetSection(desktopStepKeys)}
                    />
                  </div>
                </div>

                <div className="text-xs text-[#0F1115] dark:text-[#F3F4F6] space-y-0.5 bg-white dark:bg-[#181A22] p-3.5 rounded-xl border border-black/[0.05] dark:border-white/[0.06] shadow-sm">
                  <p className="font-semibold text-ab-accent mb-1">
                    {t(DESKTOP_HEADING_KEYS[desktopOs])}
                  </p>
                  <CheckableStep
                    stepKey={desktopStepKeys[0]}
                    number={1}
                    checked={Boolean(checkedSteps[desktopStepKeys[0]])}
                    onToggle={toggleStep}
                    accentClass="bg-[#0071E3] dark:bg-[#38BDF8] text-white dark:text-[#0B0D11]"
                    shouldReduceMotion={shouldReduceMotion}
                  >
                    {t(DESKTOP_STEP1_KEYS[desktopOs])}
                  </CheckableStep>
                  <CheckableStep
                    stepKey={desktopStepKeys[1]}
                    number={2}
                    checked={Boolean(checkedSteps[desktopStepKeys[1]])}
                    onToggle={toggleStep}
                    accentClass="bg-[#0071E3] dark:bg-[#38BDF8] text-white dark:text-[#0B0D11]"
                    shouldReduceMotion={shouldReduceMotion}
                  >
                    {t(DESKTOP_STEP2_KEYS[desktopOs])}
                  </CheckableStep>
                  <div className="pt-2">
                    <a
                      href={RELEASES_LATEST_URL}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="group apple-press inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-semibold bg-[#0071E3]/10 dark:bg-[#38BDF8]/15 text-ab-accent hover:bg-[#0071E3]/20 dark:hover:bg-[#38BDF8]/25 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
                    >
                      <Download className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>{t('onTheGo.downloadLatestRelease')}</span>
                      <ExternalLink
                        className="w-3 h-3 transition-transform duration-200 group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
                        aria-hidden="true"
                      />
                    </a>
                  </div>
                </div>
              </m.div>
            </m.div>
          )}

          {activeSubTab === 'hotspot' && (
            <m.div
              {...getSubTabPanelProps('hotspot')}
              key="hotspot-view"
              custom={{ dir: direction, reduced: shouldReduceMotion }}
              variants={panelVariants}
              initial="initial"
              animate="animate"
              exit="exit"
              transition={{ duration: shouldReduceMotion ? 0.1 : 0.22, ease: EASE_OUT_EXPO }}
              className="space-y-4"
            >
              <m.div
                initial={shouldReduceMotion ? false : { opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                whileHover={cardHover}
                transition={cardTransition}
                className="p-4 rounded-2xl bg-black/[0.02] dark:bg-white/[0.03] border border-black/[0.05] dark:border-white/[0.06] hover:border-[#10B981]/30 dark:hover:border-[#10B981]/35 transition-colors space-y-3 text-xs text-[#0F1115] dark:text-[#F3F4F6]"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex items-center gap-2 font-bold text-sm text-[#0F1115] dark:text-[#F3F4F6]">
                    <Radio
                      className="w-4 h-4 text-[#0071E3] dark:text-[#38BDF8] shrink-0"
                      aria-hidden="true"
                    />
                    <span>{t('onTheGo.hotspotTitle')}</span>
                  </div>
                  <CardProgressRow
                    completed={hotspotDone}
                    total={hotspotStepKeys.length}
                    progressLabel={t('onTheGo.progressCount', {
                      completed: hotspotDone,
                      total: hotspotStepKeys.length,
                    })}
                    resetLabel={t('onTheGo.reset')}
                    resetAriaLabel={t('onTheGo.resetProgressAria')}
                    onReset={() => resetSection(hotspotStepKeys)}
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <PlatformSelector
                    options={MOBILE_OS_OPTIONS}
                    labels={MOBILE_LABELS}
                    value={mobileOs}
                    onChange={setMobileOs}
                    ariaLabel={t('onTheGo.mobileOsSelectorAria')}
                  />
                  <PlatformSelector
                    options={DESKTOP_OS_OPTIONS}
                    labels={DESKTOP_LABELS}
                    value={desktopOs}
                    onChange={setDesktopOs}
                    ariaLabel={t('onTheGo.desktopOsSelectorAria')}
                  />
                </div>

                <p className="text-ab-textSecondary">
                  {t('onTheGo.hotspotDesc', {
                    desktop: desktopDeviceLabel,
                    mobile: mobileDeviceLabel,
                  })}
                </p>

                <div className="space-y-0.5 mt-2 p-4 rounded-xl bg-white dark:bg-[#181A22] border border-black/[0.05] dark:border-white/[0.06] shadow-sm">
                  <p className="font-semibold text-ab-statusSuccess mb-1">
                    {mobileOs === 'android'
                      ? t('onTheGo.hotspotHeadingAndroid')
                      : t('onTheGo.hotspotHeadingIos')}
                  </p>
                  <CheckableStep
                    stepKey={hotspotStepKeys[0]}
                    number={1}
                    checked={Boolean(checkedSteps[hotspotStepKeys[0]])}
                    onToggle={toggleStep}
                    accentClass="bg-[#10B981] text-white"
                    shouldReduceMotion={shouldReduceMotion}
                  >
                    {mobileOs === 'android'
                      ? t('onTheGo.hotspotAndroidStep1')
                      : t('onTheGo.hotspotIosStep1')}
                  </CheckableStep>
                  <CheckableStep
                    stepKey={hotspotStepKeys[1]}
                    number={2}
                    checked={Boolean(checkedSteps[hotspotStepKeys[1]])}
                    onToggle={toggleStep}
                    accentClass="bg-[#10B981] text-white"
                    shouldReduceMotion={shouldReduceMotion}
                  >
                    {t('onTheGo.hotspotStep2', {
                      desktop: desktopDeviceLabel,
                      mobile: mobileDeviceLabel,
                    })}
                  </CheckableStep>
                  <CheckableStep
                    stepKey={hotspotStepKeys[2]}
                    number={3}
                    checked={Boolean(checkedSteps[hotspotStepKeys[2]])}
                    onToggle={toggleStep}
                    accentClass="bg-[#10B981] text-white"
                    shouldReduceMotion={shouldReduceMotion}
                  >
                    {t('onTheGo.hotspotStep3', {
                      desktop: desktopDeviceLabel,
                      mobile: mobileDeviceLabel,
                    })}
                  </CheckableStep>
                </div>
              </m.div>
            </m.div>
          )}

          {activeSubTab === 'usb' && (
            <m.div
              {...getSubTabPanelProps('usb')}
              key="usb-view"
              custom={{ dir: direction, reduced: shouldReduceMotion }}
              variants={panelVariants}
              initial="initial"
              animate="animate"
              exit="exit"
              transition={{ duration: shouldReduceMotion ? 0.1 : 0.22, ease: EASE_OUT_EXPO }}
              className="space-y-4"
            >
              <m.div
                initial={shouldReduceMotion ? false : { opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                whileHover={cardHover}
                transition={cardTransition}
                className="p-4 rounded-2xl bg-black/[0.02] dark:bg-white/[0.03] border border-black/[0.05] dark:border-white/[0.06] hover:border-[#8B5CF6]/30 dark:hover:border-[#8B5CF6]/40 transition-colors space-y-3 text-xs text-[#0F1115] dark:text-[#F3F4F6]"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex items-center gap-2 font-bold text-sm text-ab-accentPurple">
                    <Cable className="w-4 h-4 text-ab-accentPurple shrink-0" aria-hidden="true" />
                    <span>{t('onTheGo.usbTitle')}</span>
                  </div>
                  <CardProgressRow
                    completed={usbDone}
                    total={usbStepKeys.length}
                    progressLabel={t('onTheGo.progressCount', {
                      completed: usbDone,
                      total: usbStepKeys.length,
                    })}
                    resetLabel={t('onTheGo.reset')}
                    resetAriaLabel={t('onTheGo.resetProgressAria')}
                    onReset={() => resetSection(usbStepKeys)}
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <PlatformSelector
                    options={MOBILE_OS_OPTIONS}
                    labels={MOBILE_LABELS}
                    value={mobileOs}
                    onChange={setMobileOs}
                    ariaLabel={t('onTheGo.mobileOsSelectorAria')}
                  />
                  <PlatformSelector
                    options={DESKTOP_OS_OPTIONS}
                    labels={DESKTOP_LABELS}
                    value={desktopOs}
                    onChange={setDesktopOs}
                    ariaLabel={t('onTheGo.desktopOsSelectorAria')}
                  />
                </div>

                <p className="text-ab-textSecondary">{t('onTheGo.usbDesc')}</p>

                <div className="space-y-0.5 p-4 rounded-xl bg-white dark:bg-[#181A22] border border-black/[0.05] dark:border-white/[0.06] shadow-sm">
                  <p className="font-semibold text-ab-accentPurple mb-1">
                    {mobileOs === 'android'
                      ? t('onTheGo.usbHeadingAndroid', {
                          mobile: mobileDeviceLabel,
                          desktop: desktopDeviceLabel,
                        })
                      : t('onTheGo.usbHeadingIos', {
                          mobile: mobileDeviceLabel,
                          desktop: desktopDeviceLabel,
                        })}
                  </p>
                  <CheckableStep
                    stepKey={usbStepKeys[0]}
                    number={1}
                    checked={Boolean(checkedSteps[usbStepKeys[0]])}
                    onToggle={toggleStep}
                    accentClass="bg-[#7C3AED] dark:bg-[#8B5CF6] text-white"
                    shouldReduceMotion={shouldReduceMotion}
                  >
                    {mobileOs === 'android'
                      ? t('onTheGo.usbAndroidStep1', { desktop: desktopDeviceLabel })
                      : t('onTheGo.usbIosStep1', { desktop: desktopDeviceLabel })}
                  </CheckableStep>
                  <CheckableStep
                    stepKey={usbStepKeys[1]}
                    number={2}
                    checked={Boolean(checkedSteps[usbStepKeys[1]])}
                    onToggle={toggleStep}
                    accentClass="bg-[#7C3AED] dark:bg-[#8B5CF6] text-white"
                    shouldReduceMotion={shouldReduceMotion}
                  >
                    {mobileOs === 'android'
                      ? t('onTheGo.usbAndroidStep2')
                      : t('onTheGo.usbIosStep2')}
                  </CheckableStep>
                  <CheckableStep
                    stepKey={usbStepKeys[2]}
                    number={3}
                    checked={Boolean(checkedSteps[usbStepKeys[2]])}
                    onToggle={toggleStep}
                    accentClass="bg-[#7C3AED] dark:bg-[#8B5CF6] text-white"
                    shouldReduceMotion={shouldReduceMotion}
                  >
                    {mobileOs === 'android'
                      ? t(USB_ANDROID_STEP3_KEYS[desktopOs])
                      : t(USB_IOS_STEP3_KEYS[desktopOs])}
                  </CheckableStep>
                </div>
              </m.div>
            </m.div>
          )}
        </AnimatePresence>
      </div>

      {/* Done Button */}
      <button
        type="button"
        onClick={onClose}
        className="ab-btn ab-btn-primary mt-6 w-full py-3 px-4 text-xs sm:text-sm"
      >
        {t('common.done')}
      </button>
    </AccessibleModal>
  );
};
