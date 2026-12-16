import React, { useState } from 'react';
import { motion, type TargetAndTransition } from 'framer-motion';

export interface SwitchProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  activeColor?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
  className?: string;
  style?: React.CSSProperties;
  title?: string;
  stopPropagation?: boolean;
  whileTap?: TargetAndTransition;
  children?: React.ReactNode;
}

export const Switch: React.FC<SwitchProps> = ({
  checked,
  onCheckedChange,
  disabled = false,
  activeColor = 'bg-[#10B981]',
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  'aria-describedby': ariaDescribedBy,
  className,
  style,
  title,
  stopPropagation = false,
  whileTap,
  children,
}) => {
  const [isPressed, setIsPressed] = useState(false);

  const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (stopPropagation) {
      event.stopPropagation();
    }
    if (!disabled) {
      onCheckedChange(!checked);
    }
  };

  if (children !== undefined) {
    return (
      <motion.button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        disabled={disabled}
        title={title}
        whileTap={disabled ? undefined : whileTap}
        onClick={handleClick}
        style={style}
        className={`focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-[#0071E3] ${className ?? ''}`}
      >
        {children}
      </motion.button>
    );
  }

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      aria-describedby={ariaDescribedBy}
      disabled={disabled}
      title={title}
      onPointerDown={() => !disabled && setIsPressed(true)}
      onPointerUp={() => setIsPressed(false)}
      onPointerCancel={() => setIsPressed(false)}
      onPointerLeave={() => setIsPressed(false)}
      onClick={handleClick}
      style={style}
      className={`relative inline-flex h-[30px] w-[50px] shrink-0 items-center rounded-full p-[3px] transition-colors duration-250 ease-out focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-[#0071E3] ${
        checked ? activeColor : 'bg-[#E5E7EB] dark:bg-[#2C303E]'
      } ${disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'} ${className ?? ''}`}
    >
      <motion.span
        animate={{
          x: checked ? (isPressed ? 17 : 20) : 0,
          width: isPressed ? 27 : 24,
        }}
        transition={{
          type: 'spring',
          stiffness: 700,
          damping: 35,
          mass: 0.8,
        }}
        className="pointer-events-none block h-[24px] rounded-full bg-white shadow-[0_2px_5px_rgba(0,0,0,0.18),0_1px_1px_rgba(0,0,0,0.1)] ring-0.5 ring-black/[0.04]"
      />
    </button>
  );
};
