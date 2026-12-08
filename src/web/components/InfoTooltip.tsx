import { useCallback, useEffect, useId, useRef, useState } from "react";

export interface TooltipOutcomes {
  pass: string;
  fail: string;
  skip?: string;
}

export interface InfoTooltipProps {
  label?: string;
  title: string;
  command?: string;
  description: string;
  outcomes?: TooltipOutcomes;
}

/**
 * Accessible `?` help badge that shows a fixed-position explanatory popover
 * clamped to the viewport so table `overflow-x: auto` containers never clip it.
 */
export function InfoTooltip({
  label,
  title,
  command,
  description,
  outcomes,
}: InfoTooltipProps) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number; flipped: boolean }>({
    top: 0,
    left: 0,
    flipped: false,
  });
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const tooltipId = useId();

  const updatePosition = useCallback(() => {
    const el = btnRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const width = 330;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const left = Math.max(12, Math.min(vw - width - 12, rect.left + rect.width / 2 - width / 2));
    const showAbove = rect.bottom + 240 > vh && rect.top > 240;
    const top = showAbove ? Math.max(12, rect.top - 8) : Math.min(vh - 12, rect.bottom + 8);
    setCoords({ top, left, flipped: showAbove });
  }, []);

  const show = () => {
    updatePosition();
    setOpen(true);
  };

  const hide = () => setOpen(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onScrollOrResize = () => updatePosition();
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScrollOrResize, true);
    window.addEventListener("resize", onScrollOrResize);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [open, updatePosition]);

  return (
    <span
      className="tooltip-anchor"
      onMouseEnter={show}
      onMouseLeave={hide}
      onClick={(e) => e.stopPropagation()}
    >
      {label && <span>{label}</span>}
      <button
        ref={btnRef}
        type="button"
        className="help-badge"
        aria-label={`Explain ${title}`}
        aria-describedby={open ? tooltipId : undefined}
        onFocus={show}
        onBlur={hide}
        onClick={(e) => {
          e.stopPropagation();
          if (open) hide();
          else show();
        }}
      >
        ?
      </button>
      {open && (
        <div
          id={tooltipId}
          role="tooltip"
          className={`tooltip-popover ${coords.flipped ? "flipped" : ""}`}
          style={{ top: coords.top, left: coords.left }}
        >
          <div className="tooltip-title">{title}</div>
          {command && <div className="tooltip-cmd mono">{command}</div>}
          <div className="tooltip-desc">{description}</div>
          {outcomes && (
            <div className="tooltip-outcomes">
              <div className="tooltip-outcome">
                <span className="pill pass">PASS</span>
                <span>{outcomes.pass}</span>
              </div>
              <div className="tooltip-outcome">
                <span className="pill fail">FAIL</span>
                <span>{outcomes.fail}</span>
              </div>
              {outcomes.skip && (
                <div className="tooltip-outcome">
                  <span className="pill skip">SKIP</span>
                  <span>{outcomes.skip}</span>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </span>
  );
}
