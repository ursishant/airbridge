import React from 'react';
import { getDeferredEnglishLang, useTranslation } from '../i18n';

export interface DeferredEnglishTextProps {
  as?: 'span' | 'p' | 'div';
  className?: string;
  style?: React.CSSProperties;
  children: React.ReactNode;
}

/**
 * H58_DEFERRED_EN: Marks a deferred English passage with `lang="en"` when the
 * active locale is non-English, and omits `lang` in English (`en`), satisfying
 * WCAG 2.2 SC 3.1.2 via Technique H58. Searchable marker for Phase 2 localization.
 */
export const DeferredEnglishText: React.FC<DeferredEnglishTextProps> = ({
  as: Tag = 'span',
  className,
  style,
  children,
}) => {
  const { locale } = useTranslation();
  return (
    <Tag lang={getDeferredEnglishLang(locale)} className={className} style={style}>
      {children}
    </Tag>
  );
};
