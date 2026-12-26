import type { EventType, Status } from "@rewind/api/types";
import type { AnchorHTMLAttributes, ReactNode } from "react";
import { useEffect, useRef } from "react";
import { typeColor } from "./field.js";
import { navigate } from "./route.js";
import { statusName, typeName } from "./text.js";

/** A normal link, but it changes the screen without loading the page again. */
export function Link({ href, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  return (
    <a
      {...rest}
      href={href}
      onClick={(event) => {
        const other = event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
        if (event.button !== 0 || other) return;
        event.preventDefault();
        navigate(href);
      }}
    />
  );
}

/** The screen's heading. It takes the focus, so that screen readers start here. */
export function Title({ children, page, live }: { children: ReactNode; page: string; live?: boolean }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus({ preventScroll: true }), []);
  useEffect(() => void (document.title = `${page} – Rewind`), [page]);
  return (
    <h1 ref={heading} tabIndex={-1} {...(live && { "aria-live": "polite" })}>
      {children}
    </h1>
  );
}

export function TypeName({ type }: { type: EventType }) {
  return (
    <span className="type">
      <span className="swatch" style={{ background: typeColor[type] }} />
      {typeName(type)}
    </span>
  );
}

export function StatusName({ status }: { status: Status }) {
  return <span className={`status status-${status.toLowerCase()}`}>{statusName(status)}</span>;
}

export function Problem({ error, retry }: { error: Error; retry?: () => void }) {
  return (
    <div className="problem" role="alert">
      <p>{error.message}</p>
      {retry && (
        <button type="button" onClick={retry}>
          Try again
        </button>
      )}
    </div>
  );
}

export function Loading({ what }: { what: string }) {
  return (
    <p className="loading" role="status">
      Loading {what}…
    </p>
  );
}
