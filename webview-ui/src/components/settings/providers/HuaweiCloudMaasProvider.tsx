// Mode import removed — no longer needed in profile-driven architecture
import { resolveProfileModelInfo } from "@shared/providers/profile-model-info"
import { ApiKeyField } from "../common/ApiKeyField"
import { ModelInfoView } from "../common/ModelInfoView"
import { ModelSelector } from "../common/ModelSelector"
import { ProviderForm } from "../profile-ui/ProviderForm"
import type { ApiProfile } from "./ProviderProfile"
import { useProviderModels } from "./useProviderModels"

interface HuaweiCloudMaasProviderProps {
    showModelOptions: boolean
    isPopup?: boolean
    profile: ApiProfile
    onUpdate: (updates: Partial<ApiProfile>) => void
}

export const HuaweiCloudMaasProvider = ({ showModelOptions, isPopup, profile, onUpdate }: HuaweiCloudMaasProviderProps) => {
    const { models, defaultModelId, catalogRefresh } = useProviderModels("huawei-cloud-maas")
    const modelInfo = resolveProfileModelInfo(profile, { models, defaultModelId })
    const modelId = modelInfo.id
    return (
        <ProviderForm>
            <ApiKeyField
                initialValue={profile.apiKey}
                onChange={(v) => onUpdate({ apiKey: v })}
                providerName="Huawei Cloud MaaS"
                signupUrl="https://support.huaweicloud.com/intl/zh-cn/usermanual-maas/maas_01_0001.html"
            />
            {showModelOptions && (
                <>
                    <ModelSelector
                        models={models}
                        onChange={(e) =>
                            onUpdate({
                                modelId: (e.target as HTMLSelectElement).value,
                                modelInfo: models[(e.target as HTMLSelectElement).value],
                            })
                        }
                        refresh={catalogRefresh}
                        selectedModelId={modelId}
                    />
                    <ModelInfoView isPopup={isPopup} modelInfo={modelInfo} selectedModelId={modelId} />
                </>
            )}
        </ProviderForm>
    )
}
