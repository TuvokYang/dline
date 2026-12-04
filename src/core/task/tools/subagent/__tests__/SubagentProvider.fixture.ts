function unexpectedProviderBuild(): never {
    throw new Error("Configure the expected provider factory for this subagent test")
}

export function createProviderFactories() {
    return {
        buildApiHandler: unexpectedProviderBuild,
        buildApiHandlerFromProfile: unexpectedProviderBuild,
    }
}
