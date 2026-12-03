/**
 * What the chat tells the user when a request was aborted for repeating itself.
 *
 * A generation loop is a transient error of one request, not a stopped task: the
 * runtime drops that attempt and continues automatically. The model's own
 * corrective instruction never appears here — it belongs to the next request.
 */
export const GENERATION_LOOP_ERROR_TEXT = "The model's reply repeated itself, so the request was retried automatically."
