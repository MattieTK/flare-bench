import { useState, type MouseEvent } from "react";

interface ShareLinkButtonProps {
  url?: string;
  label?: string;
  className?: string;
}

export function ShareLinkButton({
  url,
  label = "Share Link",
  className = "btn btn-sm",
}: ShareLinkButtonProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    const resolved = url
      ? new URL(url, window.location.origin).toString()
      : window.location.href;
    try {
      await navigator.clipboard.writeText(resolved);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard permissions error
    }
  };

  return (
    <button type="button" className={className} onClick={handleCopy}>
      {copied ? "Link Copied!" : label}
    </button>
  );
}

interface SectionHashAnchorProps {
  hash: string;
  title?: string;
  onActivate?: () => void;
  onSetHash?: (hash: string, opts?: { replace?: boolean }) => void;
}

export function SectionHashAnchor({
  hash,
  title = "Copy direct section link",
  onActivate,
  onSetHash,
}: SectionHashAnchorProps) {
  const [copied, setCopied] = useState(false);
  const normalized = hash.replace(/^#+/, "");

  const handleClick = async (e: MouseEvent<HTMLAnchorElement>) => {
    e.stopPropagation();
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
      return;
    }
    e.preventDefault();
    onActivate?.();
    if (onSetHash) {
      onSetHash(normalized, { replace: true });
    } else {
      window.history.replaceState(null, "", `#${normalized}`);
    }
    try {
      const full = new URL(
        `${window.location.pathname}${window.location.search}#${normalized}`,
        window.location.origin,
      ).toString();
      await navigator.clipboard.writeText(full);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      // ignore clipboard permissions error
    }
  };

  return (
    <a
      href={`#${normalized}`}
      className="hash-anchor mono"
      title={copied ? "Section link copied!" : title}
      aria-label={title}
      onClick={handleClick}
    >
      {copied ? "✓" : "#"}
    </a>
  );
}
