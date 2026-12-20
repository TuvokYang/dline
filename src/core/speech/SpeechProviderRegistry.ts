import { SpeechError, type SpeechProvider } from "./contracts"

/** Provider-level speech registry; a provider owns its request contract and pricing. */
export class SpeechProviderRegistry {
    private readonly providers = new Map<string, SpeechProvider>()

    register(provider: SpeechProvider): void {
        const providerId = provider.providerId.trim()
        if (!providerId) {
            throw new SpeechError({
                code: "provider_error",
                message: "Speech provider ID must not be empty.",
                retryable: false,
            })
        }
        if (this.providers.has(providerId)) {
            throw new SpeechError({
                code: "provider_already_registered",
                message: `A speech provider is already registered for "${providerId}".`,
                retryable: false,
            })
        }
        this.providers.set(providerId, provider)
    }

    has(providerId: string): boolean {
        return this.providers.has(providerId)
    }

    get(providerId: string): SpeechProvider | undefined {
        return this.providers.get(providerId)
    }

    require(providerId: string): SpeechProvider {
        const provider = this.providers.get(providerId)
        if (!provider) {
            throw new SpeechError({
                code: "provider_not_registered",
                message: `No speech provider is registered for "${providerId}".`,
                retryable: false,
            })
        }
        return provider
    }

    list(): SpeechProvider[] {
        return [...this.providers.values()]
    }
}
