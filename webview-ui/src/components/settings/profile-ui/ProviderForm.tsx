import type { HTMLAttributes } from "react"
import { cn } from "@/lib/utils"
import "./provider-form.css"

/** Owns spacing between settings; ProfileSection and ProfileDisclosure mark groups. */
export function ProviderForm({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
    return <div className={cn("provider-form", className)} {...props} />
}
