import { create } from "zustand";

export interface Toast {
  id: number;
  message: string;
  action?: { label: string; run: () => void };
  /** 消えるまでの ms */
  ttl: number;
}

interface ToastState {
  toasts: Toast[];
  push: (t: { message: string; action?: Toast["action"]; ttl?: number }) => number;
  dismiss: (id: number) => void;
}

let seq = 1;
const timers = new Map<number, ReturnType<typeof setTimeout>>();

export const useToast = create<ToastState>((set, get) => ({
  toasts: [],
  push({ message, action, ttl = 4000 }) {
    const id = seq++;
    set((s) => ({ toasts: [...s.toasts, { id, message, action, ttl }] }));
    timers.set(
      id,
      setTimeout(() => get().dismiss(id), ttl),
    );
    return id;
  },
  dismiss(id) {
    clearTimeout(timers.get(id));
    timers.delete(id);
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
  },
}));
