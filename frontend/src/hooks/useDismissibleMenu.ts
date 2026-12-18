import { useCallback, useEffect, useState } from 'react';

export function useDismissibleMenu(menuSelector: string) {
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);

  useEffect(() => {
    if (!openMenuKey) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest(menuSelector)) return;
      setOpenMenuKey(null);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenMenuKey(null);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [openMenuKey, menuSelector]);

  const toggleMenu = useCallback((key: string) => {
    setOpenMenuKey((prev) => (prev === key ? null : key));
  }, []);

  const closeMenu = useCallback(() => {
    setOpenMenuKey(null);
  }, []);

  return {
    openMenuKey,
    toggleMenu,
    closeMenu,
  };
}
