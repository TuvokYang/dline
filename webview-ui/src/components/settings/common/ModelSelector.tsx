import { VSCodeOption } from "@vscode/webview-ui-toolkit/react"
import { type FormEventHandler, type KeyboardEvent, useId } from "react"
import styled from "styled-components"
import { LocalizedDropdown, LocalizedOption } from "@/components/common/LocalizedDropdown"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ProfileField } from "../profile-ui"
import { type ModelRefresh, ModelRefreshButton } from "./ModelRefreshButton"

/**
 * Container for dropdowns that ensures proper z-index handling
 * This is necessary to ensure dropdown opens downward
 */
export const DropdownContainer = styled.div.attrs<{ zIndex?: number }>(({ zIndex }) => ({
    style: {
        zIndex: zIndex || 1000,
    },
}))`
	position: relative;

	/**
	 * The toolkit's \`vscode-dropdown\` renders inside a shadow root whose
	 * stylesheet resolves \`--vscode-dropdown-*\` at the host element. A value
	 * written on \`document.documentElement\` does not cross that boundary, so the
	 * host would keep falling back to the toolkit's own dark defaults in every
	 * theme. Declaring the three properties on the host itself is what makes the
	 * control follow the surrounding theme.
	 */
	& vscode-dropdown {
		--vscode-dropdown-background: var(--vscode-input-background, #3c3c3c);
		--vscode-dropdown-foreground: var(--vscode-input-foreground, #cccccc);
		--vscode-dropdown-border: var(--vscode-input-border, #3c3c3c);
	}

	// Force dropdowns to open downward
	& vscode-dropdown::part(listbox) {
		position: absolute !important;
		top: 100% !important;
		bottom: auto !important;
	}
`

/**
 * Props for the ModelSelector component
 */
interface ModelSelectorProps {
    models: Record<string, { id: string }>
    selectedModelId: string | undefined
    onChange: ((e: Event) => unknown) & FormEventHandler<HTMLElement>
    zIndex?: number
    label?: string
    refresh: ModelRefresh
}

/*
OG Saoud Note:

	VSCodeDropdown has an open bug where dynamically rendered options don't auto select the provided value prop. You can see this for yourself by comparing  it with normal select/option elements, which work as expected.
	https://github.com/microsoft/vscode-webview-ui-toolkit/issues/433

	In our case, when the user switches between providers, we recalculate the selectedModelId depending on the provider, the default model for that provider, and a modelId that the user may have selected. Unfortunately, the VSCodeDropdown component wouldn't select this calculated value, and would default to the first "Select a model..." option instead, which makes it seem like the model was cleared out when it wasn't.

	As a workaround, we create separate instances of the dropdown for each provider, and then conditionally render the one that matches the current provider.
	*/

/**
 * A reusable component for selecting models from a dropdown
 */
export const ModelSelector = ({ models, selectedModelId, onChange, zIndex, label: customLabel, refresh }: ModelSelectorProps) => {
    const { t } = useUiTranslation()
    const label = customLabel ?? t("settings.ui.model")
    const inputId = useId()
    return (
        <ProfileField className="profile-model-picker" htmlFor={inputId} label={label}>
            <div className="flex min-w-0 items-start gap-1.5">
                <DropdownContainer className="dropdown-container min-w-0 flex-1" zIndex={zIndex}>
                    <LocalizedDropdown
                        aria-label={label}
                        className="min-h-7 w-full"
                        id={inputId}
                        onChange={onChange}
                        onFocus={refresh.onOpen}
                        onKeyDown={(event: KeyboardEvent<HTMLElement>) => {
                            if (event.key === "Enter" || event.key === " " || event.key === "ArrowDown") refresh.onOpen()
                        }}
                        onPointerDown={refresh.onOpen}
                        selectedLabel={
                            selectedModelId === ""
                                ? t("settings.ui.selectModel")
                                : selectedModelId !== undefined && Object.keys(models).includes(selectedModelId)
                                  ? selectedModelId
                                  : undefined
                        }
                        value={selectedModelId}>
                        <LocalizedOption label={t("settings.ui.selectModel")} value="" />
                        {Object.keys(models).map((modelId) => (
                            <VSCodeOption className="max-w-full break-words whitespace-normal" key={modelId} value={modelId}>
                                {modelId}
                            </VSCodeOption>
                        ))}
                    </LocalizedDropdown>
                </DropdownContainer>
                <ModelRefreshButton onRefresh={refresh.onRefresh} refreshing={refresh.refreshing} />
            </div>
        </ProfileField>
    )
}
