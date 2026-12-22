export type RingTarget = 'mobile' | 'android' | 'ios' | 'mac' | 'all';

export type RingClientOs = 'android' | 'ios' | 'mac' | 'browser';

export function resolveRingClientOs(flags: {
  isAndroid: boolean;
  isIOS: boolean;
  isMac: boolean;
}): RingClientOs {
  if (flags.isAndroid) return 'android';
  if (flags.isIOS) return 'ios';
  if (flags.isMac) return 'mac';
  return 'browser';
}

export function shouldRingForTarget(target: unknown, clientOs: RingClientOs): boolean {
  if (typeof target !== 'string') return false;
  if (target === 'all') return true;
  if (target === clientOs) return true;
  if (target === 'mobile' && (clientOs === 'android' || clientOs === 'ios')) {
    return true;
  }
  return false;
}

export function getRingToastMessage(target: RingTarget): string {
  switch (target) {
    case 'mobile':
      return 'Ringing mobile devices...';
    case 'android':
      return 'Ringing Android Device...';
    case 'ios':
      return 'Ringing iOS Device...';
    case 'all':
      return 'Ringing all devices...';
    case 'mac':
    default:
      return 'Ringing Host Device...';
  }
}
