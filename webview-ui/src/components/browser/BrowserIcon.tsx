import { cn } from "@/lib/utils"

export function BrowserIcon({ className }: { className?: string }) {
    return (
        <svg aria-hidden="true" className={cn("size-4 shrink-0", className)} fill="none" viewBox="0 0 16 16">
            <rect height="11.5" rx="2" stroke="currentColor" strokeWidth="1.25" width="12.5" x="1.75" y="2.25" />
            <path d="M1.75 5.25h12.5" stroke="currentColor" strokeWidth="1.25" />
            <circle cx="3.45" cy="3.78" fill="currentColor" r=".46" />
            <circle cx="5.05" cy="3.78" fill="currentColor" r=".46" />
            <path d="M4 8h8M4 10.5h5.5" stroke="currentColor" strokeLinecap="round" strokeWidth="1.25" />
        </svg>
    )
}
