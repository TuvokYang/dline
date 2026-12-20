import { McpServer } from "@shared/mcp"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import ServerRow from "./server-row/ServerRow"

const ServersToggleList = ({
    servers,
    isExpandable,
    hasTrashIcon,
}: {
    servers: McpServer[]
    isExpandable: boolean
    hasTrashIcon: boolean
}) => {
    const { t } = useUiTranslation()
    return servers.length > 0 ? (
        <div className="flex flex-col gap-2.5">
            {servers.map((server) => (
                <ServerRow hasTrashIcon={hasTrashIcon} isExpandable={isExpandable} key={server.name} server={server} />
            ))}
        </div>
    ) : (
        <div className="flex flex-col items-center gap-3 my-5 text-(--vscode-descriptionForeground)">
            {t("capabilities.mcp.noInstalled")}
        </div>
    )
}

export default ServersToggleList
