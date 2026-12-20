import type { Controller } from "@core/controller/index"
import { EmptyRequest } from "@shared/proto/dline/common"
import { SpeechProfilesResponse } from "@shared/proto/dline/speech"
import { getSpeechRuntime } from "./SpeechRuntime"

export async function listSpeechProfiles(controller: Controller, _request: EmptyRequest): Promise<SpeechProfilesResponse> {
    return getSpeechRuntime().listProfiles(controller)
}
