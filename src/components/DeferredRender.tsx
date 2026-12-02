import { Suspense, useEffect, useRef, useState, type ReactNode } from "react";

interface DeferredRenderProps {
  children: ReactNode;
  minHeight?: number;
}

/**
 * Mount non-critical homepage content shortly before it enters the viewport.
 * Keeping the placeholder height stable prevents layout shifts while chunks load.
 */
export default function DeferredRender({ children, minHeight = 0 }: DeferredRenderProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [isNearViewport, setIsNearViewport] = useState(false);

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;

    if (typeof IntersectionObserver === "undefined") {
      setIsNearViewport(true);
      return;
    }

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setIsNearViewport(true);
          observer.disconnect();
        }
      },
      { rootMargin: "700px 0px" }
    );

    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return (
    <div ref={containerRef} style={!isNearViewport && minHeight > 0 ? { minHeight } : undefined}>
      {isNearViewport ? <Suspense fallback={null}>{children}</Suspense> : null}
    </div>
  );
}
