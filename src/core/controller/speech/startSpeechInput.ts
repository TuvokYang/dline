import type { Controller } from "@core/controller/index"
import { EmptyRequest } from "@shared/proto/dline/common"
import { SpeechInputEvent } from "@shared/proto/dline/speech"
import { getSpeechRuntime } from "./SpeechRuntime"

export async function startSpeechInput(controller: Controller, _request: EmptyRequest): Promise<SpeechInputEvent> {
    return getSpeechRuntime().start(controller)
}
