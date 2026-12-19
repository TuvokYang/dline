import type { CSSProperties } from "react"

// Curves cross the cards to show the blur independently of the glass tint.
export const notificationDesktop: CSSProperties = {
    background: [
        "radial-gradient(ellipse 75% 105% at 108% 125%, #7b91ec 28%, #bcbdfb 63%, #f2eaff 64%, transparent 75%)",
        "radial-gradient(ellipse 88% 115% at -8% -28%, #b9ecfb 40%, #77b5fa 70%, #d1eeff 70.5%, transparent 86%)",
        "radial-gradient(ellipse 65% 120% at 14% 135%, #6eaff6 28%, #7cdbde 58%, #d2f8ff 59%, transparent 79%)",
        "linear-gradient(116deg, #b6e6ff, #9caef5 52%, #efdcff 85%)",
    ].join(","),
    color: "#17263b",
    fontFamily: '"Segoe UI", "Microsoft YaHei UI", sans-serif',
    lineHeight: 1.45,
}
