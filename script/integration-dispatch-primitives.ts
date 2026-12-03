import { z } from "zod"
import type { Assertion } from "./integration-helpers.ts"

/**
 * OpenCode V2 session/message wire shapes (API base `/api`, `{ data: … }`
 * envelopes). Sessions carry their workspace on `location.directory`; messages
 * are flat tagged entries (`type: user | synthetic | assistant | idle | …`).
 */
export const SessionSchema = z
  .object({
    id: z.string(),
    parentID: z.string().optional(),
    title: z.string().optional(),
    location: z.object({ directory: z.string() }).passthrough(),
  })
  .passthrough()

export const MessageSchema = z
  .object({
    id: z.string(),
    type: z.string(),
    time: z.object({ created: z.number().optional() }).passthrough().optional(),
    text: z.string().optional(),
    description: z.string().optional(),
    metadata: z.record(z.unknown()).optional(),
    content: z.array(z.unknown()).optional(),
  })
  .passthrough()

/** A session plus the V2 runtime fields a driver polls (`time.idle`, model). */
export const SessionInfoSchema = SessionSchema.extend({
  agent: z.string().optional(),
  model: z.object({ id: z.string(), providerID: z.string() }).passthrough().optional(),
  outcome: z.string().optional(),
  time: z
    .object({
      created: z.number().optional(),
      updated: z.number().optional(),
      busy: z.number().optional(),
      idle: z.number().optional(),
    })
    .passthrough()
    .optional(),
})

export type HostMessage = z.infer<typeof MessageSchema>
export type HostSession = z.infer<typeof SessionSchema>
export type HostSessionInfo = z.infer<typeof SessionInfoSchema>
export type HostApi = (path: string, body?: unknown) => Promise<unknown>

export const HOST_GENERATOR_MESSAGE_ID = "msg_<12hex><14base62>"

/** The V2 API wraps responses in `{ data: … }`; accept either envelope or bare. */
function unwrapData(value: unknown): unknown {
  if (typeof value === "object" && value !== null && "data" in value) {
    return (value as { data: unknown }).data
  }
  return value
}

/**
 * Prove the V2 primitives the dispatch journal relies on: parent/attempt
 * session hierarchy, workspace binding, a persisted synthetic journal message,
 * and verbatim admission of client-supplied `msg_` ids (no host rewrite).
 */
export async function proveDispatchPrimitives(
  api: HostApi,
  directory: string,
): Promise<Assertion[]> {
  const parent = SessionSchema.parse(unwrapData(await api("/session", { title: "primitive parent" })))
  const root = SessionSchema.parse(
    unwrapData(
      await api("/session", {
        parentID: parent.id,
        title: "[consultation-dispatch:v1] common-explorer",
      }),
    ),
  )
  const attempt = SessionSchema.parse(
    unwrapData(
      await api("/session", {
        parentID: root.id,
        title: "[consultation-dispatch:v1] attempt common-explorer",
      }),
    ),
  )
  const children = z
    .array(SessionSchema)
    .parse(unwrapData(await api(`/session?parentID=${encodeURIComponent(root.id)}`)))

  const requestedID = `msg_primitive_${crypto.randomUUID().replaceAll("-", "")}`
  await api(`/session/${root.id}/synthetic`, {
    id: requestedID,
    text: "{}",
    description: "janus-dispatch-journal",
    metadata: { role: "common-explorer" },
  })

  const messages = z
    .array(MessageSchema)
    .parse(unwrapData(await api(`/session/${root.id}/context`)))
  const record = messages.find((message) => message.id === requestedID)

  return [
    {
      name: "host root/attempt parent hierarchy",
      pass:
        root.parentID === parent.id &&
        attempt.parentID === root.id &&
        children.some((child) => child.id === attempt.id),
      detail: JSON.stringify({ parent: parent.id, root: root.id, attempt: attempt.id }),
    },
    {
      name: "host workspace binding",
      pass: [parent, root, attempt].every((session) => session.location.directory === directory),
      detail: JSON.stringify({
        expected: directory,
        observed: [parent.location.directory, root.location.directory, attempt.location.directory],
      }),
    },
    {
      name: "synthetic journal entry persists with its description and metadata",
      pass:
        record?.type === "synthetic" &&
        record.text === "{}" &&
        record.description === "janus-dispatch-journal" &&
        record.metadata?.["role"] === "common-explorer",
      detail: JSON.stringify({
        type: record?.type,
        description: record?.description,
        metadata: record?.metadata,
      }),
    },
    {
      name: "client-supplied msg_ id is honored verbatim",
      pass: record !== undefined && record.id === requestedID,
      detail: JSON.stringify({
        requested: requestedID,
        persisted: record?.id ?? null,
        hostGenerator: HOST_GENERATOR_MESSAGE_ID,
      }),
    },
  ]
}
