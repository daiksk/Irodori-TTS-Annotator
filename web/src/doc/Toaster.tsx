import { useToast } from "../store/toast";

export function Toaster() {
  const toasts = useToast((s) => s.toasts);
  const dismiss = useToast((s) => s.dismiss);
  if (toasts.length === 0) return null;
  return (
    <div className="toaster" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className="toast" style={{ ["--ttl" as string]: `${t.ttl}ms` }}>
          <span>{t.message}</span>
          {t.action && (
            <button
              className="link"
              onClick={() => {
                t.action!.run();
                dismiss(t.id);
              }}
            >
              {t.action.label}
            </button>
          )}
          <button className="toast-x" aria-label="閉じる" onClick={() => dismiss(t.id)}>
            ×
          </button>
          <i className="toast-bar" aria-hidden="true" />
        </div>
      ))}
    </div>
  );
}
