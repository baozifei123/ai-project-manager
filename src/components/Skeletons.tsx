export function PageViewSkeleton() {
  return (
    <div
      data-testid="page-view-skeleton"
      className="flex h-full flex-col gap-4 overflow-hidden p-6"
    >
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="pm-skeleton h-6 w-36 rounded-lg" />
          <div className="pm-skeleton h-5 w-16 rounded-full" />
        </div>
        <div className="flex items-center gap-2">
          <div className="pm-skeleton h-7 w-40 rounded-lg" />
          <div className="pm-skeleton h-7 w-20 rounded-lg" />
        </div>
      </div>

      <div className="pm-skeleton h-9 w-full rounded-xl" />

      <div className="flex-1 space-y-2.5 overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
        {Array.from({ length: 7 }).map((_, idx) => (
          <div
            key={idx}
            className="flex items-center justify-between gap-4 py-1.5"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <div className="pm-skeleton h-2 w-2 shrink-0 rounded-full" />
              <div
                className="pm-skeleton h-4 rounded-md"
                style={{ width: `${32 + ((idx * 17) % 34)}%` }}
              />
            </div>
            <div className="pm-skeleton h-3.5 w-44 rounded-md opacity-75" />
            <div className="pm-skeleton h-3.5 w-14 rounded-md opacity-60" />
          </div>
        ))}
      </div>
    </div>
  );
}
