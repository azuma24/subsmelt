import type { KeyboardEvent, ReactNode, Ref } from "react";
import { Icon, type IconName } from "./Icon";

interface ActionButtonProps {
  children: ReactNode;
  onClick: () => void;
  className?: string;
  variant?: "primary" | "success" | "danger" | "ghost" | "warning" | "attention" | "quiet";
  size?: "sm" | "md";
  disabled?: boolean;
  busy?: boolean;
  autoFocus?: boolean;
  describedBy?: string;
  ref?: Ref<HTMLButtonElement>;
}

// A held Enter repeats its keydown, and a button that keeps focus would take
// each repeat as another press once its request has answered.
function ignoreHeldEnter(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.repeat && event.key === "Enter") event.preventDefault();
}

export function ActionButton({
  children,
  onClick,
  className = "",
  variant = "primary",
  size = "md",
  disabled = false,
  busy = false,
  autoFocus,
  describedBy,
  ref,
}: ActionButtonProps) {
  const cls = {
    primary: "bg-accent hover:brightness-110 text-accent-text",
    success: "bg-success hover:brightness-110 text-accent-text font-semibold",
    danger: "bg-transparent text-danger border border-danger-line hover:bg-danger-soft",
    ghost: "bg-surface-raised hover:bg-surface-highlight text-text border border-border",
    warning: "bg-warning-soft hover:brightness-110 text-warning border border-warning-line",
    attention: "bg-warning hover:brightness-110 text-accent-text font-semibold",
    quiet: "bg-transparent hover:bg-surface-highlight text-text",
  }[variant];
  const sizeCls = size === "sm" ? "px-3 py-2 text-xs" : "px-4 py-3 text-sm";
  return (
    // A busy button stays focusable: disabling it would drop the keyboard's focus to the page while its request runs.
    <button
      ref={ref}
      type="button"
      onClick={busy ? undefined : onClick}
      onKeyDown={ignoreHeldEnter}
      // biome-ignore lint/a11y/noAutofocus: a step that replaces the one holding focus hands it to its own action
      autoFocus={autoFocus}
      disabled={disabled}
      aria-disabled={busy || undefined}
      aria-describedby={describedBy}
      className={`inline-flex min-h-touch items-center justify-center gap-2 rounded-sm text-center font-medium leading-6 transition-colors disabled:cursor-not-allowed disabled:opacity-45 aria-disabled:cursor-not-allowed aria-disabled:opacity-45 ${sizeCls} ${cls} ${className}`}
    >
      {children}
    </button>
  );
}

export type IconButtonVariant = "ghost" | "outline" | "danger";

const ICON_BUTTON_CLS: Record<IconButtonVariant, string> = {
  ghost: "text-muted hover:bg-surface-raised hover:text-text",
  outline: "border border-border bg-surface-raised text-muted hover:bg-surface-highlight hover:text-text",
  danger: "text-danger hover:bg-danger-soft",
};

interface IconButtonProps {
  icon: IconName;
  /** The accessible name, also shown as the tooltip. */
  label: string;
  onClick?: () => void;
  variant?: IconButtonVariant;
  disabled?: boolean;
  /** For a toggle: whether it is on. */
  pressed?: boolean;
  expanded?: boolean;
  controls?: string;
  ref?: Ref<HTMLButtonElement>;
  className?: string;
  type?: "button" | "submit";
}

/** A square, touch-sized button that is only an icon, with its name for assistive tech. */
export function IconButton({
  icon,
  label,
  onClick,
  variant = "ghost",
  disabled = false,
  pressed,
  expanded,
  controls,
  ref,
  className = "",
  type = "button",
}: IconButtonProps) {
  return (
    <button
      ref={ref}
      type={type}
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      aria-expanded={expanded}
      aria-controls={controls}
      className={`inline-flex min-h-touch min-w-touch shrink-0 items-center justify-center rounded-sm transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${ICON_BUTTON_CLS[variant]} ${className}`}
    >
      <Icon name={icon} />
    </button>
  );
}
