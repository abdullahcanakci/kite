import { useId } from "react";
import { PROJECT_COLORS } from "../lib/colors";

/** Preset swatches plus a custom colour badge that opens the system colour picker. */
export function ColorPicker({ value, onChange, label = "Colour" }: { value: string; onChange: (color: string) => void; label?: string }) {
  const labelId = useId();
  const current = value.toUpperCase();
  return (
    <div className="field">
      <span id={labelId} className="field-label">
        {label}
      </span>
      <div role="group" aria-labelledby={labelId} className="swatches">
        {PROJECT_COLORS.map((color) => (
          <button
            key={color.value}
            type="button"
            className="swatch"
            aria-label={color.name}
            title={color.name}
            aria-pressed={current === color.value.toUpperCase()}
            style={{ background: color.value }}
            onClick={() => onChange(color.value)}
          />
        ))}
        <label className="swatch-custom" title="Custom colour">
          <span className="swatch-custom-dot" aria-hidden="true" style={{ background: value }} />
          <span className="mono swatch-custom-text" aria-hidden="true">
            {current}
          </span>
          <input
            type="color"
            className="visually-hidden"
            aria-label={`Custom colour, now ${current}`}
            value={value.toLowerCase()}
            onChange={(event) => onChange(event.target.value.toUpperCase())}
          />
        </label>
      </div>
    </div>
  );
}
