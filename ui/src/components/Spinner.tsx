/** A small busy indicator. Decorative: the surrounding control or region announces the state. */
export function Spinner({ size = 16 }: { size?: number }) {
  return <span className="spinner" aria-hidden="true" style={{ width: size, height: size }} />;
}

/** Grey placeholder lines while a list or pane loads. */
export function Skeleton({ lines = 3, label = "Loading" }: { lines?: number; label?: string }) {
  return (
    <div className="skeleton" role="status" aria-live="polite">
      <span className="visually-hidden">{label}</span>
      {Array.from({ length: lines }, (_, index) => (
        <span key={index} className="skeleton-line" aria-hidden="true" style={{ width: `${90 - ((index * 17) % 40)}%` }} />
      ))}
    </div>
  );
}

/** Skeleton rows shaped like list rows. */
export function SkeletonRows({ rows = 4, label = "Loading" }: { rows?: number; label?: string }) {
  return (
    <div role="status" aria-live="polite">
      <span className="visually-hidden">{label}</span>
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="skeleton-row" aria-hidden="true">
          <span className="skeleton-line" style={{ width: "55%" }} />
          <span className="skeleton-line" style={{ width: "80%" }} />
          <span className="skeleton-line" style={{ width: "35%" }} />
        </div>
      ))}
    </div>
  );
}
