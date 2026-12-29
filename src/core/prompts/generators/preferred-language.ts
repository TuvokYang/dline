import { AUTO_LANGUAGE_PREFERENCE, resolveResponseLanguage } from "@shared/Languages"
import { getPrompt, renderPrompt } from "../i18n"

/** Builds the model's response preference without coupling it to the UI locale. */
export function buildPreferredLanguageInstructions(preference: string | undefined): string {
    const language = resolveResponseLanguage(preference)
    if (language === AUTO_LANGUAGE_PREFERENCE) return getPrompt("userInstructions", "automaticLanguage")
    return renderPrompt("userInstructions", "fixedLanguage", { LANGUAGE: language })
}
