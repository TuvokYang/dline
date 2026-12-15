import type { Controller } from "@core/controller/index"
import { Empty, EmptyRequest } from "@shared/proto/dline/common"
import { getSpeechRuntime } from "./SpeechRuntime"

export async function cancelSpeechInput(_controller: Controller, _request: EmptyRequest): Promise<Empty> {
    await getSpeechRuntime().cancel()
    return Empty.create()
}
