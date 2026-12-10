import { useState } from "react";

import { shorten } from "../format";

interface CopyableProps {
  value: string;
  label?: string;
  href?: string;
  head?: number;
  tail?: number;
}

/** Shortened monospace identifier with a copy button and optional link. */
export function Copyable({ value, label, href, head = 14, tail = 6 }: CopyableProps) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard unavailable (permissions): leave the value selectable
    }
  }

  const text = shorten(value, head, tail);
  return (
    <span className="copyable" title={value}>
      {label ? <span className="copyable-label">{label}</span> : null}
      {href ? (
        <a href={href} target="_blank" rel="noreferrer" className="mono">
          {text}
        </a>
      ) : (
        <span className="mono">{text}</span>
      )}
      <button type="button" className="copy-btn" onClick={copy} aria-label={`Copy ${label ?? value}`}>
        {copied ? "Copied" : "Copy"}
      </button>
    </span>
  );
}
