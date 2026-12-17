import type { ReactNode } from 'react';
import { useScrollReveal } from '../landing/useScrollReveal';

export function BlurTextReveal({
  text,
  baseDelayMs = 80,
  staggerMs = 60,
  className = '',
}: {
  text: string;
  baseDelayMs?: number;
  staggerMs?: number;
  className?: string;
}) {
  const words = text.split(' ');

  return (
    <span className={className}>
      {words.map((word, idx) => (
        <span
          key={`${word}-${idx}`}
          className="df-hero-word"
          style={{ animationDelay: `${baseDelayMs + idx * staggerMs}ms` }}
        >
          {word}
          {idx < words.length - 1 ? '\u00A0' : ''}
        </span>
      ))}
    </span>
  );
}

export function ScrollRevealSection({
  children,
  className = '',
  delayMs = 0,
  immediate = false,
}: {
  children: ReactNode;
  className?: string;
  delayMs?: number;
  immediate?: boolean;
}) {
  const { ref, revealed } = useScrollReveal<HTMLDivElement>(immediate);

  return (
    <div
      ref={ref}
      data-revealed={revealed ? 'true' : 'false'}
      style={{ transitionDelay: `${delayMs}ms` }}
      className={`df-reveal-item ${className}`}
    >
      {children}
    </div>
  );
}
