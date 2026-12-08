import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { InlineCodeText } from "./InlineCodeText.tsx";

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
 * Accessible `?` help badge that portals a fixed-position popover to `document.body`
 * so table header `white-space: nowrap` and `overflow-x: auto` never clip or unwrap it.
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
    const width = Math.min(340, Math.max(240, window.innerWidth - 24));
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const left = Math.max(12, Math.min(vw - width - 12, rect.left + rect.width / 2 - width / 2));
    const showAbove = rect.bottom + 260 > vh && rect.top > 260;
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

  const popover =
    open && typeof document !== "undefined"
      ? createPortal(
          <div
            id={tooltipId}
            role="tooltip"
            className={`tooltip-popover ${coords.flipped ? "flipped" : ""}`}
            style={{ top: coords.top, left: coords.left }}
          >
            <div className="tooltip-title">
              <InlineCodeText text={title} />
            </div>
            {command && <div className="tooltip-cmd mono">{command}</div>}
            <div className="tooltip-desc">
              <InlineCodeText text={description} />
            </div>
            {outcomes && (
              <div className="tooltip-outcomes">
                <div className="tooltip-outcome">
                  <span className="pill pass">PASS</span>
                  <span>
                    <InlineCodeText text={outcomes.pass} />
                  </span>
                </div>
                <div className="tooltip-outcome">
                  <span className="pill fail">FAIL</span>
                  <span>
                    <InlineCodeText text={outcomes.fail} />
                  </span>
                </div>
                {outcomes.skip && (
                  <div className="tooltip-outcome">
                    <span className="pill skip">SKIP</span>
                    <span>
                      <InlineCodeText text={outcomes.skip} />
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>,
          document.body,
        )
      : null;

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
      {popover}
    </span>
  );
}
