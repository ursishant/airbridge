import React from 'react';
import {
  M3MacBookIcon,
  M3PhoneIcon,
  M3WindowsPcIcon,
  M3IosPhoneIcon,
  M3LinuxIcon,
} from './M3Icons';

export type NormalizedOs = 'macOS' | 'Windows' | 'Linux' | 'iOS' | 'Android' | 'Browser';

/** Normalize raw OS / sender labels into a canonical platform identifier. */
export function normalizeOs(os?: string): NormalizedOs {
  const s = (os || '').toLowerCase();
  if (s.includes('win')) return 'Windows';
  if (s.includes('mac') || s.includes('darwin')) return 'macOS';
  if (s.includes('ios') || s.includes('iphone') || s.includes('ipad')) return 'iOS';
  if (s.includes('linux')) return 'Linux';
  if (s.includes('android')) return 'Android';
  return 'Browser';
}

/** Return a clean human-readable label for the local server host OS. */
export function getHostLabel(info?: { os?: string; isWindows?: boolean; isMac?: boolean } | null): string {
  if (info?.isWindows || (info?.os || '').toLowerCase().includes('win')) return 'Windows';
  if (info?.isMac || (info?.os || '').toLowerCase().includes('mac')) return 'Mac';
  if (info?.os) return info.os;
  return 'Host';
}

interface DeviceOsIconProps {
  os?: string;
  className?: string;
  active?: boolean;
}

/** Unified OS-aware hardware glyph renderer across macOS, Windows, Linux, iOS, and Android. */
export const DeviceOsIcon: React.FC<DeviceOsIconProps> = ({
  os,
  className = 'w-5 h-5',
  active = true,
}) => {
  const normalized = normalizeOs(os);
  if (normalized === 'Windows') {
    return <M3WindowsPcIcon className={className} active={active} />;
  }
  if (normalized === 'macOS') {
    return <M3MacBookIcon className={className} active={active} />;
  }
  if (normalized === 'iOS') {
    return <M3IosPhoneIcon className={className} active={active} />;
  }
  if (normalized === 'Linux') {
    return <M3LinuxIcon className={`${className} text-[#F59E0B]`} />;
  }
  return <M3PhoneIcon className={className} active={active} />;
};
