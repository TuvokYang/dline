export interface UiPreviewCard {
    readonly previewId: string
    readonly versionId: string
    readonly title: string
    readonly framework: "html" | "react" | "vue" | "angular"
}
