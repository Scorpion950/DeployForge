import { useEffect, useRef } from 'react';

interface ParticleFieldProps {
  className?: string;
  paused?: boolean;
  density?: number;
}

interface StarParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  alpha: number;
  tint: 'blue' | 'orange';
}

export function ParticleField({
  className = '',
  paused = false,
  density = 38,
}: ParticleFieldProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) {
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return;
    }

    const prefersReducedMotion =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    let visible = true;
    let frameId = 0;

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.floor(rect.width * dpr));
      canvas.height = Math.max(1, Math.floor(rect.height * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();

    const particles: StarParticle[] = Array.from({ length: density }, (_, idx) => ({
      x: (idx * 73) % 100 / 100,
      y: (idx * 41) % 100 / 100,
      vx: ((idx % 5) - 2) * 0.000045,
      vy: -0.00003 - (idx % 4) * 0.000015,
      size: idx % 4 === 0 ? 1.6 : 1.05,
      alpha: 0.16 + ((idx % 5) * 0.08),
      tint: idx % 7 === 0 ? 'orange' : 'blue',
    }));

    const draw = () => {
      const width = canvas.clientWidth || canvas.width;
      const height = canvas.clientHeight || canvas.height;
      ctx.clearRect(0, 0, width, height);

      for (const p of particles) {
        if (!prefersReducedMotion && !paused) {
          p.x = (p.x + p.vx + 1) % 1;
          p.y = (p.y + p.vy + 1) % 1;
        }
        ctx.beginPath();
        ctx.arc(p.x * width, p.y * height, p.size, 0, Math.PI * 2);
        ctx.fillStyle =
          p.tint === 'orange'
            ? `rgba(255, 100, 31, ${p.alpha})`
            : `rgba(66, 133, 255, ${p.alpha})`;
        ctx.fill();
      }
    };

    const tick = () => {
      if (visible && !paused && !prefersReducedMotion) {
        draw();
        frameId = window.requestAnimationFrame(tick);
      }
    };

    draw();

    const observer =
      typeof window.IntersectionObserver === 'function'
        ? new window.IntersectionObserver(
            (entries) => {
              visible = Boolean(entries[0]?.isIntersecting);
              if (visible && !paused && !prefersReducedMotion) {
                window.cancelAnimationFrame(frameId);
                frameId = window.requestAnimationFrame(tick);
              }
            },
            { threshold: 0.02 },
          )
        : null;
    observer?.observe(canvas);

    window.addEventListener('resize', resize);
    if (!prefersReducedMotion && !paused) {
      frameId = window.requestAnimationFrame(tick);
    }

    return () => {
      window.cancelAnimationFrame(frameId);
      window.removeEventListener('resize', resize);
      observer?.disconnect();
    };
  }, [paused, density]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className={`pointer-events-none h-full w-full ${className}`}
    />
  );
}
