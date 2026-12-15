import type { Controller } from "@core/controller/index"
import { EmptyRequest } from "@shared/proto/dline/common"
import { SpeechTranscriptionResponse } from "@shared/proto/dline/speech"
import { getSpeechRuntime } from "./SpeechRuntime"

export async function stopSpeechInput(_controller: Controller, _request: EmptyRequest): Promise<SpeechTranscriptionResponse> {
    return getSpeechRuntime().stop()
}
