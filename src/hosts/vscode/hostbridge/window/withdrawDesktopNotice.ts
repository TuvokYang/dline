import type { Empty, StringRequest } from "@shared/proto/dline/common"
import { desktopNotices } from "./showDesktopNotice"

export async function withdrawDesktopNotice(request: StringRequest): Promise<Empty> {
    return desktopNotices()?.withdrawDesktopNotice(request) ?? {}
}
