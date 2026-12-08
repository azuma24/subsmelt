import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "../../i18n";
import { ActionButton, Field } from "../../ui/primitives";
import { useAskBeforeLeaving } from "./committed-input";

/**
 * Moves to another server that wait, unsent, for that server's secret: a saved
 * key or token is never sent to another server. Closing the page asks first
 * while one waits. `onLeave` hears what still waited when the editor unmounted;
 * that arrives after its last render, so everything here reads a ref.
 */
export function useHeldMoves<T>(onLeave: (held: Record<string, T>) => void) {
  const [held, setHeldState] = useState<Record<string, T>>({});
  const heldRef = useRef(held);
  const setHeld = (next: Record<string, T>) => {
    heldRef.current = next;
    setHeldState(next);
  };
  const leave = useRef(onLeave);
  leave.current = onLeave;
  useEffect(() => () => leave.current(heldRef.current), []);
  useAskBeforeLeaving(Object.keys(held).length > 0);
  return {
    get: (key: string): T | undefined => heldRef.current[key],
    hold: (key: string, move: T) => setHeld({ ...heldRef.current, [key]: move }),
    release: (key: string) => {
      const { [key]: _released, ...rest } = heldRef.current;
      setHeld(rest);
    },
  };
}

/**
 * The secret for the server a setting now points to. Saving sends it with the
 * move in one request; Cancel or Escape keeps the old server. Leaving the field
 * saves nothing: a secret is sent only when the user says so.
 */
export function SecretForNewServer({
  label,
  help,
  required,
  onSave,
  onCancel,
}: {
  label: string;
  help: string;
  /** A cloud provider always needs a key; a local server or a Whisper backend may need none. */
  required: boolean;
  onSave: (secret: string) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [secret, setSecret] = useState("");
  const canSave = !required || secret.trim() !== "";
  const save = () => canSave && onSave(secret.trim());
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Enter" && !event.nativeEvent.isComposing) save();
    if (event.key === "Escape") onCancel();
  };
  return (
    <div className="space-y-2 rounded-sm border border-warning-line bg-warning-soft p-3">
      <Field label={label} value={secret} onChange={setSecret} onKeyDown={onKeyDown} type="password" help={help} />
      <div className="flex gap-2">
        <ActionButton size="sm" onClick={save} disabled={!canSave}>
          {t("common.save")}
        </ActionButton>
        <ActionButton variant="ghost" size="sm" onClick={onCancel}>
          {t("common.cancel")}
        </ActionButton>
      </div>
    </div>
  );
}
