import React from 'react';

// Emil Kowalski Design Engineering: Snappy 200ms ease-out transitions, subtle blur(2px) during transition
interface BlurRevealProps {
  children: React.ReactNode;
  delay?: number;
  duration?: number;
  className?: string;
  yOffset?: number;
}

export const BlurReveal: React.FC<BlurRevealProps> = ({
  children,
  delay = 0,
  duration = 0.2,
  className = '',
  yOffset = 4,
}) => {
  return (
    <div
      style={
        {
          '--blur-delay': `${delay}s`,
          '--blur-duration': `${duration}s`,
          '--blur-y': `${yOffset}px`,
        } as React.CSSProperties
      }
      className={`ab-blur-reveal ${className}`}
    >
      {children}
    </div>
  );
};

export const BlurTextReveal: React.FC<{
  text: string;
  className?: string;
  delay?: number;
}> = ({ text, className = '' }) => {
  return (
    <span className={className}>
      {text}
    </span>
  );
};
