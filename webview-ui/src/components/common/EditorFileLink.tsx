import { StringRequest } from "@shared/proto/dline/common"
import { type ComponentProps, useState } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { FileServiceClient } from "@/services/grpc-client"
import { TargetLink } from "./TargetLink"

interface EditorFileLinkProps extends Omit<ComponentProps<"a">, "href"> {
    path: string
    checkExists?: boolean
}

/** Resolve paths only on activation. History can outlive the files that a result names. */
export function EditorFileLink({ path, checkExists = true, onClick, ...props }: EditorFileLinkProps) {
    const { t } = useUiTranslation()
    const [failedPath, setFailedPath] = useState<string>()

    return (
        <TargetLink
            {...props}
            error={failedPath === path ? t("shell.markdown.openAbsentFile", { path }) : undefined}
            href={path}
            onClick={async (event) => {
                onClick?.(event)
                if (event.defaultPrevented) return
                event.preventDefault()
                setFailedPath(undefined)
                const request = StringRequest.create({ value: path })
                try {
                    if (checkExists && !(await FileServiceClient.ifFileExistsRelativePath(request)).value) {
                        setFailedPath(path)
                        return
                    }
                    await FileServiceClient.openFileRelativePath(request)
                } catch {
                    setFailedPath(path)
                }
            }}
        />
    )
}
