// Outbound /send builder selection for the Photon sidecar.
//
// spectrumMarkdown() enables data detection (enableDataDetection) in the
// underlying iMessage API, which can 500 on messages containing raw URLs.
// Plain-text URLs are auto-linked by iMessage anyway, so markdown messages
// that contain a URL are routed through the text builder, while URL-free
// markdown keeps native markdown rendering.
//
// This lives in its own module (rather than inline in index.mjs) so tests can
// execute the real decision logic under node instead of grepping source —
// see tests/plugins/platforms/photon/test_url_send_path.py.

const URL_RE = /https?:\/\/[^\s)'"<>]+/i;

/**
 * Decide which spectrum-ts builder the /send handler should use.
 *
 * @param {string} format "markdown" | "text" (already validated by /send)
 * @param {string} text   the outbound message body
 * @returns {"markdown"|"text"}
 */
export function chooseSendFormat(format, text) {
  if (format === "markdown" && !URL_RE.test(String(text))) {
    return "markdown";
  }
  return "text";
}

// Spectrum can cache an outbound tapback under the original message GUID.
// Retain a cold lookup in the sidecar's bounded cache *before* reacting, so
// replacing the tapback doesn't try to react to our own reaction.
export async function resolveMessage(space, id, knownMessages, remember) {
  if (typeof id !== "string" || !id.trim()) return;
  const cached = knownMessages.get(id);
  const target = cached ?? (await space.getMessage(id));
  if (!space.id || target?.space?.id !== space.id || target.id !== id) return;
  if (target.content?.type === "reaction" || target.content?.type === "read") return;
  if (!cached) remember?.(target);
  return target;
}

// Only look up the explicit trigger, never the latest message in a busy DM.
// Resolve before sending: a failed lookup can degrade to a flat bubble, but
// retrying after a failed reply could duplicate an already delivered message.
export async function resolveSender(space, replyTo, knownMessages) {
  const flat = { send: space.send.bind(space), threaded: false };
  const target = await resolveMessage(space, replyTo, knownMessages).catch(() => null);
  if (typeof target?.reply !== "function") return flat;
  return { send: target.reply.bind(target), threaded: true };
}
