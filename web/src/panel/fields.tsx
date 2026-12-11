import { useEffect, useState, type ReactNode } from "react";

/** 空欄は null（サーバーの既定に任せる）。 */
export function NullableNumber(props: {
  value: number | null;
  onChange: (v: number | null) => void;
  placeholder?: string;
  step?: number;
  min?: number;
  max?: number;
  integer?: boolean;
}) {
  const [text, setText] = useState(props.value === null ? "" : String(props.value));
  useEffect(() => {
    setText(props.value === null ? "" : String(props.value));
  }, [props.value]);
  return (
    <input
      className="num"
      type="number"
      inputMode="decimal"
      value={text}
      placeholder={props.placeholder ?? "既定"}
      step={props.step}
      min={props.min}
      max={props.max}
      onChange={(e) => {
        setText(e.target.value);
        if (e.target.value.trim() === "") return props.onChange(null);
        const n = Number(e.target.value);
        if (Number.isFinite(n)) props.onChange(props.integer ? Math.round(n) : n);
      }}
    />
  );
}

export function Field(props: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label" title={props.hint}>
        {props.label}
      </span>
      {props.children}
    </label>
  );
}

export function Segmented<T extends string>(props: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div className="segmented" role="radiogroup" aria-label={props.label}>
      {props.options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={props.value === o.value}
          className={props.value === o.value ? "seg on" : "seg"}
          onClick={() => props.onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
