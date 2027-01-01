import { useCallback, useEffect, useRef, useState } from 'react';
import { useFocusTransition } from './useFocusTransition.ts';
import type { FocusTargetResolver } from '../utils/focusManagement.ts';

export interface FolderBreadcrumbAriaProps {
  'aria-current'?: 'location';
}

/**
 * Returns standardized ARIA location props for a folder breadcrumb item.
 * Enforces `aria-current="location"` on the active directory crumb.
 */
export function getFolderBreadcrumbAriaProps(isCurrent: boolean): FolderBreadcrumbAriaProps {
  return isCurrent ? { 'aria-current': 'location' } : {};
}

export interface UseFolderNavigationFocusOptions {
  /** Current directory path (e.g. '' for root, 'Photos/2026'). */
  currentPath: string;
  /**
   * Optional external counter incremented when a parent component triggers
   * user-initiated folder navigation (for example opening a subfolder before
   * a breadcrumb bar mounts or updates).
   */
  navigationNonce?: number;
  /** Disable focus handoff when false. Defaults to true. */
  enabled?: boolean;
  /** Optional custom resolver for the active breadcrumb element. */
  resolveActiveCrumb?: () => HTMLElement | null | undefined;
  /** Optional custom fallback element if the active breadcrumb is unavailable. */
  fallbackTarget?: FocusTargetResolver;
}

export interface UseFolderNavigationFocusResult {
  /** Callback ref for the breadcrumb `<nav>` container (fallback focus target). */
  breadcrumbNavRef: (node: HTMLElement | null) => void;
  /** Callback ref for the active breadcrumb element (`aria-current="location"`). */
  activeCrumbRef: (node: HTMLElement | null) => void;
  /** Mark that a user-triggered folder navigation is occurring. */
  markUserNavigation: () => void;
  /**
   * Marks user-triggered navigation when `nextPath` differs from `currentPath`
   * and invokes `onNavigate(nextPath)`.
   */
  navigateWithFocus: (nextPath: string, onNavigate: (path: string) => void) => void;
  /** Returns standardized `aria-current="location"` props for a breadcrumb item. */
  getCrumbAriaProps: (isCurrent: boolean) => FolderBreadcrumbAriaProps;
}

/**
 * Headless folder-navigation focus hook built on `useFocusTransition`.
 * Moves focus deterministically to the active breadcrumb (`aria-current="location"`)
 * after user-triggered directory changes, while ignoring initial mounts and
 * background polls so screen readers do not jump unexpectedly.
 */
export function useFolderNavigationFocus(
  options: UseFolderNavigationFocusOptions
): UseFolderNavigationFocusResult {
  const {
    currentPath,
    navigationNonce = 0,
    enabled = true,
    resolveActiveCrumb,
    fallbackTarget,
  } = options;

  const [localNavNonce, setLocalNavNonce] = useState(0);
  const breadcrumbNavElRef = useRef<HTMLElement | null>(null);
  const activeCrumbElRef = useRef<HTMLElement | null>(null);
  const resolveActiveCrumbRef = useRef(resolveActiveCrumb);
  const fallbackTargetRef = useRef(fallbackTarget);
  const handledInitialExternalNonceRef = useRef(false);

  useEffect(() => {
    resolveActiveCrumbRef.current = resolveActiveCrumb;
    fallbackTargetRef.current = fallbackTarget;
  }, [fallbackTarget, resolveActiveCrumb]);

  const breadcrumbNavRef = useCallback((node: HTMLElement | null) => {
    breadcrumbNavElRef.current = node;
  }, []);

  const activeCrumbRef = useCallback((node: HTMLElement | null) => {
    activeCrumbElRef.current = node;
  }, []);

  const resolvePrimaryTarget = useCallback((): HTMLElement | null => {
    const customTarget = resolveActiveCrumbRef.current?.();
    if (customTarget) {
      return customTarget;
    }
    if (activeCrumbElRef.current) {
      return activeCrumbElRef.current;
    }
    return breadcrumbNavElRef.current?.querySelector<HTMLElement>('[aria-current="location"]') ?? null;
  }, []);

  const resolveFallback = useCallback((): HTMLElement | null => {
    const customFallback = fallbackTargetRef.current;
    if (typeof customFallback === 'function') {
      return customFallback() ?? breadcrumbNavElRef.current;
    }
    return customFallback ?? breadcrumbNavElRef.current;
  }, []);

  const effectiveNonce = localNavNonce + navigationNonce;

  const { scheduleFocus } = useFocusTransition({
    transitionKey: effectiveNonce,
    enabled: enabled && effectiveNonce > 0,
    resolveTarget: resolvePrimaryTarget,
    fallbackTarget: resolveFallback,
    allowProgrammaticTabIndex: true,
    preventScroll: true,
  });

  // If the breadcrumb bar mounts fresh after a parent-triggered user navigation
  // (e.g. entering a folder from root in VaultExplorerChrome), transfer focus once.
  useEffect(() => {
    if (handledInitialExternalNonceRef.current) {
      return;
    }
    handledInitialExternalNonceRef.current = true;
    if (!enabled || navigationNonce <= 0) {
      return;
    }
    scheduleFocus(resolvePrimaryTarget, {
      fallback: resolveFallback,
      allowProgrammaticTabIndex: true,
      preventScroll: true,
    });
  }, [enabled, navigationNonce, resolveFallback, resolvePrimaryTarget, scheduleFocus]);

  const markUserNavigation = useCallback(() => {
    setLocalNavNonce((n) => n + 1);
  }, []);

  const navigateWithFocus = useCallback(
    (nextPath: string, onNavigate: (path: string) => void) => {
      if (nextPath !== currentPath) {
        setLocalNavNonce((n) => n + 1);
      }
      onNavigate(nextPath);
    },
    [currentPath]
  );

  return {
    breadcrumbNavRef,
    activeCrumbRef,
    markUserNavigation,
    navigateWithFocus,
    getCrumbAriaProps: getFolderBreadcrumbAriaProps,
  };
}
