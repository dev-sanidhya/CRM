"use client";

import { useState } from "react";

/** A number field that saves when it loses focus or on Enter. */
export function AutoSubmitNumber({
  action,
  name,
  defaultValue,
  label,
  placeholder,
}: {
  action: (formData: FormData) => void;
  name: string;
  defaultValue: number | null;
  label: string;
  placeholder?: string;
}) {
  const [initial] = useState(defaultValue == null ? "" : String(defaultValue));
  return (
    <form action={action}>
      <label className="block">
        <span className="mb-1 block text-xs text-faint">{label}</span>
        <input
          type="number"
          inputMode="numeric"
          min={1}
          name={name}
          defaultValue={initial}
          placeholder={placeholder}
          onBlur={(e) => {
            if (e.currentTarget.value !== initial) e.currentTarget.form?.requestSubmit();
          }}
          className="w-full rounded-xl border border-line bg-surface px-3 py-2 text-sm text-ink outline-none placeholder:text-faint focus:border-ink"
        />
      </label>
    </form>
  );
}
