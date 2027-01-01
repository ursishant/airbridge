import { useCallback, useEffect, useRef, useState } from 'react';
import {
  useFocusTransition,
  type FocusTransitionScheduler,
} from './useFocusTransition.ts';
import {
  isElementInteractable,
  isElementVisible,
  resolveFocusTarget,
  type FocusTargetResolver,
} from '../utils/focusManagement.ts';

export interface DirectoryFocusResolvers {
  resolveFirstItem?: FocusTargetResolver;
  resolveUpButton?: FocusTargetResolver;
  resolveHeadingFallback?: FocusTargetResolver;
}

export interface ResolvedDirectoryFocusTarget {
  element: HTMLElement | null;
  isHeadingFallback: boolean;
}

export function resolveDirectoryFocusTarget(
  resolvers: DirectoryFocusResolvers,
  options: { requireVisible?: boolean } = {}
): ResolvedDirectoryFocusTarget {
  const isCandidate = (el: HTMLElement | null): el is HTMLElement =>
    options.requireVisible === false ? isElementInteractable(el) : isElementVisible(el);

  const firstItem = resolveFocusTarget(resolvers.resolveFirstItem);
  if (isCandidate(firstItem)) {
    return { element: firstItem, isHeadingFallback: false };
  }

  const upButton = resolveFocusTarget(resolvers.resolveUpButton);
  if (isCandidate(upButton)) {
    return { element: upButton, isHeadingFallback: false };
  }

  const heading = resolveFocusTarget(resolvers.resolveHeadingFallback);
  if (isCandidate(heading)) {
    return { element: heading, isHeadingFallback: true };
  }

  return { element: null, isHeadingFallback: false };
}

export interface DirectoryStatusAnnouncementInput {
  enabled: boolean;
  hasNavigated: boolean;
  announceInitialLoad: boolean;
  isLoading: boolean;
  itemCount: number;
  errorMessage?: string | null;
  loadingMessage: string;
  emptyMessage: string;
  loadedMessage: string;
}

export function computeDirectoryStatusAnnouncement(
  input: DirectoryStatusAnnouncementInput
): string {
  if (!input.enabled) {
    return '';
  }
  if (!input.hasNavigated && !input.announceInitialLoad) {
    return '';
  }
  if (input.isLoading) {
    return input.loadingMessage;
  }
  if (input.errorMessage) {
    return input.errorMessage;
  }
  if (input.itemCount === 0) {
    return input.emptyMessage;
  }
  return input.hasNavigated ? input.loadedMessage : '';
}

export interface UseDirectoryFocusManagerOptions {
  /** Normalized current directory path (empty string for root). */
  currentPath: string;
  /** True while the active directory listing is loading. */
  isLoading: boolean;
  /** Number of items/entries currently rendered in the active directory. */
  itemCount: number;
  /** Optional error message when loading the active directory failed. */
  errorMessage?: string | null;
  /** Polite announcement text while loading. */
  loadingMessage: string;
  /** Polite announcement text when loaded and empty. */
  emptyMessage: string;
  /** Polite announcement text when loaded with one or more items. */
  loadedMessage: string;
  /** Resolver for the first enabled interactive item in the directory listing. */
  resolveFirstItem?: FocusTargetResolver;
  /** Resolver for the breadcrumb parent-folder ("up") or active breadcrumb button. */
  resolveUpButton?: FocusTargetResolver;
  /** Fallback heading/container element (gets tabIndex={-1} if needed). */
  resolveHeadingFallback?: FocusTargetResolver;
  /** Enable/disable focus management and status announcements. Defaults to true. */
  enabled?: boolean;
  /** Announce loading/empty states before the first user navigation. Defaults to false. */
  announceInitialLoad?: boolean;
}

export interface UseDirectoryFocusManagerResult {
  /** Call from user-initiated directory navigation handlers to request post-load focus restoration. */
  markPendingNavigation: () => void;
  /** Polite announcement string for a persistently mounted LiveStatusRegion. */
  statusAnnouncement: string;
  /** Underlying scheduleFocus helper from useFocusTransition. */
  scheduleFocus: FocusTransitionScheduler['scheduleFocus'];
  /** Underlying scheduleListRemovalFocus helper from useFocusTransition. */
  scheduleListRemovalFocus: FocusTransitionScheduler['scheduleListRemovalFocus'];
  /** Cancel any queued focus transition. */
  cancelFocus: FocusTransitionScheduler['cancel'];
}

export function useDirectoryFocusManager(
  options: UseDirectoryFocusManagerOptions
): UseDirectoryFocusManagerResult {
  const {
    currentPath,
    isLoading,
    itemCount,
    errorMessage = null,
    loadingMessage,
    emptyMessage,
    loadedMessage,
    resolveFirstItem,
    resolveUpButton,
    resolveHeadingFallback,
    enabled = true,
    announceInitialLoad = false,
  } = options;

  const { scheduleFocus, scheduleListRemovalFocus, cancel } = useFocusTransition();
  const [hasNavigated, setHasNavigated] = useState(false);

  const hasMountedRef = useRef(false);
  const previousPathRef = useRef(currentPath);
  const pendingNavigationRef = useRef(false);

  const resolveFirstItemRef = useRef(resolveFirstItem);
  const resolveUpButtonRef = useRef(resolveUpButton);
  const resolveHeadingFallbackRef = useRef(resolveHeadingFallback);

  useEffect(() => {
    resolveFirstItemRef.current = resolveFirstItem;
    resolveUpButtonRef.current = resolveUpButton;
    resolveHeadingFallbackRef.current = resolveHeadingFallback;
  }, [resolveFirstItem, resolveHeadingFallback, resolveUpButton]);

  const markPendingNavigation = useCallback(() => {
    pendingNavigationRef.current = true;
    setHasNavigated(true);
  }, []);

  useEffect(() => {
    if (!hasMountedRef.current) {
      hasMountedRef.current = true;
      previousPathRef.current = currentPath;
      return;
    }

    if (!Object.is(previousPathRef.current, currentPath)) {
      previousPathRef.current = currentPath;
      pendingNavigationRef.current = true;
    }

    if (!enabled || isLoading || !pendingNavigationRef.current) {
      return;
    }

    pendingNavigationRef.current = false;
    scheduleFocus(
      () => {
        const resolved = resolveDirectoryFocusTarget({
          resolveFirstItem: resolveFirstItemRef.current,
          resolveUpButton: resolveUpButtonRef.current,
          resolveHeadingFallback: resolveHeadingFallbackRef.current,
        });
        return resolved.element;
      },
      {
        preventScroll: true,
        allowProgrammaticTabIndex: true,
        fallback: () => resolveFocusTarget(resolveHeadingFallbackRef.current),
      }
    );
  }, [currentPath, enabled, errorMessage, isLoading, itemCount, scheduleFocus]);

  const statusAnnouncement = computeDirectoryStatusAnnouncement({
    enabled,
    hasNavigated,
    announceInitialLoad,
    isLoading,
    itemCount,
    errorMessage,
    loadingMessage,
    emptyMessage,
    loadedMessage,
  });

  return {
    markPendingNavigation,
    statusAnnouncement,
    scheduleFocus,
    scheduleListRemovalFocus,
    cancelFocus: cancel,
  };
}
