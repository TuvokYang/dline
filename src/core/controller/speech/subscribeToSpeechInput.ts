import type { Controller } from "@core/controller/index"
import { EmptyRequest } from "@shared/proto/dline/common"
import { SpeechInputEvent } from "@shared/proto/dline/speech"
import { getRequestRegistry, type StreamingResponseHandler } from "../grpc-handler"
import { getSpeechRuntime } from "./SpeechRuntime"

export async function subscribeToSpeechInput(
    _controller: Controller,
    _request: EmptyRequest,
    responseStream: StreamingResponseHandler<SpeechInputEvent>,
    requestId?: string,
): Promise<void> {
    const unsubscribe = await getSpeechRuntime().subscribe(responseStream)
    if (requestId) {
        getRequestRegistry().registerRequest(requestId, unsubscribe, { type: "speech_input_subscription" }, responseStream)
    }
}
