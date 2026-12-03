import clsx from "clsx";
import { useId } from "react";
import type { ComponentPropsWithRef } from "react";
import styles from "./TextField.module.css";

export interface TextFieldProps extends Omit<
  ComponentPropsWithRef<"input">,
  "value" | "onChange" | "children"
> {
  label: string;
  /**
   * The text, controlled. Leave `value` out for an uncontrolled field read through a ref:
   * for a secret that must never sit in component state.
   */
  value?: string;
  onChange?: (value: string) => void;
  /** Inline validation message; marks the field invalid and describes it. */
  error?: string;
  /** Keeps the label for assistive tech only (e.g. a filter field with a placeholder). */
  hideLabel?: boolean;
}

export function TextField({
  label,
  value,
  onChange,
  error,
  hideLabel = false,
  id,
  className,
  "aria-describedby": describedBy,
  ...rest
}: TextFieldProps) {
  const generatedId = useId();
  const inputId = id ?? generatedId;
  const errorId = `${inputId}-error`;

  return (
    <div className={clsx(styles.field, className)}>
      <label htmlFor={inputId} className={hideLabel ? styles.srOnly : styles.label}>
        {label}
      </label>
      <input
        // Git names and paths: never autocorrect or capitalize
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        autoComplete="off"
        {...rest}
        id={inputId}
        {...(value === undefined ? {} : { value })}
        onChange={(event) => onChange?.(event.target.value)}
        aria-invalid={error ? true : undefined}
        aria-describedby={clsx(describedBy, error && errorId) || undefined}
        className={clsx(styles.input, error && styles.invalid)}
      />
      {error && (
        <p id={errorId} className={styles.error}>
          {error}
        </p>
      )}
    </div>
  );
}
