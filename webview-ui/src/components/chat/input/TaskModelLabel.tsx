import { LayersIcon } from "lucide-react"
import { cn } from "@/lib/utils"

/** The composer's width, not the editor window's width, decides which label fits. */
export function TaskModelLabel({ model, overridden }: { model: string; overridden: boolean }) {
    return (
        <>
            <LayersIcon
                aria-hidden="true"
                className={cn("hidden size-[15px] shrink-0 @max-[430px]/composer:block", overridden && "text-link")}
            />
            <span className="min-w-0 max-w-32 truncate @max-[430px]/composer:hidden">{model}</span>
        </>
    )
}
