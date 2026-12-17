interface ArchMarkProps {
  className?: string;
  /** 0..1 progress tracing upward from both base feet; 1 displays complete mark */
  traceProgress?: number;
  title?: string;
}

/**
 * Approved folded orange architectural arch mark with flat crown, angled shoulders,
 * symmetric open entry below, and three stacked structural cells on each folded wall.
 */
export function ArchMark({
  className = 'h-6 w-6',
  traceProgress = 1,
  title,
}: ArchMarkProps) {
  const clamped = Math.max(0.08, Math.min(1, traceProgress));
  const strokeDashTotal = 200;
  const dashOffset = strokeDashTotal * (1 - clamped);
  const innerOpacity = clamped > 0.28 ? Math.min(1, (clamped - 0.28) / 0.5) : 0.16;

  return (
    <svg
      viewBox="0 0 120 120"
      fill="none"
      className={className}
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      {title ? <title>{title}</title> : null}

      {/* Left architectural leg + folded crown shoulder */}
      <path
        d="M18 102V46L44 20H60"
        stroke="#FF641F"
        strokeWidth="4.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeDasharray={strokeDashTotal}
        strokeDashoffset={dashOffset}
        className="transition-[stroke-dashoffset] duration-300 ease-out motion-reduce:[stroke-dashoffset:0]"
      />

      {/* Right architectural leg + folded crown shoulder */}
      <path
        d="M102 102V46L76 20H60"
        stroke="#FF641F"
        strokeWidth="4.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeDasharray={strokeDashTotal}
        strokeDashoffset={dashOffset}
        className="transition-[stroke-dashoffset] duration-300 ease-out motion-reduce:[stroke-dashoffset:0]"
      />

      {/* Base feet and inner portal opening */}
      <path
        d="M18 102H40L52 86H68L80 102H102"
        stroke="#FF641F"
        strokeWidth="4.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        style={{ opacity: Math.max(0.35, innerOpacity) }}
        className="transition-opacity duration-300 motion-reduce:!opacity-100"
      />

      {/* Inner perspective folds and stacked cells */}
      <g
        stroke="#FF641F"
        strokeWidth="3.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        style={{ opacity: innerOpacity }}
        className="transition-opacity duration-300 motion-reduce:!opacity-100"
      >
        <path d="M40 102V46L52 34H68L80 46V102" />
        <path d="M52 34V86M68 34V86" />
        <path d="M18 46H40M80 46H102" />
        <path d="M18 64.5H40M80 64.5H102" />
        <path d="M18 83H40M80 83H102" />
        <path d="M40 64.5L52 51.3H68L80 64.5" />
        <path d="M40 83L52 68.7H68L80 83" />
      </g>
    </svg>
  );
}
