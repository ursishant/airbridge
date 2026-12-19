import React from 'react';
import { tokenizeTextWithLinks } from '../utils/urlLinks';

interface LinkifiedTextProps {
  text: string;
  linkClassName?: string;
}

export const LinkifiedText: React.FC<LinkifiedTextProps> = ({ text, linkClassName }) => {
  const segments = tokenizeTextWithLinks(text);
  const anchorClassName = [
    'underline underline-offset-2 hover:opacity-80 break-all select-text',
    linkClassName,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <>
      {segments.map((segment, index) =>
        segment.type === 'link' ? (
          <a
            key={`${index}-${segment.href}`}
            href={segment.href}
            target="_blank"
            rel="noopener noreferrer"
            className={anchorClassName}
          >
            {segment.text}
          </a>
        ) : (
          <React.Fragment key={index}>{segment.text}</React.Fragment>
        ),
      )}
    </>
  );
};
