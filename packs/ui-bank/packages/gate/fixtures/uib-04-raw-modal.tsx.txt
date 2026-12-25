export function CustomerModal({ open, children }: { open: boolean; children: React.ReactNode }) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 bg-[var(--siso-scrim)]">
      <section className="ml-auto h-full w-96">{children}</section>
    </div>
  );
}
