// Discord webhooks, for scripts (ctx.webhook) and the startup checks.
const WEBHOOK = /^https:\/\/(?:discord|discordapp)\.com\/api\/webhooks\/\d+\/[\w-]+$/

// No png: a plain message. With messageId the webhook edits that message instead (one deleted on Discord is
// posted again). Returns the message id, so the caller can keep editing the same message.
async function postWebhook (url, png, filename, payload = {}, messageId = null) {
  const target = new URL(messageId ? `${url}/messages/${messageId}` : url)
  if (!messageId) target.searchParams.set('wait', 'true') // Discord answers with the message, id included
  const json = png && messageId ? { ...payload, attachments: [{ id: 0, filename }] } : payload // the new picture replaces the old
  let body = JSON.stringify(json)
  if (png) {
    body = new FormData()
    body.append('payload_json', JSON.stringify(json))
    body.append('files[0]', new Blob([png], { type: 'image/png' }), filename)
  }
  const res = await fetch(target, { method: messageId ? 'PATCH' : 'POST', body, headers: png ? {} : { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(30000) })
  if (messageId && res.status === 404) return postWebhook(url, png, filename, payload)
  if (!res.ok) throw new Error(`Discord refused it: HTTP ${res.status}`)
  return (await res.json().catch(() => ({}))).id ?? null
}

module.exports = { WEBHOOK, postWebhook }
