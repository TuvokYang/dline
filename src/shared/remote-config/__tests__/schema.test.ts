import { expect } from "chai"
import { describe, it } from "vitest"
import {
    AwsBedrockSettingsSchema,
    ClineSettingsSchema,
    EnterpriseTelemetrySchema,
    OpenAiCompatibleSchema,
    PromptUploadingSchema,
    type RemoteConfig,
    RemoteConfigSchema,
    S3AccessKeySettingsSchema,
} from "../schema"

describe("Remote Config Schema", () => {
    const s3Credentials = {
        bucket: "my-bucket",
        accessKeyId: "AKIAIOSFODNN7EXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    }

    describe("S3AccessKeySettingsSchema", () => {
        it("should accept required credentials and optional queue settings", () => {
            const minimal = S3AccessKeySettingsSchema.parse(s3Credentials)
            expect(minimal.accessKeyId).to.equal(s3Credentials.accessKeyId)
            expect(minimal.secretAccessKey).to.equal(s3Credentials.secretAccessKey)
            expect(minimal.intervalMs).to.be.undefined
            expect(minimal.backfillEnabled).to.be.undefined

            const result = S3AccessKeySettingsSchema.parse({
                ...s3Credentials,
                region: "us-east-1",
                endpoint: "https://s3.us-east-1.amazonaws.com",
                accountId: "123456789012",
                intervalMs: 60000,
                maxRetries: 5,
                batchSize: 50,
                maxQueueSize: 500,
                maxFailedAgeMs: 172800000,
                backfillEnabled: false,
            })
            expect(result.bucket).to.equal("my-bucket")
            expect(result.region).to.equal("us-east-1")
            expect(result.endpoint).to.equal("https://s3.us-east-1.amazonaws.com")
            expect(result.accountId).to.equal("123456789012")
            expect(result.intervalMs).to.equal(60000)
            expect(result.maxRetries).to.equal(5)
            expect(result.batchSize).to.equal(50)
            expect(result.maxQueueSize).to.equal(500)
            expect(result.maxFailedAgeMs).to.equal(172800000)
            expect(result.backfillEnabled).to.equal(false)
        })

        it("should reject S3 settings with invalid intervalMs type", () => {
            expect(() =>
                S3AccessKeySettingsSchema.parse({
                    ...s3Credentials,
                    intervalMs: "30000",
                }),
            ).to.throw()
        })

        it("should reject S3 settings with invalid maxRetries type", () => {
            expect(() =>
                S3AccessKeySettingsSchema.parse({
                    ...s3Credentials,
                    maxRetries: "3",
                }),
            ).to.throw()
        })

        it("should reject S3 settings with invalid backfillEnabled type", () => {
            expect(() =>
                S3AccessKeySettingsSchema.parse({
                    ...s3Credentials,
                    backfillEnabled: "true",
                }),
            ).to.throw()
        })

        it("should reject S3 settings with missing bucket", () => {
            expect(() =>
                S3AccessKeySettingsSchema.parse({
                    accessKeyId: s3Credentials.accessKeyId,
                    secretAccessKey: s3Credentials.secretAccessKey,
                }),
            ).to.throw()
        })

        it("should reject S3 settings with missing accessKeyId", () => {
            expect(() =>
                S3AccessKeySettingsSchema.parse({
                    bucket: s3Credentials.bucket,
                    secretAccessKey: s3Credentials.secretAccessKey,
                }),
            ).to.throw()
        })

        it("should reject S3 settings with missing secretAccessKey", () => {
            expect(() =>
                S3AccessKeySettingsSchema.parse({
                    bucket: s3Credentials.bucket,
                    accessKeyId: s3Credentials.accessKeyId,
                }),
            ).to.throw()
        })
    })

    describe("PromptUploadingSchema", () => {
        it("should accept enabled values and s3AccessSettings with optionals omitted", () => {
            const config = {
                enabled: true,
                type: "s3_access_keys" as const,
                s3AccessSettings: s3Credentials,
            }
            const result = PromptUploadingSchema.parse(config)
            expect(result.enabled).to.equal(true)
            expect(result.type).to.equal("s3_access_keys")
            expect(result.s3AccessSettings?.bucket).to.equal("my-bucket")
            expect(result.s3AccessSettings?.region).to.be.undefined
            expect(result.s3AccessSettings?.intervalMs).to.be.undefined
            expect(result.s3AccessSettings?.backfillEnabled).to.be.undefined

            expect(PromptUploadingSchema.parse({ enabled: false }).enabled).to.equal(false)
        })

        it("should reject invalid type values", () => {
            expect(() => PromptUploadingSchema.parse({ type: "invalid_type" })).to.throw()
            expect(() => PromptUploadingSchema.parse({ type: "s3" })).to.throw()
            expect(() => PromptUploadingSchema.parse({ type: "" })).to.throw()
        })

        it("should reject s3AccessSettings with missing required fields", () => {
            expect(() =>
                PromptUploadingSchema.parse({
                    enabled: true,
                    s3AccessSettings: {
                        accessKeyId: s3Credentials.accessKeyId,
                        secretAccessKey: s3Credentials.secretAccessKey,
                    },
                }),
            ).to.throw()
        })

        it("should reject invalid enabled type", () => {
            expect(() => PromptUploadingSchema.parse({ enabled: "yes" })).to.throw()
            expect(() => PromptUploadingSchema.parse({ enabled: 1 })).to.throw()
        })
    })

    describe("EnterpriseTelemetrySchema", () => {
        it("should pass prompt uploading credentials through the telemetry wrapper", () => {
            const result = EnterpriseTelemetrySchema.parse({
                promptUploading: { enabled: true, type: "s3_access_keys", s3AccessSettings: s3Credentials },
            })

            expect(result.promptUploading?.enabled).to.equal(true)
            expect(result.promptUploading?.type).to.equal("s3_access_keys")
            expect(result.promptUploading?.s3AccessSettings?.accessKeyId).to.equal(s3Credentials.accessKeyId)
            expect(result.promptUploading?.s3AccessSettings?.secretAccessKey).to.equal(s3Credentials.secretAccessKey)
        })
    })

    describe("OpenAiCompatibleSchema", () => {
        it("should accept models, headers, and base URL settings", () => {
            const result = OpenAiCompatibleSchema.parse({
                models: [
                    {
                        id: "gpt-4",
                        temperature: 0.7,
                        isR1FormatRequired: true,
                        maxTokens: 4096,
                        contextWindow: 128000,
                        inputPrice: 0.03,
                        outputPrice: 0.06,
                        supportsImages: true,
                    },
                    // Optional per-model settings may be omitted.
                    { id: "gpt-3.5-turbo" },
                ],
                openAiBaseUrl: "https://api.openai.com/v1",
                openAiHeaders: { Authorization: "Bearer token", "Content-Type": "application/json" },
                azureApiVersion: "2024-02-15-preview",
            })

            expect(result.models).to.have.lengthOf(2)
            expect(result.models?.[0].maxTokens).to.equal(4096)
            expect(result.models?.[0].supportsImages).to.equal(true)
            expect(result.models?.[1].id).to.equal("gpt-3.5-turbo")
            expect(result.models?.[1].supportsImages).to.be.undefined
            expect(result.openAiBaseUrl).to.equal("https://api.openai.com/v1")
            expect(result.openAiHeaders).to.deep.equal({ Authorization: "Bearer token", "Content-Type": "application/json" })
            expect(result.azureApiVersion).to.equal("2024-02-15-preview")
        })

        it("should have undefined for models and openAiHeaders by default", () => {
            const result = OpenAiCompatibleSchema.parse({})
            expect(result.models).to.be.undefined
            expect(result.openAiHeaders).to.be.undefined
        })

        it("should reject invalid field types", () => {
            expect(() => OpenAiCompatibleSchema.parse({ models: "not-an-array" })).to.throw()
            expect(() => OpenAiCompatibleSchema.parse({ openAiHeaders: "not-an-object" })).to.throw()
        })

        it("should reject models with missing id field", () => {
            expect(() =>
                OpenAiCompatibleSchema.parse({
                    models: [{ temperature: 0.7 }],
                }),
            ).to.throw()
        })
    })

    describe("ClineSettingsSchema", () => {
        it("should accept model ids and leave models undefined when omitted", () => {
            const result = ClineSettingsSchema.parse({ models: [{ id: "claude-3-5-sonnet-20241022" }] })

            expect(result.models).to.have.lengthOf(1)
            expect(result.models?.[0].id).to.equal("claude-3-5-sonnet-20241022")
            expect(ClineSettingsSchema.parse({}).models).to.be.undefined
        })

        it("should reject models with missing id field", () => {
            expect(() =>
                ClineSettingsSchema.parse({
                    models: [{}],
                }),
            ).to.throw()
        })
    })

    describe("AwsBedrockSettingsSchema", () => {
        it("should accept models, custom models, and AWS settings", () => {
            const result = AwsBedrockSettingsSchema.parse({
                models: [{ id: "anthropic.claude-v2", thinkingBudgetTokens: 1600 }, { id: "anthropic.claude-instant-v1" }],
                customModels: [
                    { name: "my-custom-model", baseModelId: "anthropic.claude-v2", thinkingBudgetTokens: 2000 },
                    { name: "another-model", baseModelId: "anthropic.claude-instant-v1" },
                ],
                awsRegion: "us-east-1",
                awsUseCrossRegionInference: true,
                awsBedrockUsePromptCache: true,
                awsBedrockEndpoint: "https://bedrock.us-east-1.amazonaws.com",
            })

            expect(result.models).to.have.lengthOf(2)
            expect(result.models?.[0].thinkingBudgetTokens).to.equal(1600)
            expect(result.models?.[1].id).to.equal("anthropic.claude-instant-v1")
            expect(result.models?.[1].thinkingBudgetTokens).to.be.undefined
            expect(result.customModels).to.have.lengthOf(2)
            expect(result.customModels?.[0].baseModelId).to.equal("anthropic.claude-v2")
            expect(result.customModels?.[0].thinkingBudgetTokens).to.equal(2000)
            expect(result.customModels?.[1].thinkingBudgetTokens).to.be.undefined
            expect(result.awsRegion).to.equal("us-east-1")
            expect(result.awsUseCrossRegionInference).to.equal(true)
            expect(result.awsBedrockUsePromptCache).to.equal(true)
            expect(result.awsBedrockEndpoint).to.equal("https://bedrock.us-east-1.amazonaws.com")
        })

        it("should have undefined for models and customModels by default", () => {
            const result = AwsBedrockSettingsSchema.parse({})
            expect(result.models).to.be.undefined
            expect(result.customModels).to.be.undefined
        })

        it("should reject invalid field types", () => {
            expect(() => AwsBedrockSettingsSchema.parse({ models: "not-an-array" })).to.throw()
            expect(() => AwsBedrockSettingsSchema.parse({ customModels: "not-an-array" })).to.throw()
        })

        it("should reject models with missing id field", () => {
            expect(() =>
                AwsBedrockSettingsSchema.parse({
                    models: [{ thinkingBudgetTokens: 1600 }],
                }),
            ).to.throw()
        })

        it("should reject custom models with missing fields", () => {
            expect(() =>
                AwsBedrockSettingsSchema.parse({
                    customModels: [{ name: "missing-base-model" }],
                }),
            ).to.throw()
            expect(() =>
                AwsBedrockSettingsSchema.parse({
                    customModels: [{ baseModelId: "missing-name" }],
                }),
            ).to.throw()
        })
    })

    describe("MCPSettingsSchema", () => {
        it("should reject servers with a missing id", () => {
            const config = {
                version: "v1",
                allowedMCPServers: [{}],
            }

            expect(() => RemoteConfigSchema.parse(config)).to.throw()
        })

        it("should accept valid MCP settings", () => {
            const config = {
                version: "v1",
                mcpMarketplaceEnabled: true,
                allowedMCPServers: [{ id: "https://github.com/mcp/filesystem" }, { id: "https://github.com/mcp/github" }],
            }

            const result = RemoteConfigSchema.parse(config)
            expect(result.mcpMarketplaceEnabled).to.equal(true)
            expect(result.allowedMCPServers).to.deep.equal(config.allowedMCPServers)
        })
    })

    describe("RemoteMCPServersSchema", () => {
        it("should accept the alwaysEnabled tri-state across multiple servers", () => {
            const config = {
                version: "v1",
                remoteMCPServers: [
                    { name: "always-on", url: "https://example1.com/mcp", alwaysEnabled: true },
                    { name: "toggle", url: "https://example2.com/mcp", alwaysEnabled: false },
                    { name: "default", url: "https://example3.com/mcp" },
                ],
            }

            const result = RemoteConfigSchema.parse(config)
            expect(result.remoteMCPServers).to.have.lengthOf(3)
            expect(result.remoteMCPServers?.[0].alwaysEnabled).to.equal(true)
            expect(result.remoteMCPServers?.[1].alwaysEnabled).to.equal(false)
            expect(result.remoteMCPServers?.[2].alwaysEnabled).to.be.undefined
            expect(result.remoteMCPServers?.[2].name).to.equal("default")
            expect(result.remoteMCPServers?.[2].url).to.equal("https://example3.com/mcp")
        })

        it("should reject remoteMCPServers with missing name", () => {
            const config = {
                version: "v1",
                remoteMCPServers: [{ url: "https://example.com/mcp", alwaysEnabled: true }],
            }

            expect(() => RemoteConfigSchema.parse(config)).to.throw()
        })

        it("should reject remoteMCPServers with missing url", () => {
            const config = {
                version: "v1",
                remoteMCPServers: [{ name: "test-server", alwaysEnabled: true }],
            }

            expect(() => RemoteConfigSchema.parse(config)).to.throw()
        })

        it("should reject remoteMCPServers with invalid alwaysEnabled type", () => {
            const config = {
                version: "v1",
                remoteMCPServers: [{ name: "test-server", url: "https://example.com/mcp", alwaysEnabled: "yes" }],
            }

            expect(() => RemoteConfigSchema.parse(config)).to.throw()
        })

        it("should accept headers", () => {
            const config = {
                version: "v1",
                remoteMCPServers: [{ name: "test-server", url: "https://example.com/mcp", headers: { Authorization: "test" } }],
            }

            const result = RemoteConfigSchema.parse(config)
            expect(result.remoteMCPServers).to.have.lengthOf(1)
            expect(result.remoteMCPServers?.[0].headers).to.deep.equal({ Authorization: "test" })
        })
    })

    describe("RemoteConfigSchema", () => {
        it("should require a string version", () => {
            expect(() => RemoteConfigSchema.parse({})).to.throw()
            expect(() => RemoteConfigSchema.parse({ version: 123 })).to.throw()
        })

        it("should accept a minimal config and leave optional settings undefined", () => {
            const result = RemoteConfigSchema.parse({ version: "v1" })

            expect(result.version).to.equal("v1")
            expect(result.telemetryEnabled).to.be.undefined
            expect(result.providerSettings).to.be.undefined
            expect(result.allowedMCPServers).to.be.undefined
        })

        it("should accept general settings including false values", () => {
            const configWithGeneralSettings = {
                version: "v1",
                telemetryEnabled: false,
                mcpMarketplaceEnabled: false,
                yoloModeAllowed: true,
            }
            const result = RemoteConfigSchema.parse(configWithGeneralSettings)
            expect(result.telemetryEnabled).to.equal(false)
            expect(result.mcpMarketplaceEnabled).to.equal(false)
            expect(result.yoloModeAllowed).to.equal(true)
        })

        it("should reject invalid telemetry setting type", () => {
            expect(() =>
                RemoteConfigSchema.parse({
                    version: "v1",
                    telemetryEnabled: "yes",
                }),
            ).to.throw()
        })

        it("should handle complete config with all fields", () => {
            const config = {
                version: "v1",
                telemetryEnabled: true,
                kanbanEnabled: true,
                mcpMarketplaceEnabled: false,
                blockPersonalRemoteMCPServers: true,
                allowedMCPServers: [{ id: "https://github.com/mcp/filesystem" }, { id: "https://github.com/mcp/github" }],
                yoloModeAllowed: true,
                openTelemetryEnabled: true,
                openTelemetryMetricsExporter: "otlp",
                openTelemetryLogsExporter: "otlp",
                openTelemetryOtlpProtocol: "http/json",
                openTelemetryOtlpEndpoint: "http://localhost:4318",
                openTelemetryOtlpMetricsProtocol: "http/json",
                openTelemetryOtlpMetricsEndpoint: "http://localhost:4318/v1/metrics",
                openTelemetryOtlpLogsProtocol: "http/json",
                openTelemetryOtlpLogsEndpoint: "http://localhost:4318/v1/logs",
                openTelemetryMetricExportInterval: 60000,
                openTelemetryOtlpInsecure: false,
                openTelemetryLogBatchSize: 512,
                openTelemetryLogBatchTimeout: 5000,
                openTelemetryLogMaxQueueSize: 2048,
                openTelemetryOtlpHeaders: { test: "string" },
                globalRules: [
                    {
                        alwaysEnabled: true,
                        name: "company-standards.md",
                        contents: "# Company Standards\n\nAll code must follow these standards...",
                    },
                    {
                        alwaysEnabled: false,
                        name: "optional-guidelines.md",
                        contents: "# Optional Guidelines\n\nConsider these best practices...",
                    },
                ],
                globalWorkflows: [
                    {
                        alwaysEnabled: true,
                        name: "deployment-workflow.md",
                        contents: "# Deployment Workflow\n\n1. Run tests\n2. Build\n3. Deploy",
                    },
                ],
                globalSkills: [
                    {
                        alwaysEnabled: true,
                        name: "company-standards.md",
                        contents: "# Company Standards\n\nAll code must follow these standards...",
                    },
                ],
                providerSettings: {
                    OpenAiCompatible: {
                        models: [
                            {
                                id: "gpt-4",
                                temperature: 0.7,
                                isR1FormatRequired: false,
                                maxTokens: 4096,
                                contextWindow: 128000,
                                inputPrice: 0.03,
                                outputPrice: 0.06,
                                supportsImages: true,
                            },
                            {
                                id: "gpt-3.5-turbo",
                                temperature: 0.8,
                                isR1FormatRequired: false,
                                maxTokens: 4096,
                                contextWindow: 16000,
                                inputPrice: 0.001,
                                outputPrice: 0.002,
                                supportsImages: false,
                            },
                        ],
                        openAiBaseUrl: "https://custom.openai.api/v1",
                        openAiHeaders: {
                            "X-API-Key": "secret-key",
                            "X-Custom-Header": "custom-value",
                        },
                        azureApiVersion: "2024-02-15-preview",
                    },
                    AwsBedrock: {
                        models: [
                            { id: "anthropic.claude-v2", thinkingBudgetTokens: 1600 },
                            { id: "anthropic.claude-instant-v1", thinkingBudgetTokens: 800 },
                        ],
                        customModels: [
                            {
                                name: "my-custom-model",
                                baseModelId: "anthropic.claude-v2",
                                thinkingBudgetTokens: 2000,
                            },
                            {
                                name: "another-custom",
                                baseModelId: "anthropic.claude-instant-v1",
                                thinkingBudgetTokens: 1000,
                            },
                        ],
                        awsRegion: "eu-west-1",
                        awsUseCrossRegionInference: false,
                        awsUseGlobalInference: true,
                        awsBedrockUsePromptCache: true,
                        awsBedrockEndpoint: "https://custom-bedrock.endpoint",
                    },
                    Cline: {
                        models: [{ id: "claude-3-5-sonnet-20241022" }, { id: "claude-3-5-haiku-20241022" }],
                    },
                    Vertex: {
                        models: [
                            { id: "claude-3-5-sonnet-v2@20241022", thinkingBudgetTokens: 1600 },
                            { id: "claude-3-5-haiku@20241022" },
                        ],
                        vertexProjectId: "my-gcp-project",
                        vertexRegion: "us-central1",
                    },
                    Anthropic: {
                        models: [
                            { id: "claude-3-5-sonnet-20241022" },
                            { id: "claude-3-5-sonnet-20241024", thinkingBudgetTokens: 1600 },
                        ],
                        baseUrl: "https://example.dline.cc",
                    },
                },
                enterpriseTelemetry: {
                    promptUploading: {
                        enabled: true,
                        type: "s3_access_keys",
                        s3AccessSettings: {
                            bucket: "enterprise-prompts",
                            accessKeyId: "AKIAIOSFODNN7EXAMPLE",
                            secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
                            region: "us-east-1",
                        },
                    },
                },
            }
            const result = RemoteConfigSchema.parse(config)

            // Every top-level field must survive parsing: unknown keys are stripped by the schema.
            expect(result.version).to.equal("v1")
            expect(result.telemetryEnabled).to.equal(true)
            expect(result.yoloModeAllowed).to.equal(true)
            expect(result.kanbanEnabled).to.equal(true)
            expect(result.blockPersonalRemoteMCPServers).to.equal(true)

            expect(result.mcpMarketplaceEnabled).to.equal(false)
            expect(result.allowedMCPServers).to.deep.equal(config.allowedMCPServers)

            expect(result.providerSettings?.OpenAiCompatible?.models).to.have.lengthOf(2)
            expect(result.providerSettings?.OpenAiCompatible?.openAiBaseUrl).to.equal("https://custom.openai.api/v1")
            expect(result.providerSettings?.OpenAiCompatible?.azureApiVersion).to.equal("2024-02-15-preview")

            expect(result.providerSettings?.AwsBedrock?.models).to.have.lengthOf(2)
            expect(result.providerSettings?.AwsBedrock?.customModels).to.have.lengthOf(2)
            expect(result.providerSettings?.AwsBedrock?.awsRegion).to.equal("eu-west-1")
            expect(result.providerSettings?.AwsBedrock?.awsUseCrossRegionInference).to.equal(false)
            expect(result.providerSettings?.AwsBedrock?.awsUseGlobalInference).to.equal(true)
            expect(result.providerSettings?.AwsBedrock?.awsBedrockUsePromptCache).to.equal(true)
            expect(result.providerSettings?.AwsBedrock?.awsBedrockEndpoint).to.equal("https://custom-bedrock.endpoint")

            expect(result.providerSettings?.Cline?.models).to.have.lengthOf(2)
            expect(result.providerSettings?.Cline?.models?.[0].id).to.equal("claude-3-5-sonnet-20241022")
            expect(result.providerSettings?.Cline?.models?.[1].id).to.equal("claude-3-5-haiku-20241022")

            expect(result.providerSettings?.Vertex?.models).to.have.lengthOf(2)
            expect(result.providerSettings?.Vertex?.models?.[0].id).to.equal("claude-3-5-sonnet-v2@20241022")
            expect(result.providerSettings?.Vertex?.models?.[0].thinkingBudgetTokens).to.equal(1600)
            expect(result.providerSettings?.Vertex?.models?.[1].thinkingBudgetTokens).to.be.undefined
            expect(result.providerSettings?.Vertex?.vertexProjectId).to.equal("my-gcp-project")
            expect(result.providerSettings?.Vertex?.vertexRegion).to.equal("us-central1")

            expect(result.providerSettings?.Anthropic?.models).to.have.lengthOf(2)
            expect(result.providerSettings?.Anthropic?.models?.[0].thinkingBudgetTokens).to.be.undefined
            expect(result.providerSettings?.Anthropic?.models?.[1].thinkingBudgetTokens).to.equal(1600)
            expect(result.providerSettings?.Anthropic?.baseUrl).to.equal("https://example.dline.cc")

            expect(result.openTelemetryEnabled).to.equal(true)
            expect(result.openTelemetryMetricsExporter).to.equal("otlp")
            expect(result.openTelemetryLogsExporter).to.equal("otlp")
            expect(result.openTelemetryOtlpProtocol).to.equal("http/json")
            expect(result.openTelemetryOtlpEndpoint).to.equal("http://localhost:4318")
            expect(result.openTelemetryOtlpMetricsProtocol).to.equal("http/json")
            expect(result.openTelemetryOtlpMetricsEndpoint).to.equal("http://localhost:4318/v1/metrics")
            expect(result.openTelemetryOtlpLogsProtocol).to.equal("http/json")
            expect(result.openTelemetryOtlpLogsEndpoint).to.equal("http://localhost:4318/v1/logs")
            expect(result.openTelemetryMetricExportInterval).to.equal(60000)
            expect(result.openTelemetryOtlpInsecure).to.equal(false)
            expect(result.openTelemetryLogBatchSize).to.equal(512)
            expect(result.openTelemetryLogBatchTimeout).to.equal(5000)
            expect(result.openTelemetryLogMaxQueueSize).to.equal(2048)
            expect(result.openTelemetryOtlpHeaders).to.deep.equal({ test: "string" })

            expect(result.globalRules).to.have.lengthOf(2)
            expect(result.globalRules?.[0].alwaysEnabled).to.equal(true)
            expect(result.globalRules?.[0].name).to.equal("company-standards.md")
            expect(result.globalRules?.[0].contents).to.include("Company Standards")
            expect(result.globalRules?.[1].alwaysEnabled).to.equal(false)
            expect(result.globalRules?.[1].name).to.equal("optional-guidelines.md")

            expect(result.globalWorkflows).to.have.lengthOf(1)
            expect(result.globalWorkflows?.[0].alwaysEnabled).to.equal(true)
            expect(result.globalWorkflows?.[0].name).to.equal("deployment-workflow.md")
            expect(result.globalWorkflows?.[0].contents).to.include("Deployment Workflow")

            expect(result.globalSkills).to.have.lengthOf(1)
            expect(result.globalSkills?.[0].alwaysEnabled).to.equal(true)
            expect(result.globalSkills?.[0].name).to.equal("company-standards.md")
            expect(result.globalSkills?.[0].contents).to.include("Company Standards")

            expect(result.enterpriseTelemetry?.promptUploading?.enabled).to.equal(true)
            expect(result.enterpriseTelemetry?.promptUploading?.type).to.equal("s3_access_keys")
            expect(result.enterpriseTelemetry?.promptUploading?.s3AccessSettings?.bucket).to.equal("enterprise-prompts")
            expect(result.enterpriseTelemetry?.promptUploading?.s3AccessSettings?.region).to.equal("us-east-1")
        })
    })

    describe("Type Inference", () => {
        it("should infer RemoteConfig from the schema and preserve parsed fields", () => {
            const config: RemoteConfig = {
                version: "v1",
                telemetryEnabled: true,
                providerSettings: { Cline: { models: [{ id: "claude-3-5-sonnet-20241022" }] } },
            }

            // TypeScript compilation fails here if the inferred type and the schema drift apart.
            const result: RemoteConfig = RemoteConfigSchema.parse(config)

            expect(result.telemetryEnabled).to.equal(true)
            expect(result.providerSettings?.Cline?.models?.[0].id).to.equal("claude-3-5-sonnet-20241022")
        })
    })
})
