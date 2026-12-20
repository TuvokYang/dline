import type { OpenAiServiceTier } from "@shared/storage/types"
import type { ComponentType, PropsWithChildren, SVGProps } from "react"

export type ServiceTierIconProps = SVGProps<SVGSVGElement>
export type ServiceTierIconComponent = ComponentType<ServiceTierIconProps>

type StandardServiceTierIconProps = PropsWithChildren<ServiceTierIconProps>

function StandardServiceTierIcon({ children, className, style, ...props }: StandardServiceTierIconProps) {
    return (
        <svg
            {...props}
            aria-hidden="true"
            className={className}
            fill="none"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="2"
            style={{
                display: "block",
                flex: "0 0 auto",
                fontSize: "inherit",
                height: "1em",
                width: "1em",
                ...style,
            }}
            viewBox="0 0 24 24"
            xmlns="http://www.w3.org/2000/svg">
            {children}
        </svg>
    )
}

export function AutoServiceTierIcon(props: ServiceTierIconProps) {
    return (
        <StandardServiceTierIcon {...props}>
            <circle cx="12" cy="12" r="10" />
            <path d="M8 16.5 12 7l4 9.5M9.5 13.5h5" />
        </StandardServiceTierIcon>
    )
}

export function DefaultServiceTierIcon(props: ServiceTierIconProps) {
    return (
        <StandardServiceTierIcon {...props}>
            <rect height="15" rx="3" width="19" x="2.5" y="4.5" />
            <path d="M7.5 12h9" strokeWidth="2.5" />
        </StandardServiceTierIcon>
    )
}

export function FlexServiceTierIcon(props: ServiceTierIconProps) {
    return (
        <StandardServiceTierIcon {...props}>
            <path d="M2 7v10M22 7v10M2 12h3l2.5-7 4.5 14 4.5-14 2.5 7h3" />
        </StandardServiceTierIcon>
    )
}

export function ScaleServiceTierIcon(props: ServiceTierIconProps) {
    return (
        <StandardServiceTierIcon {...props}>
            <path d="M3 20v-6h6V9h6V4h6v16Z" />
        </StandardServiceTierIcon>
    )
}

export function PriorityServiceTierIcon(props: ServiceTierIconProps) {
    return (
        <StandardServiceTierIcon {...props}>
            <path d="m4 11 8-7 8 7M4 20l8-7 8 7" strokeWidth="2.8" />
        </StandardServiceTierIcon>
    )
}

export function UltrafastServiceTierIcon(props: ServiceTierIconProps) {
    return (
        <StandardServiceTierIcon {...props}>
            <path d="M3 7h5M2 12h3M3 17h5" />
            <path d="M18 2 8 13h6l-3 9L22 10h-7Z" fill="currentColor" strokeWidth="1.5" />
        </StandardServiceTierIcon>
    )
}

export const SERVICE_TIER_ICONS = {
    auto: AutoServiceTierIcon,
    default: DefaultServiceTierIcon,
    flex: FlexServiceTierIcon,
    scale: ScaleServiceTierIcon,
    priority: PriorityServiceTierIcon,
    ultrafast: UltrafastServiceTierIcon,
} satisfies Record<OpenAiServiceTier, ServiceTierIconComponent>
